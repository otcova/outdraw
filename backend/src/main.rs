use std::net::{IpAddr, SocketAddr};
use std::path::PathBuf;

use outdraw_backend::backup;
use outdraw_backend::db;
use outdraw_backend::{build_app, init_root, AppState};

fn print_usage() {
    eprintln!(
        "Usage: outdraw-backend [--port <port>] [--bind <ip>] [--db <path>] [--backup-dir <path>] [--init-root <username>]"
    );
}

#[tokio::main]
async fn main() {
    let mut port: u16 = 8080;
    let mut bind_addr = "0.0.0.0".to_string();
    let mut db_path = "draw.db".to_string();
    let mut backup_dir: Option<String> = None;
    let mut init_root_username: Option<String> = None;

    let args: Vec<String> = std::env::args().skip(1).collect();
    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--port" => {
                i += 1;
                let Some(v) = args.get(i) else {
                    eprintln!("Missing value for --port");
                    print_usage();
                    std::process::exit(2);
                };
                port = match v.parse() {
                    Ok(p) => p,
                    Err(_) => {
                        eprintln!("Invalid port: {v}");
                        std::process::exit(2);
                    }
                };
            }
            "--bind" => {
                i += 1;
                let Some(v) = args.get(i) else {
                    eprintln!("Missing value for --bind");
                    print_usage();
                    std::process::exit(2);
                };
                bind_addr = v.clone();
            }
            "--db" => {
                i += 1;
                let Some(v) = args.get(i) else {
                    eprintln!("Missing value for --db");
                    print_usage();
                    std::process::exit(2);
                };
                db_path = v.clone();
            }
            "--backup-dir" => {
                i += 1;
                let Some(v) = args.get(i) else {
                    eprintln!("Missing value for --backup-dir");
                    print_usage();
                    std::process::exit(2);
                };
                backup_dir = Some(v.clone());
            }
            "--init-root" => {
                i += 1;
                let Some(v) = args.get(i) else {
                    eprintln!("Missing value for --init-root");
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
                eprintln!("Unknown argument: {other}");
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

    let bind_ip: IpAddr = match bind_addr.parse() {
        Ok(ip) => ip,
        Err(_) => {
            eprintln!("Invalid bind address: {bind_addr}");
            std::process::exit(2);
        }
    };

    let conn = match db::open(&db_path) {
        Ok(c) => c,
        Err(e) => {
            eprintln!("Failed to open database at {db_path}: {e}");
            std::process::exit(1);
        }
    };

    if let Some(username) = init_root_username {
        match init_root(&conn, &username) {
            Ok((id, token, created)) => {
                println!(
                    "{} root player '{}' (id {}).",
                    if created { "Created" } else { "Updated" },
                    username.trim(),
                    id
                );
                println!("Secret token: {token}");
                println!("Player URL: https://otcova.github.io/outdraw/?{token}");
                println!("Local URL:  http://localhost:3000/?{token}");
            }
            Err(e) => {
                eprintln!("Failed to initialize root player: {}", e.error);
                std::process::exit(1);
            }
        }
        return;
    }

    if let Some(dir) = backup_dir {
        match std::fs::create_dir_all(&dir) {
            Ok(()) => {
                println!("SQLite backups enabled in {dir} (every 6 hours)");
                tokio::spawn(backup::run_backup_loop(
                    PathBuf::from(db_path.clone()),
                    PathBuf::from(dir),
                ));
            }
            Err(e) => {
                eprintln!("Failed to create backup directory {dir}: {e}; backups disabled");
            }
        }
    }

    let state = AppState::new(conn);
    let app = build_app(state);

    let addr = SocketAddr::new(bind_ip, port);
    let listener = match tokio::net::TcpListener::bind(addr).await {
        Ok(l) => l,
        Err(e) => {
            eprintln!("Failed to bind {addr}: {e}");
            std::process::exit(1);
        }
    };
    println!("Outdraw backend listening on http://{addr} (db: {db_path})");
    if let Err(e) = axum::serve(listener, app).await {
        eprintln!("Server error: {e}");
        std::process::exit(1);
    }
}
