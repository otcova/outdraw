use std::net::{IpAddr, SocketAddr};
use std::path::{Path, PathBuf};

use outdraw_backend::backup;
use outdraw_backend::db;
use outdraw_backend::{build_app, init_root, parse_cors_origins, AppState, DEFAULT_CORS_ORIGINS};
use tokio_util::sync::CancellationToken;
use tracing::{error, info, warn};
use tracing_subscriber::EnvFilter;

fn print_usage() {
    eprintln!(
        "Usage: outdraw-backend [--port <port>] [--bind <ip>] [--db <path>] [--backup-dir <path>] [--cors-origins <list>] [--backup-pre-migration] [--init-root <username>]"
    );
}

#[tokio::main]
async fn main() {
    tracing_subscriber::fmt()
        .with_env_filter(
            EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("info")),
        )
        .init();

    let mut port: u16 = 8080;
    let mut bind_addr = "0.0.0.0".to_string();
    let mut db_path = "draw.db".to_string();
    let mut backup_dir: Option<String> = None;
    let mut cors_origins: Option<String> = None;
    let mut public_frontend_url: Option<String> = None;
    let mut init_root_username: Option<String> = None;
    let mut backup_pre_migration = false;

    let args: Vec<String> = std::env::args().skip(1).collect();
    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--port" => {
                i += 1;
                let Some(v) = args.get(i) else {
                    error!("Missing value for --port");
                    print_usage();
                    std::process::exit(2);
                };
                port = match v.parse() {
                    Ok(p) => p,
                    Err(_) => {
                        error!("Invalid port: {v}");
                        std::process::exit(2);
                    }
                };
            }
            "--bind" => {
                i += 1;
                let Some(v) = args.get(i) else {
                    error!("Missing value for --bind");
                    print_usage();
                    std::process::exit(2);
                };
                bind_addr = v.clone();
            }
            "--db" => {
                i += 1;
                let Some(v) = args.get(i) else {
                    error!("Missing value for --db");
                    print_usage();
                    std::process::exit(2);
                };
                db_path = v.clone();
            }
            "--backup-dir" => {
                i += 1;
                let Some(v) = args.get(i) else {
                    error!("Missing value for --backup-dir");
                    print_usage();
                    std::process::exit(2);
                };
                backup_dir = Some(v.clone());
            }
            "--cors-origins" => {
                i += 1;
                let Some(v) = args.get(i) else {
                    error!("Missing value for --cors-origins");
                    print_usage();
                    std::process::exit(2);
                };
                cors_origins = Some(v.clone());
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

    if let Ok(v) = std::env::var("PORT") {
        if let Ok(p) = v.parse::<u16>() {
            if !args.iter().any(|a| a == "--port") {
                port = p;
            }
        }
    }
    if let Ok(v) = std::env::var("BIND_ADDR") {
        if !args.iter().any(|a| a == "--bind") {
            bind_addr = v;
        }
    }
    if let Ok(v) = std::env::var("DB_PATH") {
        if !args.iter().any(|a| a == "--db") {
            db_path = v;
        }
    }
    if let Ok(v) = std::env::var("BACKUP_DIR") {
        if !args.iter().any(|a| a == "--backup-dir") {
            backup_dir = Some(v);
        }
    }
    if let Ok(v) = std::env::var("CORS_ORIGINS") {
        if !args.iter().any(|a| a == "--cors-origins") {
            cors_origins = Some(v);
        }
    }
    if let Ok(v) = std::env::var("PUBLIC_FRONTEND_URL") {
        public_frontend_url = Some(v);
    }

    let bind_ip: IpAddr = match bind_addr.parse() {
        Ok(ip) => ip,
        Err(_) => {
            error!("Invalid bind address: {bind_addr}");
            std::process::exit(2);
        }
    };
    let cors_list = parse_cors_origins(
        cors_origins
            .as_deref()
            .unwrap_or(DEFAULT_CORS_ORIGINS),
    );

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
    let conn = match db::open_with_backup(&db_path, backup_dir_path) {
        Ok(c) => c,
        Err(error) => {
            error!(%error, path = %db_path, "failed to open database");
            std::process::exit(1);
        }
    };

    if let Some(username) = init_root_username {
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

    let state = AppState::new(conn).with_cors_origins(cors_list);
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
    info!(%addr, db = %db_path, "Outdraw backend listening");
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
