use axum::body::Body;
use axum::extract::{Path, Query, State};
use axum::http::{header, HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use rusqlite::{OptionalExtension, TransactionBehavior};
use serde::Deserialize;
use serde_json::json;

use crate::auth::{authenticate, AuthPlayer};
use crate::binary::{build_actions_stream, read_u32_le, validate_payload, MAX_U32};
use crate::db::now_ts;
use crate::error::ApiError;
use crate::models::{FinishFrameReq, FrameInfo, MemberInfo, MetaResp};
use crate::AppState;

struct GameRow {
    host_player_id: i64,
    revision: i64,
    last_undo_rev: i64,
    show_erased_strokes: bool,
}

struct OpenFrame {
    frame_index: i64,
    author_id: i64,
    end_seq: i64,
}

fn load_game(conn: &rusqlite::Connection, game_id: i64) -> Result<GameRow, ApiError> {
    let row: Option<(i64, i64, i64, i64)> = conn
        .query_row(
            "SELECT host_player_id, revision, last_undo_rev, show_erased_strokes FROM games WHERE id = ?1",
            [game_id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
        )
        .optional()?;
    let (host_player_id, revision, last_undo_rev, show_erased_strokes) =
        row.ok_or_else(|| ApiError::not_found("game_not_found", "Game not found"))?;
    Ok(GameRow {
        host_player_id,
        revision,
        last_undo_rev,
        show_erased_strokes: show_erased_strokes != 0,
    })
}

fn membership_role(
    conn: &rusqlite::Connection,
    game_id: i64,
    player_id: i64,
) -> Result<Option<String>, ApiError> {
    Ok(conn
        .query_row(
            "SELECT role FROM game_memberships WHERE game_id = ?1 AND player_id = ?2",
            rusqlite::params![game_id, player_id],
            |r| r.get(0),
        )
        .optional()?)
}

fn require_member(
    conn: &rusqlite::Connection,
    game: &GameRow,
    game_id: i64,
    player: &AuthPlayer,
) -> Result<String, ApiError> {
    let role = membership_role(conn, game_id, player.id)?;
    if player.is_root {
        return Ok(role.unwrap_or_else(|| "spectator".to_string()));
    }
    match role {
        Some(r) => Ok(r),
        None => {
            let _ = game;
            Err(ApiError::forbidden("Not a member of this game"))
        }
    }
}

fn require_painter(
    conn: &rusqlite::Connection,
    game_id: i64,
    player: &AuthPlayer,
) -> Result<(), ApiError> {
    if player.is_root {
        return Ok(());
    }
    match membership_role(conn, game_id, player.id)?.as_deref() {
        Some("painter") => Ok(()),
        Some(_) => Err(ApiError::forbidden("Only painters can perform this action")),
        None => Err(ApiError::forbidden("Not a member of this game")),
    }
}

fn get_open_frame(
    conn: &rusqlite::Connection,
    game_id: i64,
) -> Result<Option<OpenFrame>, ApiError> {
    Ok(conn
        .query_row(
            "SELECT frame_index, author_id, end_seq FROM frames WHERE game_id = ?1 AND is_open = 1 ORDER BY frame_index DESC LIMIT 1",
            [game_id],
            |r| {
                Ok(OpenFrame {
                    frame_index: r.get(0)?,
                    author_id: r.get(1)?,
                    end_seq: r.get(2)?,
                })
            },
        )
        .optional()?)
}

fn previous_frame_end(
    conn: &rusqlite::Connection,
    game_id: i64,
    frame_index: i64,
) -> Result<i64, ApiError> {
    if frame_index <= 0 {
        return Ok(-1);
    }
    let end: Option<i64> = conn
        .query_row(
            "SELECT end_seq FROM frames WHERE game_id = ?1 AND frame_index < ?2 ORDER BY frame_index DESC LIMIT 1",
            rusqlite::params![game_id, frame_index],
            |r| r.get(0),
        )
        .optional()?;
    Ok(end.unwrap_or(-1))
}

pub async fn meta(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(game_id): Path<i64>,
) -> Result<Json<MetaResp>, ApiError> {
    let conn = state.lock()?;
    let player = authenticate(&conn, &headers)?;
    let game = load_game(&conn, game_id)?;
    let role = require_member(&conn, &game, game_id, &player)?;

    let mut members_stmt = conn.prepare(
        r#"
        SELECT p.id, p.username, m.role
          FROM game_memberships m
          JOIN players p ON p.id = m.player_id
         WHERE m.game_id = ?1
         ORDER BY p.id ASC
        "#,
    )?;
    let member_rows = members_stmt.query_map([game_id], |row| {
        let id: i64 = row.get(0)?;
        Ok(MemberInfo {
            id,
            username: row.get(1)?,
            role: row.get(2)?,
            is_host: id == game.host_player_id,
        })
    })?;
    let mut members = Vec::new();
    for m in member_rows {
        members.push(m?);
    }

    let mut frames_stmt = conn.prepare(
        r#"
        SELECT f.frame_index, f.author_id, p.username, f.end_seq, f.is_open,
               f.cam_x, f.cam_y, f.cam_zoom, f.started_at, f.updated_at
          FROM frames f
          JOIN players p ON p.id = f.author_id
         WHERE f.game_id = ?1
         ORDER BY f.frame_index ASC
        "#,
    )?;
    let frame_rows = frames_stmt.query_map([game_id], |row| {
        Ok(FrameInfo {
            frame_index: row.get(0)?,
            author_id: row.get(1)?,
            author_username: row.get(2)?,
            end_seq: row.get(3)?,
            is_open: row.get::<_, i64>(4)? != 0,
            cam_x: row.get(5)?,
            cam_y: row.get(6)?,
            cam_zoom: row.get(7)?,
            started_at: row.get(8)?,
            updated_at: row.get(9)?,
        })
    })?;
    let mut frames = Vec::new();
    for f in frame_rows {
        frames.push(f?);
    }

    let title: String =
        conn.query_row("SELECT title FROM games WHERE id = ?1", [game_id], |r| {
            r.get(0)
        })?;

    Ok(Json(MetaResp {
        id: game_id,
        title,
        role,
        is_host: game.host_player_id == player.id,
        revision: game.revision,
        last_undo_rev: game.last_undo_rev,
        show_erased_strokes: game.show_erased_strokes,
        members,
        frames,
    }))
}

#[derive(Debug, Deserialize)]
pub struct ActionsQuery {
    #[serde(default)]
    after_seq: i64,
    #[serde(default)]
    client_rev: i64,
}

pub async fn get_actions(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(game_id): Path<i64>,
    Query(q): Query<ActionsQuery>,
) -> Result<Response, ApiError> {
    let conn = state.lock()?;
    let player = authenticate(&conn, &headers)?;
    let game = load_game(&conn, game_id)?;
    require_member(&conn, &game, game_id, &player)?;

    let (truncate_to, start_seq) = if q.client_rev < game.last_undo_rev {
        let last_finished: Option<i64> = conn
            .query_row(
                "SELECT end_seq FROM frames WHERE game_id = ?1 AND is_open = 0 ORDER BY frame_index DESC LIMIT 1",
                [game_id],
                |r| r.get(0),
            )
            .optional()?;
        let cut = last_finished.map(|e| e + 1).unwrap_or(0);
        (cut as u32, cut)
    } else {
        (MAX_U32, q.after_seq.max(0))
    };

    let mut stmt = conn.prepare(
        "SELECT seq, kind, payload FROM actions WHERE game_id = ?1 AND seq >= ?2 ORDER BY seq ASC",
    )?;
    let rows = stmt.query_map(rusqlite::params![game_id, start_seq], |row| {
        Ok((
            row.get::<_, i64>(0)?,
            row.get::<_, i64>(1)? as u8,
            row.get::<_, Vec<u8>>(2)?,
        ))
    })?;
    let mut records = Vec::new();
    for row in rows {
        records.push(row?);
    }

    let body = build_actions_stream(game.revision, truncate_to, &records);
    let resp = Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, "application/octet-stream")
        .body(Body::from(body))
        .map_err(|e| ApiError::internal(e.to_string()))?;
    Ok(resp)
}

pub async fn start_frame(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(game_id): Path<i64>,
) -> Result<Response, ApiError> {
    let mut conn = state.lock()?;
    let player = authenticate(&conn, &headers)?;
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let game = load_game(&tx, game_id)?;
    require_painter(&tx, game_id, &player)?;

    if let Some(open) = get_open_frame(&tx, game_id)? {
        if open.author_id != player.id {
            return Err(ApiError::conflict(
                "frame_locked",
                "Another player is currently drawing",
            ));
        }
        let revision = game.revision;
        tx.commit()?;
        return Ok((
            StatusCode::OK,
            Json(json!({
                "frame_index": open.frame_index,
                "revision": revision,
                "already_open": true
            })),
        )
            .into_response());
    }

    let prev: Option<(i64, i64)> = tx
        .query_row(
            "SELECT frame_index, end_seq FROM frames WHERE game_id = ?1 ORDER BY frame_index DESC LIMIT 1",
            [game_id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?;
    let (new_index, prev_end) = match prev {
        Some((idx, end)) => (idx + 1, end),
        None => (0, -1),
    };
    let now = now_ts();
    tx.execute(
        "INSERT INTO frames (game_id, frame_index, author_id, end_seq, is_open, cam_x, cam_y, cam_zoom, started_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, 1, 0.0, 0.0, 1.0, ?5, ?5)",
        rusqlite::params![game_id, new_index, player.id, prev_end, now],
    )?;
    let new_rev = game.revision + 1;
    tx.execute(
        "UPDATE games SET revision = ?1 WHERE id = ?2",
        rusqlite::params![new_rev, game_id],
    )?;
    tx.commit()?;

    Ok((
        StatusCode::CREATED,
        Json(json!({
            "frame_index": new_index,
            "revision": new_rev,
            "already_open": false
        })),
    )
        .into_response())
}

fn perform_undo(
    tx: &rusqlite::Transaction<'_>,
    game_id: i64,
    frame: &OpenFrame,
    prev_end: i64,
    base_revision: i64,
) -> Result<(i64, bool), ApiError> {
    tx.execute(
        "DELETE FROM actions WHERE game_id = ?1 AND seq = ?2",
        rusqlite::params![game_id, frame.end_seq],
    )?;
    let new_end = frame.end_seq - 1;
    let now = now_ts();
    let new_rev = base_revision + 1;
    let frame_deleted = new_end == prev_end;
    if frame_deleted {
        tx.execute(
            "DELETE FROM frames WHERE game_id = ?1 AND frame_index = ?2",
            rusqlite::params![game_id, frame.frame_index],
        )?;
    } else {
        tx.execute(
            "UPDATE frames SET end_seq = ?1, updated_at = ?2 WHERE game_id = ?3 AND frame_index = ?4",
            rusqlite::params![new_end, now, game_id, frame.frame_index],
        )?;
    }
    tx.execute(
        "UPDATE games SET revision = ?1, last_undo_rev = ?1 WHERE id = ?2",
        rusqlite::params![new_rev, game_id],
    )?;
    Ok((new_rev, frame_deleted))
}

pub async fn post_action(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(game_id): Path<i64>,
    body: axum::body::Bytes,
) -> Result<Response, ApiError> {
    if body.is_empty() {
        return Err(ApiError::bad_request(
            "empty_action",
            "Action body is empty",
        ));
    }
    let kind = body[0];
    let payload = &body[1..];
    validate_payload(kind, payload)?;

    let mut conn = state.lock()?;
    let player = authenticate(&conn, &headers)?;
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let game = load_game(&tx, game_id)?;
    require_painter(&tx, game_id, &player)?;

    let open = get_open_frame(&tx, game_id)?
        .ok_or_else(|| ApiError::conflict("no_open_frame", "No frame is currently open"))?;
    if open.author_id != player.id {
        return Err(ApiError::conflict(
            "frame_locked",
            "Another player owns the open frame",
        ));
    }
    let prev_end = previous_frame_end(&tx, game_id, open.frame_index)?;

    if kind == 1 {
        let target_seq = read_u32_le(payload) as i64;
        if target_seq == open.end_seq && target_seq > prev_end {
            let (new_rev, frame_deleted) =
                perform_undo(&tx, game_id, &open, prev_end, game.revision)?;
            tx.commit()?;
            return Ok((
                StatusCode::OK,
                Json(json!({
                    "action": "popped",
                    "seq": target_seq,
                    "revision": new_rev,
                    "frame_deleted": frame_deleted
                })),
            )
                .into_response());
        }
    }

    let max_seq: i64 = tx.query_row(
        "SELECT COALESCE(MAX(seq), -1) FROM actions WHERE game_id = ?1",
        [game_id],
        |r| r.get(0),
    )?;
    let new_seq = max_seq + 1;
    let now = now_ts();
    tx.execute(
        "INSERT INTO actions (game_id, seq, player_id, kind, payload) VALUES (?1, ?2, ?3, ?4, ?5)",
        rusqlite::params![game_id, new_seq, player.id, kind as i64, payload],
    )?;
    tx.execute(
        "UPDATE frames SET end_seq = ?1, updated_at = ?2 WHERE game_id = ?3 AND frame_index = ?4",
        rusqlite::params![new_seq, now, game_id, open.frame_index],
    )?;
    let new_rev = game.revision + 1;
    tx.execute(
        "UPDATE games SET revision = ?1 WHERE id = ?2",
        rusqlite::params![new_rev, game_id],
    )?;
    tx.commit()?;

    Ok((
        StatusCode::CREATED,
        Json(json!({
            "seq": new_seq,
            "revision": new_rev
        })),
    )
        .into_response())
}

pub async fn undo(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(game_id): Path<i64>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let mut conn = state.lock()?;
    let player = authenticate(&conn, &headers)?;
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let game = load_game(&tx, game_id)?;
    require_painter(&tx, game_id, &player)?;

    let open = get_open_frame(&tx, game_id)?
        .ok_or_else(|| ApiError::conflict("no_open_frame", "No frame is currently open"))?;
    if open.author_id != player.id {
        return Err(ApiError::conflict(
            "frame_locked",
            "Another player owns the open frame",
        ));
    }
    let prev_end = previous_frame_end(&tx, game_id, open.frame_index)?;
    if open.end_seq <= prev_end {
        return Err(ApiError::bad_request(
            "nothing_to_undo",
            "Cannot undo past the start of the current frame",
        ));
    }
    let (new_rev, frame_deleted) = perform_undo(&tx, game_id, &open, prev_end, game.revision)?;
    tx.commit()?;

    Ok(Json(json!({
        "revision": new_rev,
        "frame_deleted": frame_deleted
    })))
}

pub async fn finish_frame(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(game_id): Path<i64>,
    Json(req): Json<FinishFrameReq>,
) -> Result<Json<serde_json::Value>, ApiError> {
    if !req.cam_x.is_finite()
        || !req.cam_y.is_finite()
        || !req.cam_zoom.is_finite()
        || req.cam_zoom <= 0.0
    {
        return Err(ApiError::bad_request(
            "invalid_camera",
            "Camera values must be finite and zoom must be positive",
        ));
    }
    let mut conn = state.lock()?;
    let player = authenticate(&conn, &headers)?;
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let game = load_game(&tx, game_id)?;
    require_painter(&tx, game_id, &player)?;

    let open = get_open_frame(&tx, game_id)?
        .ok_or_else(|| ApiError::conflict("no_open_frame", "No frame is currently open"))?;
    if open.author_id != player.id {
        return Err(ApiError::conflict(
            "frame_locked",
            "Another player owns the open frame",
        ));
    }
    let prev_end = previous_frame_end(&tx, game_id, open.frame_index)?;
    let new_rev = game.revision + 1;

    if open.end_seq == prev_end {
        tx.execute(
            "DELETE FROM frames WHERE game_id = ?1 AND frame_index = ?2",
            rusqlite::params![game_id, open.frame_index],
        )?;
        tx.execute(
            "UPDATE games SET revision = ?1 WHERE id = ?2",
            rusqlite::params![new_rev, game_id],
        )?;
        tx.commit()?;
        return Ok(Json(json!({
            "finished": false,
            "frame_deleted": true,
            "revision": new_rev
        })));
    }

    tx.execute(
        "UPDATE frames SET is_open = 0, cam_x = ?1, cam_y = ?2, cam_zoom = ?3, updated_at = ?4
         WHERE game_id = ?5 AND frame_index = ?6",
        rusqlite::params![
            req.cam_x,
            req.cam_y,
            req.cam_zoom,
            now_ts(),
            game_id,
            open.frame_index
        ],
    )?;
    tx.execute(
        "UPDATE games SET revision = ?1 WHERE id = ?2",
        rusqlite::params![new_rev, game_id],
    )?;
    tx.commit()?;
    Ok(Json(json!({
        "finished": true,
        "frame_deleted": false,
        "revision": new_rev
    })))
}

pub async fn reopen_frame(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(game_id): Path<i64>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let mut conn = state.lock()?;
    let player = authenticate(&conn, &headers)?;
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let game = load_game(&tx, game_id)?;
    require_member(&tx, &game, game_id, &player)?;

    let latest: Option<(i64, i64, i64)> = tx
        .query_row(
            "SELECT frame_index, author_id, is_open FROM frames WHERE game_id = ?1 ORDER BY frame_index DESC LIMIT 1",
            [game_id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .optional()?;
    let (frame_index, author_id, is_open) =
        latest.ok_or_else(|| ApiError::conflict("no_frames", "There are no frames to reopen"))?;
    if is_open != 0 {
        return Err(ApiError::conflict(
            "frame_already_open",
            "The latest frame is already open",
        ));
    }
    if !player.is_root && game.host_player_id != player.id && author_id != player.id {
        return Err(ApiError::forbidden(
            "Only the latest frame's author or the host can reopen it",
        ));
    }
    let new_rev = game.revision + 1;
    let now = now_ts();
    tx.execute(
        "UPDATE frames SET is_open = 1, started_at = ?1, updated_at = ?1 WHERE game_id = ?2 AND frame_index = ?3",
        rusqlite::params![now, game_id, frame_index],
    )?;
    tx.execute(
        "UPDATE games SET revision = ?1, last_undo_rev = ?1 WHERE id = ?2",
        rusqlite::params![new_rev, game_id],
    )?;
    tx.commit()?;
    Ok(Json(json!({
        "frame_index": frame_index,
        "revision": new_rev
    })))
}

pub async fn force_finish(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(game_id): Path<i64>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let mut conn = state.lock()?;
    let player = authenticate(&conn, &headers)?;
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let game = load_game(&tx, game_id)?;
    if !player.is_root && game.host_player_id != player.id {
        return Err(ApiError::forbidden("Host or root access required"));
    }
    let open = get_open_frame(&tx, game_id)?
        .ok_or_else(|| ApiError::conflict("no_open_frame", "No frame is currently open"))?;
    let new_rev = game.revision + 1;
    tx.execute(
        "UPDATE frames SET is_open = 0, updated_at = ?1 WHERE game_id = ?2 AND frame_index = ?3",
        rusqlite::params![now_ts(), game_id, open.frame_index],
    )?;
    tx.execute(
        "UPDATE games SET revision = ?1 WHERE id = ?2",
        rusqlite::params![new_rev, game_id],
    )?;
    tx.commit()?;
    Ok(Json(json!({
        "frame_index": open.frame_index,
        "revision": new_rev
    })))
}
