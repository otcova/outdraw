pub mod drawing;
pub mod games;
pub mod players;
pub mod ws;

use std::net::SocketAddr;
use std::time::Duration;

use axum::extract::{ConnectInfo, DefaultBodyLimit, Request, State};
use axum::http::{HeaderName, Method, StatusCode};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::routing::{delete, get, patch, post};
use axum::{Json, Router};
use serde_json::json;

use crate::auth::ACT_AS_PLAYER_HEADER;
use crate::AppState;

async fn health(State(state): State<AppState>) -> Response {
    let result = state.read().and_then(|conn| {
        conn.query_row("SELECT 1", [], |row| row.get::<_, i64>(0))
            .map_err(crate::error::ApiError::from)
    });
    match result {
        Ok(_) => (StatusCode::OK, "ok").into_response(),
        Err(_) => (StatusCode::SERVICE_UNAVAILABLE, "unhealthy").into_response(),
    }
}

async fn rate_limit_middleware(
    State(state): State<AppState>,
    request: Request,
    next: Next,
) -> Response {
    let path = request.uri().path().to_string();
    if path == "/health" || path == "/api/ws" {
        return next.run(request).await;
    }
    let ip = match request.extensions().get::<ConnectInfo<SocketAddr>>() {
        Some(ConnectInfo(addr)) if addr.ip().is_loopback() => request
            .headers()
            .get("x-forwarded-for")
            .and_then(|value| value.to_str().ok())
            .and_then(|value| {
                value
                    .split(',')
                    .map(str::trim)
                    .rfind(|entry| !entry.is_empty())
            })
            .map(ToString::to_string)
            .unwrap_or_else(|| addr.ip().to_string()),
        Some(ConnectInfo(addr)) => addr.ip().to_string(),
        None => request
            .headers()
            .get("x-forwarded-for")
            .and_then(|value| value.to_str().ok())
            .and_then(|value| {
                value
                    .split(',')
                    .map(str::trim)
                    .rfind(|entry| !entry.is_empty())
            })
            .map(ToString::to_string)
            .unwrap_or_else(|| "unknown".to_string()),
    };
    let method = request.method().clone();
    let is_write = !matches!(
        method,
        axum::http::Method::GET | axum::http::Method::HEAD | axum::http::Method::OPTIONS
    );
    let (limit, key) = if is_write {
        (240, format!("write:{ip}"))
    } else {
        (480, format!("read:{ip}"))
    };
    if !state.check_rate_limit(&key, limit, Duration::from_secs(60)) {
        return (
            StatusCode::TOO_MANY_REQUESTS,
            Json(json!({
                "error": "rate_limited",
                "message": "Too many requests. Please try again shortly."
            })),
        )
            .into_response();
    }
    next.run(request).await
}

async fn view_as_guard(request: Request, next: Next) -> Response {
    if request
        .headers()
        .contains_key(HeaderName::from_static(ACT_AS_PLAYER_HEADER))
        && !matches!(
            request.method(),
            &Method::GET | &Method::HEAD | &Method::OPTIONS
        )
    {
        return (
            StatusCode::FORBIDDEN,
            Json(json!({
                "error": "forbidden",
                "message": "View-as mode is read-only"
            })),
        )
            .into_response();
    }
    next.run(request).await
}

pub fn router(state: AppState) -> Router {
    let action_routes = Router::new()
        .route(
            "/api/games/{id}/actions",
            get(drawing::get_actions).post(drawing::post_action),
        )
        .layer(DefaultBodyLimit::max(512 * 1024));
    let batch_routes = Router::new()
        .route(
            "/api/games/{id}/actions/batch",
            post(drawing::post_actions_batch),
        )
        .layer(DefaultBodyLimit::max(1024 * 1024));

    let routes = Router::new()
        .route("/health", get(health))
        .route("/api/admin/status", get(players::admin_status))
        .route("/api/ws", get(ws::connect))
        .route("/api/ws-ticket", post(ws::create_ticket))
        .route(
            "/api/shares/{token}/ws-ticket",
            post(ws::create_share_ticket),
        )
        .route("/api/me", get(players::me))
        .route(
            "/api/players",
            get(players::list_players).post(players::create_player),
        )
        .route("/api/players/{id}", patch(players::patch_player))
        .route("/api/players/{id}/new-token", post(players::new_token))
        .route(
            "/api/games",
            get(games::list_all_games).post(games::create_game),
        )
        .route(
            "/api/games/{id}",
            patch(games::patch_game).delete(games::delete_game),
        )
        .route("/api/games/{id}/invite", post(games::invite))
        .route(
            "/api/games/{id}/invitations/accept",
            post(games::accept_invitation),
        )
        .route(
            "/api/games/{id}/invitations/decline",
            post(games::decline_invitation),
        )
        .route(
            "/api/games/{id}/members/{player_id}",
            delete(games::remove_member),
        )
        .route("/api/shares/{token}/meta", get(drawing::share_meta))
        .route("/api/shares/{token}/actions", get(drawing::share_actions))
        .route("/api/games/{id}/meta", get(drawing::meta))
        .route("/api/games/{id}/undo", post(drawing::undo))
        .route("/api/games/{id}/frames/start", post(drawing::start_frame))
        .route("/api/games/{id}/frames/finish", post(drawing::finish_frame))
        .route("/api/games/{id}/frames/reopen", post(drawing::reopen_frame))
        .route(
            "/api/games/{id}/frames/force-finish",
            post(drawing::force_finish),
        )
        .merge(action_routes)
        .merge(batch_routes);

    let rate_state = state.clone();
    routes
        .layer(DefaultBodyLimit::max(16 * 1024))
        .layer(middleware::from_fn_with_state(
            rate_state,
            rate_limit_middleware,
        ))
        .layer(middleware::from_fn(view_as_guard))
        .with_state(state)
}
