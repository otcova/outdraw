use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use rusqlite::OptionalExtension;
use serde_json::json;

use crate::auth::{authenticate, generate_token, hash_token};
use crate::error::ApiError;
use crate::models::{
    validate_username, CreatePlayerReq, CreatePlayerResp, MeResp, PatchPlayerReq, PlayerGame,
    PlayerGameInvitation, PlayerListItem, RotateTokenResp,
};
use crate::AppState;

pub async fn me(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<MeResp>, ApiError> {
    let conn = state.read()?;
    let player = authenticate(&conn, &headers)?;

    let mut stmt = conn.prepare(
        r#"
        SELECT g.id, g.title, m.role,
               (g.host_player_id = ?1) AS is_host,
               (SELECT COUNT(*) FROM frames f WHERE f.game_id = g.id) AS frame_count,
               (SELECT p.username FROM frames f
                  JOIN players p ON p.id = f.author_id
                 WHERE f.game_id = g.id AND f.is_open = 1
                 ORDER BY f.frame_index DESC LIMIT 1) AS open_frame_author,
               MAX(g.created_at, COALESCE((SELECT MAX(f.updated_at) FROM frames f WHERE f.game_id = g.id), 0)) AS updated_at
          FROM games g
          JOIN game_memberships m ON m.game_id = g.id
         WHERE m.player_id = ?1 AND m.status = 'accepted'
         ORDER BY updated_at DESC, g.id DESC
        "#,
    )?;
    let rows = stmt.query_map([player.id], |row| {
        Ok(PlayerGame {
            id: row.get(0)?,
            title: row.get(1)?,
            role: row.get(2)?,
            is_host: row.get::<_, i64>(3)? != 0,
            frame_count: row.get(4)?,
            open_frame_author: row.get(5)?,
            updated_at: row.get(6)?,
        })
    })?;
    let mut games = Vec::new();
    for row in rows {
        games.push(row?);
    }

    let mut invite_stmt = conn.prepare(
        r#"
        SELECT g.id, g.title, m.role, hp.username,
               MAX(g.created_at, COALESCE((SELECT MAX(f.updated_at) FROM frames f WHERE f.game_id = g.id), 0)) AS updated_at
          FROM game_memberships m
          JOIN games g ON g.id = m.game_id
          JOIN players hp ON hp.id = g.host_player_id
         WHERE m.player_id = ?1 AND m.status = 'invited'
         ORDER BY updated_at DESC, g.id DESC
        "#,
    )?;
    let invite_rows = invite_stmt.query_map([player.id], |row| {
        Ok(PlayerGameInvitation {
            id: row.get(0)?,
            title: row.get(1)?,
            role: row.get(2)?,
            host_username: row.get(3)?,
            updated_at: row.get(4)?,
        })
    })?;
    let mut invitations = Vec::new();
    for row in invite_rows {
        invitations.push(row?);
    }

    Ok(Json(MeResp {
        id: player.id,
        username: player.username,
        is_root: player.is_root,
        games,
        invitations,
    }))
}

pub async fn create_player(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<CreatePlayerReq>,
) -> Result<Response, ApiError> {
    let conn = state.lock()?;
    let actor = authenticate(&conn, &headers)?;
    if !actor.is_root {
        return Err(ApiError::forbidden("Root access required"));
    }
    let username = validate_username(&req.username)?;
    let token = generate_token();
    let token_hash = hash_token(&token);
    conn.execute(
        "INSERT INTO players (username, token_hash, is_root) VALUES (?1, ?2, ?3)",
        rusqlite::params![username, token_hash, if req.is_root { 1 } else { 0 }],
    )
    .map_err(|e| match e {
        rusqlite::Error::SqliteFailure(err, _)
            if err.code == rusqlite::ErrorCode::ConstraintViolation =>
        {
            ApiError::conflict("username_exists", "Username already exists")
        }
        other => ApiError::from(other),
    })?;
    let id = conn.last_insert_rowid();
    let resp = CreatePlayerResp {
        id,
        username,
        secret_token: token,
    };
    drop(conn);
    state.notify_global("players");
    Ok((StatusCode::CREATED, Json(resp)).into_response())
}

pub async fn patch_player(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<i64>,
    Json(req): Json<PatchPlayerReq>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let conn = state.lock()?;
    let actor = authenticate(&conn, &headers)?;
    if !actor.is_root && actor.id != id {
        return Err(ApiError::forbidden("You can only change your own username"));
    }
    let username = validate_username(req.username.as_deref().unwrap_or(""))?;
    let exists: Option<i64> = conn
        .query_row("SELECT id FROM players WHERE id = ?1", [id], |r| r.get(0))
        .optional()?;
    if exists.is_none() {
        return Err(ApiError::not_found("player_not_found", "Player not found"));
    }
    conn.execute(
        "UPDATE players SET username = ?1 WHERE id = ?2",
        rusqlite::params![username, id],
    )
    .map_err(|e| match e {
        rusqlite::Error::SqliteFailure(err, _)
            if err.code == rusqlite::ErrorCode::ConstraintViolation =>
        {
            ApiError::conflict("username_exists", "Username already exists")
        }
        other => ApiError::from(other),
    })?;
    drop(conn);
    state.notify_global("players");
    Ok(Json(json!({"id": id, "username": username})))
}

pub async fn list_players(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Vec<PlayerListItem>>, ApiError> {
    let conn = state.read()?;
    let actor = authenticate(&conn, &headers)?;
    if !actor.is_root {
        return Err(ApiError::forbidden("Root access required"));
    }
    let mut stmt = conn.prepare("SELECT id, username, is_root FROM players ORDER BY id ASC")?;
    let rows = stmt.query_map([], |row| {
        Ok(PlayerListItem {
            id: row.get(0)?,
            username: row.get(1)?,
            is_root: row.get::<_, i64>(2)? != 0,
        })
    })?;
    let mut out = Vec::new();
    for row in rows {
        out.push(row?);
    }
    Ok(Json(out))
}

pub async fn rotate_token(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<i64>,
) -> Result<Json<RotateTokenResp>, ApiError> {
    let conn = state.lock()?;
    let actor = authenticate(&conn, &headers)?;
    if !actor.is_root && actor.id != id {
        return Err(ApiError::forbidden(
            "You can only generate a new link for yourself",
        ));
    }
    let exists: Option<i64> = conn
        .query_row("SELECT id FROM players WHERE id = ?1", [id], |r| r.get(0))
        .optional()?;
    if exists.is_none() {
        return Err(ApiError::not_found("player_not_found", "Player not found"));
    }
    let token = generate_token();
    let token_hash = hash_token(&token);
    conn.execute(
        "UPDATE players SET token_hash = ?1 WHERE id = ?2",
        rusqlite::params![token_hash, id],
    )?;
    drop(conn);
    state.cancel_sockets_for_player(id);
    state.notify_global("players");
    Ok(Json(RotateTokenResp {
        id,
        secret_token: token,
    }))
}

pub async fn admin_status(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<serde_json::Value>, ApiError> {
    let schema_version: i64 = {
        let conn = state.read()?;
        let actor = authenticate(&conn, &headers)?;
        if !actor.is_root {
            return Err(ApiError::forbidden("Root access required"));
        }
        conn.query_row("PRAGMA user_version", [], |row| row.get(0))?
    };
    let sizes = crate::admin_db_sizes(state.db.path.as_deref().map(std::path::Path::new));
    let backup_status = state
        .backup_status
        .lock()
        .map(|guard| guard.clone())
        .unwrap_or_default();
    let backup_dir = state
        .backup_dir()
        .map(|path| path.display().to_string());
    Ok(Json(json!({
        "schema_version": schema_version,
        "database": sizes,
        "active_ws": state.active_ws_count(),
        "backup_dir": backup_dir,
        "backups": backup_status,
    })))
}
