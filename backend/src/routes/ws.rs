use std::time::{Duration, Instant};

use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::{Path, Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use rusqlite::OptionalExtension;
use serde::Deserialize;
use serde_json::json;

use crate::auth::{authenticate, decode_share_token};
use crate::error::ApiError;
use crate::{AppState, WsPrincipal};

#[derive(Debug, Deserialize)]
pub struct WsQuery {
    pub ticket: Option<String>,
}

pub async fn create_ticket(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<serde_json::Value>, ApiError> {
    let player = {
        let conn = state.read()?;
        authenticate(&conn, &headers)?
    };
    let ticket = state.issue_ws_ticket(WsPrincipal::Player {
        player_id: player.id,
        is_root: player.is_root,
    });
    Ok(Json(json!({"ticket": ticket, "expires_in": 30})))
}

pub async fn create_share_ticket(
    State(state): State<AppState>,
    Path(token): Path<String>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let bytes = decode_share_token(&token)
        .ok_or_else(|| ApiError::not_found("share_not_found", "Share link not found"))?;
    let game_id: Option<i64> = {
        let conn = state.read()?;
        conn.query_row(
            "SELECT id FROM games WHERE share_token = ?1",
            rusqlite::params![&bytes[..]],
            |row| row.get(0),
        )
        .optional()?
    };
    let game_id =
        game_id.ok_or_else(|| ApiError::not_found("share_not_found", "Share link not found"))?;
    let ticket = state.issue_ws_ticket(WsPrincipal::Share { game_id });
    Ok(Json(json!({"ticket": ticket, "expires_in": 30})))
}

pub async fn connect(
    ws: WebSocketUpgrade,
    State(state): State<AppState>,
    Query(query): Query<WsQuery>,
) -> Response {
    let Some(ticket) = query.ticket.filter(|ticket| !ticket.is_empty()) else {
        return (StatusCode::UNAUTHORIZED, "Missing ticket").into_response();
    };
    let Some(principal) = state.consume_ws_ticket(&ticket) else {
        return (StatusCode::UNAUTHORIZED, "Invalid or expired ticket").into_response();
    };
    let Some(slot) = state.try_acquire_ws_slot() else {
        return (StatusCode::SERVICE_UNAVAILABLE, "Too many connections").into_response();
    };
    ws.on_upgrade(move |socket| handle_socket(socket, state, principal, slot))
}

async fn handle_socket(
    mut socket: WebSocket,
    state: AppState,
    principal: WsPrincipal,
    slot: crate::WsSlot,
) {
    let (socket_id, mut cancel_rx) = state.register_socket(principal);
    let mut rx = state.subscribe_principal(principal);
    let mut heartbeat = tokio::time::interval_at(
        tokio::time::Instant::now() + Duration::from_secs(30),
        Duration::from_secs(30),
    );
    heartbeat.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    let mut last_seen = Instant::now();

    loop {
        tokio::select! {
            changed = cancel_rx.changed() => {
                if changed.is_err() || *cancel_rx.borrow() {
                    let _ = socket.send(Message::Close(None)).await;
                    break;
                }
            }
            _ = heartbeat.tick() => {
                if last_seen.elapsed() > Duration::from_secs(90) {
                    break;
                }
                if socket.send(Message::Ping(Vec::new().into())).await.is_err() {
                    break;
                }
            }
            event = rx.recv() => {
                match event {
                    Ok(message) => {
                        if socket.send(Message::Text(message.into())).await.is_err() {
                            break;
                        }
                    }
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {
                        let resync = json!({"type": "resync"}).to_string();
                        if socket.send(Message::Text(resync.into())).await.is_err() {
                            break;
                        }
                    }
                    Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
                }
            }
            incoming = socket.recv() => {
                match incoming {
                    Some(Ok(message)) => {
                        last_seen = Instant::now();
                        match message {
                            Message::Close(_) => break,
                            Message::Ping(data) => {
                                if socket.send(Message::Pong(data)).await.is_err() {
                                    break;
                                }
                            }
                            _ => {}
                        }
                    }
                    Some(Err(_)) | None => break,
                }
            }
        }
    }
    state.unregister_socket(socket_id);
    drop(slot);
}
