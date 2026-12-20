use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use rusqlite::{OptionalExtension, TransactionBehavior};
use serde_json::json;

use crate::auth::{authenticate, generate_token};
use crate::db::now_ts;
use crate::error::ApiError;
use crate::models::{
    CreateGameReq, GameCreatedResp, GameListItem, InviteReq, InviteResp, PatchGameReq,
};
use crate::AppState;

struct GameAuthRow {
    host_player_id: i64,
}

fn load_game_for_host(
    tx: &rusqlite::Transaction<'_>,
    game_id: i64,
    actor_id: i64,
    is_root: bool,
) -> Result<GameAuthRow, ApiError> {
    let row: Option<(i64,)> = tx
        .query_row(
            "SELECT host_player_id FROM games WHERE id = ?1",
            [game_id],
            |r| Ok((r.get(0)?,)),
        )
        .optional()?;
    let row = row.ok_or_else(|| ApiError::not_found("game_not_found", "Game not found"))?;
    if !is_root && row.0 != actor_id {
        return Err(ApiError::forbidden("Host access required"));
    }
    Ok(GameAuthRow {
        host_player_id: row.0,
    })
}

pub async fn create_game(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<CreateGameReq>,
) -> Result<Response, ApiError> {
    let mut conn = state.lock()?;
    let actor = authenticate(&conn, &headers)?;
    let title = req.title.trim().to_string();
    if title.is_empty() {
        return Err(ApiError::bad_request(
            "invalid_title",
            "Title cannot be empty",
        ));
    }
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    tx.execute(
        "INSERT INTO games (title, host_player_id, revision, last_undo_rev, created_at) VALUES (?1, ?2, 0, 0, ?3)",
        rusqlite::params![title, actor.id, now_ts()],
    )?;
    let game_id = tx.last_insert_rowid();
    tx.execute(
        "INSERT INTO game_memberships (game_id, player_id, role) VALUES (?1, ?2, 'painter')",
        rusqlite::params![game_id, actor.id],
    )?;
    tx.commit()?;
    Ok((
        StatusCode::CREATED,
        Json(GameCreatedResp { id: game_id, title }),
    )
        .into_response())
}

