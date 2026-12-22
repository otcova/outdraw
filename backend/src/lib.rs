pub mod auth;
pub mod backup;
pub mod binary;
pub mod db;
pub mod error;
pub mod models;
pub mod routes;

use std::sync::{Arc, Mutex, MutexGuard};

use tokio::sync::broadcast;

use axum::http::header::{ACCEPT, AUTHORIZATION, CONTENT_TYPE};
use axum::http::{HeaderValue, Method, StatusCode};
use axum::Router;
use rusqlite::Connection;
use tower_http::compression::CompressionLayer;
use tower_http::cors::{AllowOrigin, CorsLayer};

use crate::error::ApiError;

#[derive(Clone)]
pub struct AppState {
    pub db: Arc<Mutex<Connection>>,
    pub events: broadcast::Sender<String>,
}

impl AppState {
    pub fn new(conn: Connection) -> Self {
        let (events, _) = broadcast::channel(256);
        Self {
            db: Arc::new(Mutex::new(conn)),
            events,
        }
    }

    pub fn lock(&self) -> Result<MutexGuard<'_, Connection>, ApiError> {
        self.db
            .lock()
            .map_err(|_| ApiError::internal("Database lock poisoned"))
    }

    pub fn notify_game(&self, game_id: i64) {
        let _ = self
            .events
            .send(serde_json::json!({"type": "game", "game_id": game_id}).to_string());
    }

    pub fn notify_global(&self, kind: &str) {
        let _ = self
            .events
            .send(serde_json::json!({"type": kind}).to_string());
    }
}

pub fn build_app(state: AppState) -> Router {
    let cors = CorsLayer::new()
        .allow_origin(AllowOrigin::predicate(|origin: &HeaderValue, _| {
            let Ok(s) = origin.to_str() else {
                return false;
            };
            s == "https://otcova.github.io"
                || s.starts_with("http://localhost:")
                || s.starts_with("http://127.0.0.1:")
                || s == "http://localhost"
                || s == "http://127.0.0.1"
                || s.starts_with("http://192.168.0.29:")
        }))
        .allow_methods([
            Method::GET,
            Method::POST,
            Method::PATCH,
            Method::DELETE,
            Method::OPTIONS,
        ])
        .allow_headers([AUTHORIZATION, CONTENT_TYPE, ACCEPT]);

    routes::router(state)
        .layer(CompressionLayer::new())
        .layer(cors)
}

pub fn init_root(conn: &Connection, username: &str) -> Result<(i64, String, bool), ApiError> {
    let username = username.trim();
    if username.is_empty() {
        return Err(ApiError::bad_request(
            "invalid_username",
            "Username cannot be empty",
        ));
    }
    let existing: Option<(i64, String)> = {
        use rusqlite::OptionalExtension;
        conn.query_row(
            "SELECT id, secret_token FROM players WHERE username = ?1",
            [username],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?
    };
    if let Some((id, token)) = existing {
        conn.execute("UPDATE players SET is_root = 1 WHERE id = ?1", [id])?;
        return Ok((id, token, false));
    }
    let token = auth::generate_token();
    conn.execute(
        "INSERT INTO players (username, secret_token, is_root) VALUES (?1, ?2, 1)",
        rusqlite::params![username, token],
    )?;
    Ok((conn.last_insert_rowid(), token, true))
}

pub fn status_error(status: StatusCode, error: &str) -> impl axum::response::IntoResponse {
    (status, axum::Json(serde_json::json!({ "error": error })))
}
