use axum::body::Body;
use axum::extract::{Path, Query, State};
use axum::http::{header, HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use rusqlite::{OptionalExtension, TransactionBehavior};
use serde::Deserialize;
use serde_json::{json, Value};

use crate::auth::{authenticate, decode_share_token, encode_token, AuthPlayer};
use crate::binary::{build_actions_stream, read_u32_le, validate_payload, MAX_U32};
use crate::db::now_ts;
use crate::error::ApiError;
use crate::models::{FinishFrameReq, FrameInfo, MemberInfo, MetaResp};
use crate::AppState;

struct GameRow {
    host_player_id: i64,
    revision: i64,
    show_erased_strokes: bool,
    share_token: String,
    truncation_floor_rev: i64,
    truncation_floor_seq: i64,
}

struct OpenFrame {
    frame_index: i64,
    author_id: i64,
    end_seq: i64,
}

struct UndoResult {
    new_rev: i64,
    frame_deleted: bool,
    deleted_from_seq: i64,
    deleted_count: i64,
    end_seq: i64,
}

fn load_game(conn: &rusqlite::Connection, game_id: i64) -> Result<GameRow, ApiError> {
    let row: Option<(i64, i64, i64, Vec<u8>, i64, i64)> = conn
        .query_row(
            "SELECT host_player_id, revision, show_erased_strokes, share_token,
                    truncation_floor_rev, truncation_floor_seq
               FROM games WHERE id = ?1",
            [game_id],
            |r| {
                Ok((
                    r.get(0)?,
                    r.get(1)?,
                    r.get(2)?,
                    r.get(3)?,
                    r.get(4)?,
                    r.get(5)?,
                ))
            },
        )
        .optional()?;
    let (
        host_player_id,
        revision,
        show_erased_strokes,
        share_token_bytes,
        truncation_floor_rev,
        truncation_floor_seq,
    ) = row.ok_or_else(|| ApiError::not_found("game_not_found", "Game not found"))?;
    Ok(GameRow {
        host_player_id,
        revision,
        show_erased_strokes: show_erased_strokes != 0,
        share_token: encode_token(&share_token_bytes),
        truncation_floor_rev,
        truncation_floor_seq,
    })
}

fn load_game_by_share(
    conn: &rusqlite::Connection,
    token: &str,
) -> Result<(i64, GameRow), ApiError> {
    let bytes = decode_share_token(token)
        .ok_or_else(|| ApiError::not_found("share_not_found", "Share link not found"))?;
    let id: Option<i64> = conn
        .query_row(
            "SELECT id FROM games WHERE share_token = ?1",
            rusqlite::params![&bytes[..]],
            |r| r.get(0),
        )
        .optional()?;
    let id = id.ok_or_else(|| ApiError::not_found("share_not_found", "Share link not found"))?;
    let game = load_game(conn, id)?;
    Ok((id, game))
}

fn membership_role(
    conn: &rusqlite::Connection,
    game_id: i64,
    player_id: i64,
) -> Result<Option<String>, ApiError> {
    Ok(conn
        .query_row(
            "SELECT role FROM game_memberships WHERE game_id = ?1 AND player_id = ?2 AND status = 'accepted'",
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

fn build_meta(
    conn: &rusqlite::Connection,
    game_id: i64,
    game: &GameRow,
    role: String,
    is_host: bool,
    include_members: bool,
) -> Result<MetaResp, ApiError> {
    let mut members = Vec::new();
    if include_members {
        let mut members_stmt = conn.prepare(
            r#"
            SELECT p.id, p.username, m.role, m.status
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
                status: row.get(3)?,
            })
        })?;
        for member in member_rows {
            members.push(member?);
        }
    }

    let mut frames_stmt = conn.prepare(
        r#"
        SELECT f.frame_index, f.author_id, p.username, f.end_seq, f.is_open,
               f.cam_x, f.cam_y, f.cam_zoom, f.cam_w, f.cam_h, f.started_at, f.updated_at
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
            cam_w: row.get(8)?,
            cam_h: row.get(9)?,
            started_at: row.get(10)?,
            updated_at: row.get(11)?,
        })
    })?;
    let mut frames = Vec::new();
    for frame in frame_rows {
        frames.push(frame?);
    }

    let title: String =
        conn.query_row("SELECT title FROM games WHERE id = ?1", [game_id], |r| {
            r.get(0)
        })?;

    Ok(MetaResp {
        id: game_id,
        title,
        role,
        is_host,
        revision: game.revision,
        show_erased_strokes: game.show_erased_strokes,
        share_token: game.share_token.clone(),
        members,
        frames,
    })
}