pub async fn list_all_games(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Vec<GameListItem>>, ApiError> {
    let conn = state.lock()?;
    let actor = authenticate(&conn, &headers)?;
    if !actor.is_root {
        return Err(ApiError::forbidden("Root access required"));
    }
    let mut stmt = conn.prepare(
        r#"
        SELECT g.id, g.title, g.host_player_id, p.username,
               (SELECT COUNT(*) FROM frames f WHERE f.game_id = g.id) AS frame_count,
               g.created_at,
               MAX(g.created_at, COALESCE((SELECT MAX(f.updated_at) FROM frames f WHERE f.game_id = g.id), 0)) AS updated_at
          FROM games g
          JOIN players p ON p.id = g.host_player_id
         ORDER BY g.id DESC
        "#,
    )?;
    let rows = stmt.query_map([], |row| {
        Ok(GameListItem {
            id: row.get(0)?,
            title: row.get(1)?,
            host_player_id: row.get(2)?,
            host_username: row.get(3)?,
            frame_count: row.get(4)?,
            created_at: row.get(5)?,
            updated_at: row.get(6)?,
        })
    })?;
    let mut out = Vec::new();
    for row in rows {
        out.push(row?);
    }
    Ok(Json(out))
}

pub async fn patch_game(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<i64>,
    Json(req): Json<PatchGameReq>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let mut conn = state.lock()?;
    let actor = authenticate(&conn, &headers)?;
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let game = load_game_for_host(&tx, id, actor.id, actor.is_root)?;

    if let Some(title) = req.title {
        let trimmed = title.trim().to_string();
        if trimmed.is_empty() {
            return Err(ApiError::bad_request(
                "invalid_title",
                "Title cannot be empty",
            ));
        }
        tx.execute(
            "UPDATE games SET title = ?1 WHERE id = ?2",
            rusqlite::params![trimmed, id],
        )?;
    }

    if let Some(show_erased) = req.show_erased_strokes {
        tx.execute(
            "UPDATE games SET show_erased_strokes = ?1 WHERE id = ?2",
            rusqlite::params![show_erased as i64, id],
        )?;
    }

    if let Some(new_host) = req.host_player_id {
        let exists: Option<i64> = tx
            .query_row("SELECT id FROM players WHERE id = ?1", [new_host], |r| {
                r.get(0)
            })
            .optional()?;
        if exists.is_none() {
            return Err(ApiError::not_found("player_not_found", "Player not found"));
        }
        tx.execute(
            "UPDATE games SET host_player_id = ?1 WHERE id = ?2",
            rusqlite::params![new_host, id],
        )?;
        // Ensure the new host has access to the game.
        let is_member: Option<String> = tx
            .query_row(
                "SELECT role FROM game_memberships WHERE game_id = ?1 AND player_id = ?2",
                rusqlite::params![id, new_host],
                |r| r.get(0),
            )
            .optional()?;
        if is_member.is_none() {
            tx.execute(
                "INSERT INTO game_memberships (game_id, player_id, role) VALUES (?1, ?2, 'painter')",
                rusqlite::params![id, new_host],
            )?;
        }
    }

    let _ = game.host_player_id;
    tx.commit()?;

    let (title, host_player_id, show_erased_strokes): (String, i64, i64) = conn.query_row(
        "SELECT title, host_player_id, show_erased_strokes FROM games WHERE id = ?1",
        [id],
        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
    )?;
    Ok(Json(json!({
        "id": id,
        "title": title,
        "host_player_id": host_player_id,
        "show_erased_strokes": show_erased_strokes != 0
    })))
}

pub async fn delete_game(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<i64>,
) -> Result<Response, ApiError> {
    let mut conn = state.lock()?;
    let actor = authenticate(&conn, &headers)?;
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    load_game_for_host(&tx, id, actor.id, actor.is_root)?;
    tx.execute("DELETE FROM games WHERE id = ?1", [id])?;
    tx.commit()?;
    Ok(StatusCode::NO_CONTENT.into_response())
}

pub async fn invite(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<i64>,
    Json(req): Json<InviteReq>,
) -> Result<Response, ApiError> {
    let mut conn = state.lock()?;
    let actor = authenticate(&conn, &headers)?;
    if req.role != "painter" && req.role != "spectator" {
        return Err(ApiError::bad_request(
            "invalid_role",
            "Role must be 'painter' or 'spectator'",
        ));
    }
    let username = req.username.trim().to_string();
    if username.is_empty() {
        return Err(ApiError::bad_request(
            "invalid_username",
            "Username cannot be empty",
        ));
    }

    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    load_game_for_host(&tx, id, actor.id, actor.is_root)?;

    let existing: Option<i64> = tx
        .query_row(
            "SELECT id FROM players WHERE username = ?1",
            [&username],
            |r| r.get(0),
        )
        .optional()?;

    let (player_id, created, secret_token) = match existing {
        Some(pid) => (pid, false, None),
        None => {
            if !req.create_if_missing {
                return Err(ApiError::new(StatusCode::NOT_FOUND, "user_not_found", None));
            }
            let token = generate_token();
            tx.execute(
                "INSERT INTO players (username, secret_token, is_root) VALUES (?1, ?2, 0)",
                rusqlite::params![username, token],
            )?;
            (tx.last_insert_rowid(), true, Some(token))
        }
    };

    tx.execute(
        r#"
        INSERT INTO game_memberships (game_id, player_id, role)
        VALUES (?1, ?2, ?3)
        ON CONFLICT(game_id, player_id) DO UPDATE SET role = excluded.role
        "#,
        rusqlite::params![id, player_id, req.role],
    )?;
    tx.commit()?;

    let resp = InviteResp {
        player_id,
        username,
        role: req.role,
        created,
        secret_token,
    };
    if created {
        Ok((StatusCode::CREATED, Json(resp)).into_response())
    } else {
        Ok((StatusCode::OK, Json(resp)).into_response())
    }
}

pub async fn remove_member(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((id, player_id)): Path<(i64, i64)>,
) -> Result<Response, ApiError> {
    let mut conn = state.lock()?;
    let actor = authenticate(&conn, &headers)?;
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let game = load_game_for_host(&tx, id, actor.id, actor.is_root)?;
    if player_id == game.host_player_id {
        return Err(ApiError::bad_request(
            "cannot_remove_host",
            "Cannot remove the current host from the game",
        ));
    }
    tx.execute(
        "DELETE FROM game_memberships WHERE game_id = ?1 AND player_id = ?2",
        rusqlite::params![id, player_id],
    )?;
    tx.commit()?;
    Ok(StatusCode::NO_CONTENT.into_response())
}
