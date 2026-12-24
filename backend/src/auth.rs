use axum::http::header::AUTHORIZATION;
use axum::http::{HeaderMap, HeaderName};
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

pub const ACT_AS_PLAYER_HEADER: &str = "x-act-as-player";

pub fn generate_token_bytes() -> [u8; 16] {
    let mut bytes = [0u8; 16];
    rand::thread_rng().fill_bytes(&mut bytes);
    bytes
}

pub fn encode_token(bytes: &[u8]) -> String {
    URL_SAFE_NO_PAD.encode(bytes)
}

pub fn decode_share_token(raw: &str) -> Option<[u8; 16]> {
    let decoded = URL_SAFE_NO_PAD.decode(raw).ok()?;
    let bytes: [u8; 16] = decoded.try_into().ok()?;
    Some(bytes)
}

pub fn generate_token() -> String {
    encode_token(&generate_token_bytes())
}

/// Hash a player/share secret for storage. Secrets are stored as raw 32-byte
/// SHA-256 BLOBs rather than plaintext or encoded strings.
pub fn hash_token(token: &str) -> [u8; 32] {
    Sha256::digest(token.as_bytes()).into()
}

pub fn bearer_token(headers: &HeaderMap) -> Option<String> {
    let raw = headers.get(AUTHORIZATION)?.to_str().ok()?;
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

fn select_player(conn: &Connection, id: i64) -> Result<Option<AuthPlayer>, ApiError> {
    Ok(conn
        .query_row(
            "SELECT id, username, is_root FROM players WHERE id = ?1",
            [id],
            |row| {
                Ok(AuthPlayer {
                    id: row.get(0)?,
                    username: row.get(1)?,
                    is_root: row.get::<_, i64>(2)? != 0,
                })
            },
        )
        .optional()?)
}

pub fn authenticate(conn: &Connection, headers: &HeaderMap) -> Result<AuthPlayer, ApiError> {
    let token = bearer_token(headers).ok_or_else(ApiError::unauthorized)?;
    let token_hash = hash_token(&token);
    let real_player = conn
        .query_row(
            "SELECT id, username, is_root FROM players WHERE token_hash = ?1",
            [&token_hash[..]],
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

    let Some(value) = headers.get(HeaderName::from_static(ACT_AS_PLAYER_HEADER)) else {
        return Ok(real_player);
    };
    if !real_player.is_root {
        return Err(ApiError::forbidden("Root access required"));
    }
    let raw = value.to_str().map_err(|_| {
        ApiError::bad_request(
            "invalid_act_as_player",
            "X-Act-As-Player must be a numeric player id",
        )
    })?;
    let target_id: i64 = raw.trim().parse().map_err(|_| {
        ApiError::bad_request(
            "invalid_act_as_player",
            "X-Act-As-Player must be a numeric player id",
        )
    })?;
    select_player(conn, target_id)?
        .ok_or_else(|| ApiError::not_found("player_not_found", "Player not found"))
}