pub async fn meta(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(game_id): Path<i64>,
) -> Result<Json<MetaResp>, ApiError> {
    let conn = state.read()?;
    let player = authenticate(&conn, &headers)?;
    let game = load_game(&conn, game_id)?;
    let role = require_member(&conn, &game, game_id, &player)?;
    Ok(Json(build_meta(
        &conn,
        game_id,
        &game,
        role,
        game.host_player_id == player.id,
        true,
    )?))
}

pub async fn share_meta(
    State(state): State<AppState>,
    Path(token): Path<String>,
) -> Result<Json<MetaResp>, ApiError> {
    let conn = state.read()?;
    let (game_id, game) = load_game_by_share(&conn, &token)?;
    Ok(Json(build_meta(
        &conn,
        game_id,
        &game,
        "spectator".to_string(),
        false,
        false,
    )?))
}

#[derive(Debug, Deserialize)]
pub struct ActionsQuery {
    #[serde(default)]
    after_seq: i64,
    #[serde(default)]
    client_rev: i64,
}

fn actions_etag(game_id: i64, game: &GameRow, q: &ActionsQuery) -> String {
    format!(
        "\"{}-{}-{}-{}\"",
        game_id, game.revision, q.after_seq, q.client_rev
    )
}

fn build_actions_response(
    conn: &rusqlite::Connection,
    game_id: i64,
    game: &GameRow,
    q: &ActionsQuery,
    if_none_match: Option<&str>,
) -> Result<Response, ApiError> {
    let etag = actions_etag(game_id, game, q);
    if if_none_match
        .map(|value| value.trim() == etag)
        .unwrap_or(false)
    {
        return Response::builder()
            .status(StatusCode::NOT_MODIFIED)
            .header(header::ETAG, etag)
            .body(Body::empty())
            .map_err(|e| ApiError::internal(e.to_string()));
    }

    let recorded_min: Option<i64> = conn.query_row(
        "SELECT MIN(truncate_seq) FROM truncations WHERE game_id = ?1 AND revision > ?2",
        rusqlite::params![game_id, q.client_rev],
        |row| row.get::<_, Option<i64>>(0),
    )?;
    let min_truncation = recorded_min.or({
        if q.client_rev < game.truncation_floor_rev && game.truncation_floor_seq >= 0 {
            Some(game.truncation_floor_seq)
        } else {
            None
        }
    });

    let (truncate_to, start_seq) = match min_truncation {
        Some(min_seq) => {
            let cut = u32::try_from(min_seq.max(0))
                .map_err(|_| ApiError::internal("Action truncation out of range"))?;
            (cut, min_seq)
        }
        None => (MAX_U32, q.after_seq.max(0)),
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

    let body = build_actions_stream(game.revision, truncate_to, &records)?;
    Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, "application/octet-stream")
        .header(header::ETAG, etag)
        .header(header::CACHE_CONTROL, "no-cache")
        .body(Body::from(body))
        .map_err(|e| ApiError::internal(e.to_string()))
}

fn if_none_match(headers: &HeaderMap) -> Option<&str> {
    headers
        .get(header::IF_NONE_MATCH)
        .and_then(|value| value.to_str().ok())
}

pub async fn get_actions(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(game_id): Path<i64>,
    Query(q): Query<ActionsQuery>,
) -> Result<Response, ApiError> {
    let conn = state.read()?;
    let player = authenticate(&conn, &headers)?;
    let game = load_game(&conn, game_id)?;
    require_member(&conn, &game, game_id, &player)?;
    build_actions_response(&conn, game_id, &game, &q, if_none_match(&headers))
}

