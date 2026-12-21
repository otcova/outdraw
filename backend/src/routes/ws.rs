use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::{Query, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use rusqlite::OptionalExtension;
use serde::Deserialize;

use crate::AppState;

#[derive(Debug, Deserialize)]
pub struct WsQuery {
    pub token: Option<String>,
}

pub async fn connect(
    ws: WebSocketUpgrade,
    State(state): State<AppState>,
    Query(query): Query<WsQuery>,
) -> Response {
    let token = query.token.unwrap_or_default();
    if token.is_empty() {
        return (StatusCode::UNAUTHORIZED, "Missing token").into_response();
    }
    let valid = {
        let Ok(conn) = state.lock() else {
            return (StatusCode::INTERNAL_SERVER_ERROR, "Database unavailable").into_response();
        };
        let player: Option<i64> = {
            match conn
                .query_row(
                    "SELECT id FROM players WHERE secret_token = ?1",
                    [&token],
                    |r| r.get(0),
                )
                .optional()
            {
                Ok(v) => v,
                Err(_) => {
                    return (StatusCode::INTERNAL_SERVER_ERROR, "Database error").into_response()
                }
            }
        };
        if player.is_some() {
            true
        } else {
            match conn
                .query_row(
                    "SELECT id FROM games WHERE share_token = ?1",
                    [&token],
                    |r| r.get::<_, i64>(0),
                )
                .optional()
            {
                Ok(v) => v.is_some(),
                Err(_) => false,
            }
        }
    };
    if !valid {
        return (StatusCode::UNAUTHORIZED, "Invalid token").into_response();
    }
    ws.on_upgrade(move |socket| handle_socket(socket, state))
}

async fn handle_socket(mut socket: WebSocket, state: AppState) {
    let mut rx = state.events.subscribe();
    loop {
        tokio::select! {
            event = rx.recv() => {
                match event {
                    Ok(message) => {
                        if socket.send(Message::Text(message.into())).await.is_err() {
                            break;
                        }
                    }
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => continue,
                    Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
                }
            }
            incoming = socket.recv() => {
                match incoming {
                    Some(Ok(Message::Close(_))) | None => break,
                    Some(Err(_)) => break,
                    _ => {}
                }
            }
        }
    }
}
