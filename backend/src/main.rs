use std::io::IsTerminal;
use std::net::{IpAddr, SocketAddr};
use std::path::{Path, PathBuf};

use outdraw_backend::backup;
use outdraw_backend::db;
use outdraw_backend::{
    build_app, init_root, parse_cors_origins, validate_production_origins, AppState,
    DEFAULT_CORS_ORIGINS, DEV_CORS_ORIGINS,
};
use tokio_util::sync::CancellationToken;
use tracing::{error, info, warn};
use tracing_subscriber::EnvFilter;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum RuntimeMode {
    Default,
    Dev,
    Production,
}

impl RuntimeMode {
    fn as_str(self) -> &'static str {
        match self {
            Self::Default => "default",
            Self::Dev => "dev",
            Self::Production => "production",
        }
    }
}

fn print_usage() {
    eprintln!(
        "Usage: outdraw-backend [--dev | --prod] [--port <port>] [--bind <ip>] [--db <path>] [--backup-dir <path>] [--cors-origins <list>] [--backup-pre-migration] [--init-root <username>]\n\
         Modes: --dev or --prod override OUTDRAW_ENV (development|production); default is loopback-only.\n\
         Env: PORT, BIND_ADDR, DB_PATH, BACKUP_DIR, CORS_ORIGINS, PUBLIC_FRONTEND_URL, OUTDRAW_ENV"
    );
}

fn fail_config(message: impl AsRef<str>) -> ! {
    error!("{}", message.as_ref());
    std::process::exit(2);
}

