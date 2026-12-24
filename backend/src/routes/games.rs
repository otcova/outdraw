use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use rusqlite::{OptionalExtension, TransactionBehavior};
use serde_json::json;

use crate::auth::{authenticate, encode_token, generate_token, generate_token_bytes, hash_token};
use crate::db::now_ts;
use crate::error::ApiError;
use crate::models::{
    validate_title, validate_username, CreateGameReq, GameCreatedResp, GameListItem, InviteReq,
    InviteResp, PatchGameReq,
};
use crate::AppState;

struct GameAuthRow {
    host_player_id: i64,
    revision: i64,
    show_erased_strokes: bool,
}

fn load_game_for_host(
    tx: &rusqlite::Transaction<'_>,
    game_id: i64,
    actor_id: i64,
    is_root: bool,
) -> Result<GameAuthRow, ApiError> {
    let row: Option<(i64, i64, i64)> = tx
        .query_row(
            "SELECT host_player_id, revision, show_erased_strokes FROM games WHERE id = ?1",
            [game_id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .optional()?;
    let row = row.ok_or_else(|| ApiError::not_found("game_not_found", "Game not found"))?;
    if !is_root && row.0 != actor_id {
        return Err(ApiError::forbidden("Host access required"));
    }
    Ok(GameAuthRow {
        host_player_id: row.0,
        revision: row.1,
        show_erased_strokes: row.2 != 0,
    })
}

fn player_has_open_frame(
    tx: &rusqlite::Transaction<'_>,
    game_id: i64,
    player_id: i64,
) -> Result<bool, ApiError> {
    let found: Option<i64> = tx
        .query_row(
            "SELECT 1 FROM frames WHERE game_id = ?1 AND is_open = 1 AND author_id = ?2 LIMIT 1",
            rusqlite::params![game_id, player_id],
            |r| r.get(0),
        )
        .optional()?;
    Ok(found.is_some())
}

pub async fn create_game(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<CreateGameReq>,
) -> Result<Response, ApiError> {
    let mut conn = state.lock()?;
    let actor = authenticate(&conn, &headers)?;
    let title = validate_title(&req.title)?;
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let share_token = generate_token_bytes();
    tx.execute(
        "INSERT INTO games (title, host_player_id, revision, share_token, created_at) VALUES (?1, ?2, 0, ?3, ?4)",
        rusqlite::params![title, actor.id, &share_token[..], now_ts()],
    )?;
    let game_id = tx.last_insert_rowid();
    tx.execute(
        "INSERT INTO game_memberships (game_id, player_id, role, status) VALUES (?1, ?2, 'painter', 'accepted')",
        rusqlite::params![game_id, actor.id],
    )?;
    tx.commit()?;
    drop(conn);
    state.notify_global("games");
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
    let conn = state.read()?;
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
    if req.show_erased_strokes.is_some() && !actor.is_root {
        return Err(ApiError::forbidden("Root access required"));
    }
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let game = load_game_for_host(&tx, id, actor.id, actor.is_root)?;
    let old_host = game.host_player_id;
    let mut changed = false;

    if let Some(title) = req.title {
        let trimmed = validate_title(&title)?;
        let current: String =
            tx.query_row("SELECT title FROM games WHERE id = ?1", [id], |r| r.get(0))?;
        if trimmed != current {
            tx.execute(
                "UPDATE games SET title = ?1 WHERE id = ?2",
                rusqlite::params![trimmed, id],
            )?;
            changed = true;
        }
    }

    if let Some(show_erased) = req.show_erased_strokes {
        if show_erased != game.show_erased_strokes {
            tx.execute(
                "UPDATE games SET show_erased_strokes = ?1 WHERE id = ?2",
                rusqlite::params![show_erased as i64, id],
            )?;
            changed = true;
        }
    }

    let new_share_token = req.new_share_token == Some(true);
    if new_share_token {
        let share_token = generate_token_bytes();
        tx.execute(
            "UPDATE games SET share_token = ?1 WHERE id = ?2",
            rusqlite::params![&share_token[..], id],
        )?;
        changed = true;
    }

    let mut new_host = old_host;
    if let Some(new_host_id) = req.host_player_id {
        let exists: Option<i64> = tx
            .query_row("SELECT id FROM players WHERE id = ?1", [new_host_id], |r| {
                r.get(0)
            })
            .optional()?;
        if exists.is_none() {
            return Err(ApiError::not_found("player_not_found", "Player not found"));
        }
        if new_host_id != old_host {
            tx.execute(
                "UPDATE games SET host_player_id = ?1 WHERE id = ?2",
                rusqlite::params![new_host_id, id],
            )?;
            let is_member: Option<String> = tx
                .query_row(
                    "SELECT role FROM game_memberships WHERE game_id = ?1 AND player_id = ?2",
                    rusqlite::params![id, new_host_id],
                    |r| r.get(0),
                )
                .optional()?;
            if is_member.is_none() {
                tx.execute(
                    "INSERT INTO game_memberships (game_id, player_id, role, status) VALUES (?1, ?2, 'painter', 'accepted')",
                    rusqlite::params![id, new_host_id],
                )?;
            } else {
                tx.execute(
                    "UPDATE game_memberships SET status = 'accepted' WHERE game_id = ?1 AND player_id = ?2",
                    rusqlite::params![id, new_host_id],
                )?;
            }
            new_host = new_host_id;
            changed = true;
        }
    }

    let new_revision = if changed {
        tx.execute(
            "UPDATE games SET revision = ?1 WHERE id = ?2",
            rusqlite::params![game.revision + 1, id],
        )?;
        game.revision + 1
    } else {
        game.revision
    };

    // Read the updated row before committing so the response never races a
    // concurrent writer.
    let (title, host_player_id, show_erased_strokes, share_token_bytes): (
        String,
        i64,
        i64,
        Vec<u8>,
    ) = tx.query_row(
        "SELECT title, host_player_id, show_erased_strokes, share_token FROM games WHERE id = ?1",
        [id],
        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
    )?;
    let share_token = encode_token(&share_token_bytes);
    tx.commit()?;
    drop(conn);

    if new_share_token {
        state.cancel_sockets_for_share(id);
    }
    if changed {
        state.notify_game(id, new_revision);
    }
    if old_host != new_host {
        state.notify_player(old_host, "games");
        state.notify_player(new_host, "games");
    }

    Ok(Json(json!({
        "id": id,
        "title": title,
        "host_player_id": host_player_id,
        "show_erased_strokes": show_erased_strokes != 0,
        "share_token": share_token,
        "revision": new_revision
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
    tx.execute(
        r#"
        DELETE FROM players
         WHERE created_by_game_id = ?1
           AND is_root = 0
           AND NOT EXISTS (SELECT 1 FROM actions a WHERE a.player_id = players.id)
           AND NOT EXISTS (SELECT 1 FROM frames f WHERE f.author_id = players.id)
           AND NOT EXISTS (
               SELECT 1 FROM game_memberships gm
                WHERE gm.player_id = players.id AND gm.game_id != ?1
           )
        "#,
        [id],
    )?;
    tx.execute("DELETE FROM games WHERE id = ?1", [id])?;
    tx.commit()?;
    drop(conn);
    state.cancel_sockets_for_share(id);
    state.notify_global("games");
    state.notify_global("players");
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
    let username = validate_username(&req.username)?;

    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let game = load_game_for_host(&tx, id, actor.id, actor.is_root)?;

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
            let token_hash = hash_token(&token);
            tx.execute(
                "INSERT INTO players (username, token_hash, is_root, created_by_game_id) VALUES (?1, ?2, 0, ?3)",
                rusqlite::params![username, &token_hash[..], id],
            )?;
            (tx.last_insert_rowid(), true, Some(token))
        }
    };

    if req.role == "spectator" && player_has_open_frame(&tx, id, player_id)? {
        return Err(ApiError::conflict(
            "player_has_open_frame",
            "Finish this player's open drawing before switching them to spectator",
        ));
    }

    let current_status: Option<String> = tx
        .query_row(
            "SELECT status FROM game_memberships WHERE game_id = ?1 AND player_id = ?2",
            rusqlite::params![id, player_id],
            |r| r.get(0),
        )
        .optional()?;
    let status = if created
        || player_id == game.host_player_id
        || current_status.as_deref() == Some("accepted")
    {
        "accepted"
    } else {
        "invited"
    };
    tx.execute(
        r#"
        INSERT INTO game_memberships (game_id, player_id, role, status)
        VALUES (?1, ?2, ?3, ?4)
        ON CONFLICT(game_id, player_id) DO UPDATE SET role = excluded.role, status = excluded.status
        "#,
        rusqlite::params![id, player_id, req.role, status],
    )?;
    let new_revision = game.revision + 1;
    tx.execute(
        "UPDATE games SET revision = ?1 WHERE id = ?2",
        rusqlite::params![new_revision, id],
    )?;
    tx.commit()?;
    drop(conn);
    state.notify_game(id, new_revision);
    state.notify_player(player_id, "games");
    if created {
        state.notify_global("players");
    }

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
    if player_has_open_frame(&tx, id, player_id)? {
        return Err(ApiError::conflict(
            "player_has_open_frame",
            "Finish this player's open drawing before removing them",
        ));
    }
    tx.execute(
        "DELETE FROM game_memberships WHERE game_id = ?1 AND player_id = ?2",
        rusqlite::params![id, player_id],
    )?;
    let removable: i64 = tx
        .query_row(
            r#"
        SELECT CASE WHEN
            p.created_by_game_id = ?1
            AND p.is_root = 0
            AND NOT EXISTS (SELECT 1 FROM actions a WHERE a.player_id = p.id)
            AND NOT EXISTS (SELECT 1 FROM frames f WHERE f.author_id = p.id)
            AND NOT EXISTS (SELECT 1 FROM game_memberships gm WHERE gm.player_id = p.id)
        THEN 1 ELSE 0 END
          FROM players p
         WHERE p.id = ?2
        "#,
            rusqlite::params![id, player_id],
            |r| r.get(0),
        )
        .optional()?
        .unwrap_or(0);
    if removable != 0 {
        tx.execute("DELETE FROM players WHERE id = ?1", [player_id])?;
    }
    let new_revision = game.revision + 1;
    tx.execute(
        "UPDATE games SET revision = ?1 WHERE id = ?2",
        rusqlite::params![new_revision, id],
    )?;
    tx.commit()?;
    drop(conn);
    state.notify_game(id, new_revision);
    state.notify_player(player_id, "games");
    state.notify_global("players");
    if removable != 0 {
        state.cancel_sockets_for_player(player_id);
    }
    Ok(StatusCode::NO_CONTENT.into_response())
}

pub async fn accept_invitation(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<i64>,
) -> Result<Response, ApiError> {
    let mut conn = state.lock()?;
    let actor = authenticate(&conn, &headers)?;
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let status: Option<String> = tx
        .query_row(
            "SELECT status FROM game_memberships WHERE game_id = ?1 AND player_id = ?2",
            rusqlite::params![id, actor.id],
            |r| r.get(0),
        )
        .optional()?;
    match status.as_deref() {
        Some("accepted") => {}
        Some("invited") => {
            tx.execute(
                "UPDATE game_memberships SET status = 'accepted' WHERE game_id = ?1 AND player_id = ?2",
                rusqlite::params![id, actor.id],
            )?;
        }
        _ => {
            return Err(ApiError::not_found(
                "invitation_not_found",
                "Invitation not found",
            ))
        }
    }
    let current_revision: i64 =
        tx.query_row("SELECT revision FROM games WHERE id = ?1", [id], |r| {
            r.get::<_, i64>(0)
        })?;
    let new_revision = current_revision + 1;
    tx.execute(
        "UPDATE games SET revision = ?1 WHERE id = ?2",
        rusqlite::params![new_revision, id],
    )?;
    tx.commit()?;
    drop(conn);
    state.notify_game(id, new_revision);
    state.notify_player(actor.id, "games");
    Ok(StatusCode::NO_CONTENT.into_response())
}

pub async fn decline_invitation(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<i64>,
) -> Result<Response, ApiError> {
    let mut conn = state.lock()?;
    let actor = authenticate(&conn, &headers)?;
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let status: Option<String> = tx
        .query_row(
            "SELECT status FROM game_memberships WHERE game_id = ?1 AND player_id = ?2",
            rusqlite::params![id, actor.id],
            |r| r.get(0),
        )
        .optional()?;
    match status.as_deref() {
        Some("invited") => {
            tx.execute(
                "DELETE FROM game_memberships WHERE game_id = ?1 AND player_id = ?2",
                rusqlite::params![id, actor.id],
            )?;
        }
        _ => {
            return Err(ApiError::not_found(
                "invitation_not_found",
                "Invitation not found",
            ))
        }
    }
    let current_revision: i64 =
        tx.query_row("SELECT revision FROM games WHERE id = ?1", [id], |r| {
            r.get::<_, i64>(0)
        })?;
    let new_revision = current_revision + 1;
    tx.execute(
        "UPDATE games SET revision = ?1 WHERE id = ?2",
        rusqlite::params![new_revision, id],
    )?;
    tx.commit()?;
    drop(conn);
    state.notify_game(id, new_revision);
    state.notify_player(actor.id, "games");
    Ok(StatusCode::NO_CONTENT.into_response())
}
