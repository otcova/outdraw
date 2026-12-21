pub mod drawing;
pub mod games;
pub mod players;
pub mod ws;

use axum::routing::{delete, get, patch, post};
use axum::Router;

use crate::AppState;

pub fn router(state: AppState) -> Router {
    Router::new()
        .route("/health", get(|| async { "ok" }))
        .route("/api/ws", get(ws::connect))
        .route("/api/me", get(players::me))
        .route(
            "/api/players",
            get(players::list_players).post(players::create_player),
        )
        .route("/api/players/{id}", patch(players::patch_player))
        .route(
            "/api/players/{id}/rotate-token",
            post(players::rotate_token),
        )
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
        .route(
            "/api/games/{id}/actions",
            get(drawing::get_actions).post(drawing::post_action),
        )
        .route("/api/games/{id}/undo", post(drawing::undo))
        .route("/api/games/{id}/frames/start", post(drawing::start_frame))
        .route("/api/games/{id}/frames/finish", post(drawing::finish_frame))
        .route("/api/games/{id}/frames/reopen", post(drawing::reopen_frame))
        .route(
            "/api/games/{id}/frames/force-finish",
            post(drawing::force_finish),
        )
        .with_state(state)
}