#[tokio::main]
async fn main() {
    tracing_subscriber::fmt()
        .with_env_filter(
            EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("info")),
        )
        .with_ansi(std::io::stdout().is_terminal())
        .init();

    let mut port_arg: Option<u16> = None;
    let mut bind_arg: Option<String> = None;
    let mut db_arg: Option<String> = None;
    let mut backup_dir_arg: Option<String> = None;
    let mut cors_origins_arg: Option<String> = None;
    let mut init_root_username: Option<String> = None;
    let mut backup_pre_migration = false;
    let mut cli_dev = false;
    let mut cli_prod = false;

    let args: Vec<String> = std::env::args().skip(1).collect();
    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--dev" => cli_dev = true,
            "--prod" => cli_prod = true,
            "--port" => {
                i += 1;
                let Some(v) = args.get(i) else {
                    error!("Missing value for --port");
                    print_usage();
                    std::process::exit(2);
                };
                port_arg = Some(match v.trim().parse() {
                    Ok(p) => p,
                    Err(_) => {
                        error!("Invalid port: {v}");
                        std::process::exit(2);
                    }
                });
            }
            "--bind" => {
                i += 1;
                let Some(v) = args.get(i) else {
                    error!("Missing value for --bind");
                    print_usage();
                    std::process::exit(2);
                };
                bind_arg = Some(v.clone());
            }
            "--db" => {
                i += 1;
                let Some(v) = args.get(i) else {
                    error!("Missing value for --db");
                    print_usage();
                    std::process::exit(2);
                };
                db_arg = Some(v.clone());
            }
            "--backup-dir" => {
                i += 1;
                let Some(v) = args.get(i) else {
                    error!("Missing value for --backup-dir");
                    print_usage();
                    std::process::exit(2);
                };
                backup_dir_arg = Some(v.clone());
            }
            "--cors-origins" => {
                i += 1;
                let Some(v) = args.get(i) else {
                    error!("Missing value for --cors-origins");
                    print_usage();
                    std::process::exit(2);
                };
                cors_origins_arg = Some(v.clone());
            }
            "--backup-pre-migration" => {
                backup_pre_migration = true;
            }
            "--init-root" => {
                i += 1;
                let Some(v) = args.get(i) else {
                    error!("Missing value for --init-root");
                    print_usage();
                    std::process::exit(2);
                };
                init_root_username = Some(v.clone());
            }
            "--help" | "-h" => {
                print_usage();
                return;
            }
            other => {
                error!("Unknown argument: {other}");
                print_usage();
                std::process::exit(2);
            }
        }
        i += 1;
    }

    let mode = if cli_dev && cli_prod {
        fail_config("--dev and --prod cannot be combined");
    } else if cli_dev {
        RuntimeMode::Dev
    } else if cli_prod {
        RuntimeMode::Production
    } else if let Ok(raw) = std::env::var("OUTDRAW_ENV") {
        match raw.trim().to_ascii_lowercase().as_str() {
            "dev" | "development" => RuntimeMode::Dev,
            "prod" | "production" => RuntimeMode::Production,
            _ => fail_config(format!(
                "Unrecognized OUTDRAW_ENV '{raw}' (expected development or production)"
            )),
        }
    } else {
        RuntimeMode::Default
    };

    let port: u16 = if let Some(port) = port_arg {
        port
    } else if let Ok(raw) = std::env::var("PORT") {
        raw.trim()
            .parse()
            .unwrap_or_else(|_| fail_config(format!("Invalid PORT: {raw}")))
    } else {
        8080
    };

    let bind_addr = if let Some(raw) = bind_arg {
        raw
    } else if let Ok(raw) = std::env::var("BIND_ADDR") {
        raw
    } else {
        match mode {
            RuntimeMode::Dev => "0.0.0.0".to_string(),
            RuntimeMode::Default | RuntimeMode::Production => "127.0.0.1".to_string(),
        }
    };
    let bind_ip: IpAddr = bind_addr
        .trim()
        .parse()
        .unwrap_or_else(|_| fail_config(format!("Invalid bind address: {bind_addr}")));

    let db_path = db_arg
        .or_else(|| std::env::var("DB_PATH").ok())
        .unwrap_or_else(|| "draw.db".to_string());
    let backup_dir = backup_dir_arg.or_else(|| std::env::var("BACKUP_DIR").ok());
    let cors_origins = cors_origins_arg.or_else(|| std::env::var("CORS_ORIGINS").ok());
    let public_frontend_url = std::env::var("PUBLIC_FRONTEND_URL").ok();

    if backup_pre_migration {
        let backup_target = backup_dir
            .as_deref()
            .map(PathBuf::from)
            .or_else(|| {
                Path::new(&db_path)
                    .parent()
                    .filter(|p| !p.as_os_str().is_empty())
                    .map(PathBuf::from)
            })
            .unwrap_or_else(|| PathBuf::from("."));
        match backup::create_pre_migration_backup(Path::new(&db_path), &backup_target) {
            Ok(path) => {
                info!(path = %path.display(), "pre-migration backup created");
                return;
            }
            Err(error) => {
                error!(%error, "pre-migration backup failed");
                std::process::exit(1);
            }
        }
    }

    let backup_dir_path = backup_dir.as_deref().map(Path::new);

    if let Some(username) = init_root_username {
        let conn = match db::open_with_backup(&db_path, backup_dir_path) {
            Ok(c) => c,
            Err(error) => {
                error!(%error, path = %db_path, "failed to open database");
                std::process::exit(1);
            }
        };
        match init_root(&conn, &username) {
            Ok((id, token, created)) => {
                info!(
                    "{} root player '{}' (id {}).",
                    if created { "Created" } else { "Updated" },
                    username.trim(),
                    id
                );
                info!("Secret token: {token}");
                let local_url = format!("http://localhost:3000/#{token}");
                let public_url = public_frontend_url
                    .as_deref()
                    .map(|base| format!("{}/#{}", base.trim_end_matches('/'), token))
                    .unwrap_or_else(|| local_url.clone());
                info!("Player URL: {public_url}");
                info!("Local URL:  {local_url}");
            }
            Err(e) => {
                error!(error = %e.error, "failed to initialize root player");
                std::process::exit(1);
            }
        }
        return;
    }

    let cors_list = match mode {
        RuntimeMode::Production => {
            if !bind_ip.is_loopback() {
                fail_config(format!(
                    "Production mode requires a loopback --bind address, got {bind_ip}"
                ));
            }
            let Some(raw) = cors_origins.as_deref() else {
                fail_config("Production mode requires explicit CORS_ORIGINS or --cors-origins");
            };
            let list = parse_cors_origins(raw);
            if list.is_empty() {
                fail_config("Production mode requires at least one explicit CORS origin");
            }
            if let Err(error) = validate_production_origins(&list) {
                fail_config(format!("Unsafe production CORS configuration: {error}"));
            }
            list
        }
        RuntimeMode::Dev => cors_origins
            .as_deref()
            .map(parse_cors_origins)
            .unwrap_or_else(|| parse_cors_origins(DEV_CORS_ORIGINS)),
        RuntimeMode::Default => cors_origins
            .as_deref()
            .map(parse_cors_origins)
            .unwrap_or_else(|| parse_cors_origins(DEFAULT_CORS_ORIGINS)),
    };

    if mode == RuntimeMode::Dev {
        warn!(
            bind = %bind_ip,
            "DEV MODE: plain HTTP is exposed on the local network; do not use this mode in production"
        );
    }

    let conn = match db::open_with_backup(&db_path, backup_dir_path) {
        Ok(c) => c,
        Err(error) => {
            error!(%error, path = %db_path, "failed to open database");
            std::process::exit(1);
        }
    };

    let state = AppState::new(conn).with_cors_origins(cors_list.clone());
    let cancel = CancellationToken::new();

    if let Some(dir) = backup_dir {
        match std::fs::create_dir_all(&dir) {
            Ok(()) => {
                state.set_backup_dir(Some(PathBuf::from(dir.clone())));
                info!(dir = %dir, "SQLite compressed backups enabled");
                tokio::spawn(backup::run_backup_loop(
                    PathBuf::from(db_path.clone()),
                    PathBuf::from(dir),
                    cancel.child_token(),
                    state.backup_status.clone(),
                ));
            }
            Err(error) => {
                warn!(%error, dir = %dir, "failed to create backup directory; backups disabled");
            }
        }
    }
    tokio::spawn(backup::run_maintenance_loop(
        PathBuf::from(db_path.clone()),
        cancel.child_token(),
    ));

    let app = build_app(state);
    let addr = SocketAddr::new(bind_ip, port);
    let listener = match tokio::net::TcpListener::bind(addr).await {
        Ok(l) => l,
        Err(e) => {
            error!(%e, %addr, "failed to bind listener");
            std::process::exit(1);
        }
    };
    info!(
        mode = %mode.as_str(),
        %addr,
        cors_origins = %cors_list.join(","),
        db = %db_path,
        "Outdraw backend listening"
    );
    let result = axum::serve(
        listener,
        app.into_make_service_with_connect_info::<SocketAddr>(),
    )
    .with_graceful_shutdown(shutdown_signal())
    .await;
    cancel.cancel();
    if let Err(e) = result {
        error!(%e, "server error");
        std::process::exit(1);
    }
}

async fn shutdown_signal() {
    let ctrl_c = async {
        let _ = tokio::signal::ctrl_c().await;
    };
    #[cfg(unix)]
    let terminate = async {
        if let Ok(mut signal) =
            tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
        {
            signal.recv().await;
        }
    };
    #[cfg(not(unix))]
    let terminate = std::future::pending::<()>();

    tokio::select! {
        _ = ctrl_c => {},
        _ = terminate => {},
    }
    info!("Shutting down");
}