pub async fn share_actions(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(token): Path<String>,
    Query(q): Query<ActionsQuery>,
) -> Result<Response, ApiError> {
    let conn = state.read()?;
    let (game_id, game) = load_game_by_share(&conn, &token)?;
    build_actions_response(&conn, game_id, &game, &q, if_none_match(&headers))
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
    drop(conn);
    state.notify_game(game_id, new_rev);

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

fn record_truncation(
    tx: &rusqlite::Transaction<'_>,
    game_id: i64,
    revision: i64,
    truncate_seq: i64,
) -> Result<(), ApiError> {
    tx.execute(
        "INSERT INTO truncations (game_id, revision, truncate_seq) VALUES (?1, ?2, ?3)",
        rusqlite::params![game_id, revision, truncate_seq],
    )?;
    let count: i64 = tx.query_row(
        "SELECT COUNT(*) FROM truncations WHERE game_id = ?1",
        [game_id],
        |r| r.get(0),
    )?;
    if count > 1000 {
        let excess = count - 1000;
        let mut stmt = tx.prepare(
            "SELECT revision, truncate_seq FROM truncations
              WHERE game_id = ?1 ORDER BY revision ASC LIMIT ?2",
        )?;
        let rows: Vec<(i64, i64)> = stmt
            .query_map(rusqlite::params![game_id, excess], |r| {
                Ok((r.get(0)?, r.get(1)?))
            })?
            .collect::<Result<Vec<_>, _>>()?;
        drop(stmt);
        let mut min_seq = i64::MAX;
        let mut max_rev = 0;
        for (revision, seq) in rows {
            tx.execute(
                "DELETE FROM truncations WHERE game_id = ?1 AND revision = ?2",
                rusqlite::params![game_id, revision],
            )?;
            min_seq = min_seq.min(seq);
            max_rev = max_rev.max(revision);
        }
        if min_seq != i64::MAX {
            tx.execute(
                "UPDATE games
                    SET truncation_floor_seq = CASE
                            WHEN truncation_floor_seq < 0 THEN ?1
                            ELSE MIN(truncation_floor_seq, ?1)
                        END,
                        truncation_floor_rev = MAX(truncation_floor_rev, ?2)
                  WHERE id = ?3",
                rusqlite::params![min_seq, max_rev, game_id],
            )?;
        }
    }
    Ok(())
}

fn perform_undo(
    tx: &rusqlite::Transaction<'_>,
    game_id: i64,
    frame: &OpenFrame,
    prev_end: i64,
    base_revision: i64,
) -> Result<UndoResult, ApiError> {
    let group_id: Option<i64> = tx
        .query_row(
            "SELECT group_id FROM actions WHERE game_id = ?1 AND seq = ?2",
            rusqlite::params![game_id, frame.end_seq],
            |row| row.get(0),
        )
        .optional()?
        .flatten();

    let (deleted_from_seq, deleted_count, new_end) = if let Some(group_id) = group_id {
        let min_seq: i64 = tx.query_row(
            "SELECT MIN(seq) FROM actions WHERE game_id = ?1 AND group_id = ?2 AND seq > ?3",
            rusqlite::params![game_id, group_id, prev_end],
            |row| row.get(0),
        )?;
        let count: i64 = tx.query_row(
            "SELECT COUNT(*) FROM actions WHERE game_id = ?1 AND group_id = ?2 AND seq > ?3",
            rusqlite::params![game_id, group_id, prev_end],
            |row| row.get(0),
        )?;
        tx.execute(
            "DELETE FROM actions WHERE game_id = ?1 AND group_id = ?2 AND seq > ?3",
            rusqlite::params![game_id, group_id, prev_end],
        )?;
        (min_seq, count.max(1), min_seq - 1)
    } else {
        tx.execute(
            "DELETE FROM actions WHERE game_id = ?1 AND seq = ?2",
            rusqlite::params![game_id, frame.end_seq],
        )?;
        (frame.end_seq, 1, frame.end_seq - 1)
    };

    let now = now_ts();
    let new_rev = base_revision + 1;
    let frame_deleted = new_end <= prev_end;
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
    record_truncation(tx, game_id, new_rev, deleted_from_seq)?;
    tx.execute(
        "UPDATE games SET revision = ?1 WHERE id = ?2",
        rusqlite::params![new_rev, game_id],
    )?;
    Ok(UndoResult {
        new_rev,
        frame_deleted,
        deleted_from_seq,
        deleted_count,
        end_seq: new_end,
    })
}

fn idempotency_key(
    headers: &HeaderMap,
    scope: &str,
    game_id: i64,
    player_id: i64,
) -> Option<String> {
    headers
        .get("Idempotency-Key")
        .and_then(|value| value.to_str().ok())
        .map(str::trim)
        .filter(|key| !key.is_empty() && key.len() <= 128)
        .map(|key| format!("{scope}:{game_id}:{player_id}:{key}"))
}

fn json_response(status: StatusCode, body: Value) -> Response {
    (status, Json(body)).into_response()
}

pub async fn post_action(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(game_id): Path<i64>,
    body: axum::body::Bytes,
) -> Result<Response, ApiError> {
    let mut conn = state.lock()?;
    let player = authenticate(&conn, &headers)?;
    let idem_key = idempotency_key(&headers, "action", game_id, player.id);
    if let Some(key) = &idem_key {
        if let Some((status, body)) = state.idempotent_response(key) {
            return Ok(json_response(status, body));
        }
    }

    if body.is_empty() {
        return Err(ApiError::bad_request(
            "empty_action",
            "Action body is empty",
        ));
    }
    let kind = body[0];
    let payload = &body[1..];
    validate_payload(kind, payload)?;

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
            let undone = perform_undo(&tx, game_id, &open, prev_end, game.revision)?;
            tx.commit()?;
            drop(conn);
            state.notify_game(game_id, undone.new_rev);
            let response = json!({
                "action": "popped",
                "seq": target_seq,
                "revision": undone.new_rev,
                "frame_deleted": undone.frame_deleted,
                "deleted_from_seq": undone.deleted_from_seq,
                "deleted_count": undone.deleted_count,
            });
            if let Some(key) = idem_key {
                state.store_idempotent_response(key, StatusCode::OK, response.clone());
            }
            return Ok(json_response(StatusCode::OK, response));
        }
        let target_kind: Option<i64> = tx
            .query_row(
                "SELECT kind FROM actions WHERE game_id = ?1 AND seq = ?2",
                rusqlite::params![game_id, target_seq],
                |row| row.get(0),
            )
            .optional()?;
        match target_kind {
            Some(0 | 2 | 3) => {}
            Some(_) => {
                return Err(ApiError::bad_request(
                    "invalid_erase",
                    "Erase target must be a stroke",
                ))
            }
            None => {
                return Err(ApiError::bad_request(
                    "invalid_erase",
                    "Erase target does not exist",
                ))
            }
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
        "INSERT INTO actions (game_id, seq, player_id, kind, payload, group_id) VALUES (?1, ?2, ?3, ?4, ?5, NULL)",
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
    drop(conn);
    state.notify_game(game_id, new_rev);

    let response = json!({
        "seq": new_seq,
        "revision": new_rev
    });
    if let Some(key) = idem_key {
        state.store_idempotent_response(key, StatusCode::CREATED, response.clone());
    }
    Ok(json_response(StatusCode::CREATED, response))
}

pub async fn post_actions_batch(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(game_id): Path<i64>,
    body: axum::body::Bytes,
) -> Result<Response, ApiError> {
    let mut conn = state.lock()?;
    let player = authenticate(&conn, &headers)?;
    let idem_key = idempotency_key(&headers, "batch", game_id, player.id);
    if let Some(key) = &idem_key {
        if let Some((status, body)) = state.idempotent_response(key) {
            return Ok(json_response(status, body));
        }
    }

    if body.len() < 2 {
        return Err(ApiError::bad_request(
            "invalid_batch",
            "Batch body is missing item count",
        ));
    }
    let count = u16::from_le_bytes([body[0], body[1]]) as usize;
    if count == 0 || count > 500 {
        return Err(ApiError::bad_request(
            "invalid_batch",
            "Batch item count must be between 1 and 500",
        ));
    }
    let mut off = 2;
    let mut items: Vec<(u8, Vec<u8>)> = Vec::with_capacity(count);
    for _ in 0..count {
        if off + 5 > body.len() {
            return Err(ApiError::bad_request(
                "invalid_batch",
                "Batch item header is truncated",
            ));
        }
        let kind = body[off];
        let len = u32::from_le_bytes([body[off + 1], body[off + 2], body[off + 3], body[off + 4]])
            as usize;
        off += 5;
        if off + len > body.len() {
            return Err(ApiError::bad_request(
                "invalid_batch",
                "Batch item payload is truncated",
            ));
        }
        let payload = body[off..off + len].to_vec();
        off += len;
        validate_payload(kind, &payload)?;
        items.push((kind, payload));
    }
    if off != body.len() {
        return Err(ApiError::bad_request(
            "invalid_batch",
            "Batch body has trailing data",
        ));
    }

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

    for (kind, payload) in &items {
        if *kind == 1 {
            let target_seq = read_u32_le(payload) as i64;
            let target_kind: Option<i64> = tx
                .query_row(
                    "SELECT kind FROM actions WHERE game_id = ?1 AND seq = ?2",
                    rusqlite::params![game_id, target_seq],
                    |row| row.get(0),
                )
                .optional()?;
            match target_kind {
                Some(0 | 2 | 3) => {}
                Some(_) => {
                    return Err(ApiError::bad_request(
                        "invalid_erase",
                        "Erase target must be a stroke",
                    ))
                }
                None => {
                    return Err(ApiError::bad_request(
                        "invalid_erase",
                        "Erase target does not exist",
                    ))
                }
            }
        }
    }

    let max_seq: i64 = tx.query_row(
        "SELECT COALESCE(MAX(seq), -1) FROM actions WHERE game_id = ?1",
        [game_id],
        |r| r.get(0),
    )?;
    let first_seq = max_seq + 1;
    let mut seqs = Vec::with_capacity(items.len());
    let now = now_ts();
    for (index, (kind, payload)) in items.iter().enumerate() {
        let seq = first_seq + index as i64;
        tx.execute(
            "INSERT INTO actions (game_id, seq, player_id, kind, payload, group_id) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            rusqlite::params![game_id, seq, player.id, *kind as i64, payload, first_seq],
        )?;
        seqs.push(seq);
    }
    let last_seq = first_seq + items.len() as i64 - 1;
    tx.execute(
        "UPDATE frames SET end_seq = ?1, updated_at = ?2 WHERE game_id = ?3 AND frame_index = ?4",
        rusqlite::params![last_seq, now, game_id, open.frame_index],
    )?;
    let new_rev = game.revision + 1;
    tx.execute(
        "UPDATE games SET revision = ?1 WHERE id = ?2",
        rusqlite::params![new_rev, game_id],
    )?;
    tx.commit()?;
    drop(conn);
    state.notify_game(game_id, new_rev);

    let response = json!({
        "seqs": seqs,
        "first_seq": first_seq,
        "last_seq": last_seq,
        "revision": new_rev
    });
    if let Some(key) = idem_key {
        state.store_idempotent_response(key, StatusCode::CREATED, response.clone());
    }
    Ok(json_response(StatusCode::CREATED, response))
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
    let undone = perform_undo(&tx, game_id, &open, prev_end, game.revision)?;
    tx.commit()?;
    drop(conn);
    state.notify_game(game_id, undone.new_rev);

    Ok(Json(json!({
        "revision": undone.new_rev,
        "frame_deleted": undone.frame_deleted,
        "deleted_from_seq": undone.deleted_from_seq,
        "deleted_count": undone.deleted_count,
        "end_seq": undone.end_seq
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
        || !req.cam_w.is_finite()
        || !req.cam_h.is_finite()
        || req.cam_w < 0.0
        || req.cam_h < 0.0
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
        drop(conn);
        state.notify_game(game_id, new_rev);
        return Ok(Json(json!({
            "frame_index": open.frame_index,
            "finished": false,
            "frame_deleted": true,
            "revision": new_rev
        })));
    }

    tx.execute(
        "UPDATE frames SET is_open = 0, cam_x = ?1, cam_y = ?2, cam_zoom = ?3, cam_w = ?4, cam_h = ?5, updated_at = ?6
         WHERE game_id = ?7 AND frame_index = ?8",
        rusqlite::params![
            req.cam_x,
            req.cam_y,
            req.cam_zoom,
            req.cam_w,
            req.cam_h,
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
    drop(conn);
    state.notify_game(game_id, new_rev);
    Ok(Json(json!({
        "frame_index": open.frame_index,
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
    if !player.is_root && require_painter(&tx, game_id, &player).is_err() {
        return Err(ApiError::forbidden(
            "Switch your role to painter before reopening this drawing",
        ));
    }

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
    let claim_frame =
        author_id != player.id && (player.is_root || game.host_player_id == player.id);
    if claim_frame {
        tx.execute(
            "UPDATE frames SET is_open = 1, author_id = ?1, started_at = ?2, updated_at = ?2 WHERE game_id = ?3 AND frame_index = ?4",
            rusqlite::params![player.id, now, game_id, frame_index],
        )?;
    } else {
        tx.execute(
            "UPDATE frames SET is_open = 1, started_at = ?1, updated_at = ?1 WHERE game_id = ?2 AND frame_index = ?3",
            rusqlite::params![now, game_id, frame_index],
        )?;
    }
    tx.execute(
        "UPDATE games SET revision = ?1 WHERE id = ?2",
        rusqlite::params![new_rev, game_id],
    )?;
    tx.commit()?;
    drop(conn);
    state.notify_game(game_id, new_rev);
    Ok(Json(json!({
        "frame_index": frame_index,
        "revision": new_rev
    })))
}

pub async fn force_finish(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(game_id): Path<i64>,
    body: Option<Json<FinishFrameReq>>,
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
    let cam = body.map(|Json(req)| req);
    if let Some(req) = &cam {
        if !req.cam_x.is_finite()
            || !req.cam_y.is_finite()
            || !req.cam_zoom.is_finite()
            || req.cam_zoom <= 0.0
            || !req.cam_w.is_finite()
            || !req.cam_h.is_finite()
            || req.cam_w < 0.0
            || req.cam_h < 0.0
        {
            return Err(ApiError::bad_request(
                "invalid_camera",
                "Camera values are invalid",
            ));
        }
    }
    let new_rev = game.revision + 1;
    let prev_end = previous_frame_end(&tx, game_id, open.frame_index)?;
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
        drop(conn);
        state.notify_game(game_id, new_rev);
        return Ok(Json(json!({
            "frame_index": open.frame_index,
            "frame_deleted": true,
            "finished": false,
            "revision": new_rev
        })));
    }
    if let Some(req) = cam {
        tx.execute(
            "UPDATE frames SET is_open = 0, cam_x = ?1, cam_y = ?2, cam_zoom = ?3, cam_w = ?4, cam_h = ?5, updated_at = ?6 WHERE game_id = ?7 AND frame_index = ?8",
            rusqlite::params![
                req.cam_x,
                req.cam_y,
                req.cam_zoom,
                req.cam_w,
                req.cam_h,
                now_ts(),
                game_id,
                open.frame_index
            ],
        )?;
    } else {
        tx.execute(
            "UPDATE frames SET is_open = 0, updated_at = ?1 WHERE game_id = ?2 AND frame_index = ?3",
            rusqlite::params![now_ts(), game_id, open.frame_index],
        )?;
    }
    tx.execute(
        "UPDATE games SET revision = ?1 WHERE id = ?2",
        rusqlite::params![new_rev, game_id],
    )?;
    tx.commit()?;
    drop(conn);
    state.notify_game(game_id, new_rev);
    Ok(Json(json!({
        "frame_index": open.frame_index,
        "finished": true,
        "frame_deleted": false,
        "revision": new_rev
    })))
}
