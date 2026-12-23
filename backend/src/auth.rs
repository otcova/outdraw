use axum::http::HeaderMap;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use rand::RngCore;
use rusqlite::{Connection, OptionalExtension};
use sha2::{Digest, Sha256};

use crate::error::ApiError;

#[derive(Debug, Clone)]
pub struct AuthPlayer {
    pub id: i64,
    pub username: String,
    pub is_root: bool,
}

pub fn generate_token() -> String {
    let mut bytes = [0u8; 16];
    rand::thread_rng().fill_bytes(&mut bytes);
    URL_SAFE_NO_PAD.encode(bytes)
}

/// Hash a player/share secret for storage. Player tokens are never stored in
/// plaintext in SQLite.
pub fn hash_token(token: &str) -> String {
    let digest = Sha256::digest(token.as_bytes());
    URL_SAFE_NO_PAD.encode(digest)
}

pub fn bearer_token(headers: &HeaderMap) -> Option<String> {
    let raw = headers
        .get(axum::http::header::AUTHORIZATION)?
        .to_str()
        .ok()?;
    let token = raw
        .strip_prefix("Bearer ")
        .or_else(|| raw.strip_prefix("bearer "))?;
    let token = token.trim();
    if token.is_empty() {
        None
    } else {
        Some(token.to_string())
    }
}

pub fn authenticate(conn: &Connection, headers: &HeaderMap) -> Result<AuthPlayer, ApiError> {
    let token = bearer_token(headers).ok_or_else(ApiError::unauthorized)?;
    let token_hash = hash_token(&token);
    let player = conn
        .query_row(
            "SELECT id, username, is_root FROM players WHERE token_hash = ?1",
            [&token_hash],
            |row| {
                Ok(AuthPlayer {
                    id: row.get(0)?,
                    username: row.get(1)?,
                    is_root: row.get::<_, i64>(2)? != 0,
                })
            },
        )
        .optional()?
        .ok_or_else(ApiError::unauthorized)?;
    Ok(player)
}
