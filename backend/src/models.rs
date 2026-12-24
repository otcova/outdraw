use serde::{Deserialize, Serialize};

use crate::error::ApiError;

#[derive(Debug, Deserialize)]
pub struct CreatePlayerReq {
    pub username: String,
    #[serde(default)]
    pub is_root: bool,
}

#[derive(Debug, Serialize)]
pub struct CreatePlayerResp {
    pub id: i64,
    pub username: String,
    pub secret_token: String,
}

#[derive(Debug, Serialize)]
pub struct PlayerGameInvitation {
    pub id: i64,
    pub title: String,
    pub role: String,
    pub host_username: String,
    pub updated_at: i64,
}

#[derive(Debug, Deserialize)]
pub struct PatchPlayerReq {
    pub username: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct PlayerListItem {
    pub id: i64,
    pub username: String,
    pub is_root: bool,
}

#[derive(Debug, Serialize)]
pub struct RotateTokenResp {
    pub id: i64,
    pub secret_token: String,
}

#[derive(Debug, Serialize)]
pub struct PlayerGame {
    pub id: i64,
    pub title: String,
    pub role: String,
    pub is_host: bool,
    pub frame_count: i64,
    pub open_frame_author: Option<String>,
    pub updated_at: i64,
}

#[derive(Debug, Serialize)]
pub struct MeResp {
    pub id: i64,
    pub username: String,
    pub is_root: bool,
    pub games: Vec<PlayerGame>,
    pub invitations: Vec<PlayerGameInvitation>,
}

#[derive(Debug, Deserialize)]
pub struct CreateGameReq {
    pub title: String,
}

#[derive(Debug, Serialize)]
pub struct GameCreatedResp {
    pub id: i64,
    pub title: String,
}

#[derive(Debug, Deserialize)]
pub struct PatchGameReq {
    pub title: Option<String>,
    pub host_player_id: Option<i64>,
    pub show_erased_strokes: Option<bool>,
    pub rotate_share_token: Option<bool>,
}

#[derive(Debug, Serialize)]
pub struct GameListItem {
    pub id: i64,
    pub title: String,
    pub host_player_id: i64,
    pub host_username: String,
    pub frame_count: i64,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Debug, Deserialize)]
pub struct InviteReq {
    pub username: String,
    pub role: String,
    #[serde(default)]
    pub create_if_missing: bool,
}

#[derive(Debug, Serialize)]
pub struct InviteResp {
    pub player_id: i64,
    pub username: String,
    pub role: String,
    pub created: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub secret_token: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct MemberInfo {
    pub id: i64,
    pub username: String,
    pub role: String,
    pub is_host: bool,
    pub status: String,
}

#[derive(Debug, Serialize)]
pub struct FrameInfo {
    pub frame_index: i64,
    pub author_id: i64,
    pub author_username: String,
    pub end_seq: i64,
    pub is_open: bool,
    pub cam_x: f64,
    pub cam_y: f64,
    pub cam_zoom: f64,
    pub cam_w: f64,
    pub cam_h: f64,
    pub started_at: i64,
    pub updated_at: i64,
}

#[derive(Debug, Serialize)]
pub struct MetaResp {
    pub id: i64,
    pub title: String,
    pub role: String,
    pub is_host: bool,
    pub revision: i64,
    pub show_erased_strokes: bool,
    pub share_token: String,
    pub members: Vec<MemberInfo>,
    pub frames: Vec<FrameInfo>,
}

#[derive(Debug, Deserialize)]
pub struct FinishFrameReq {
    #[serde(default)]
    pub cam_x: f64,
    #[serde(default)]
    pub cam_y: f64,
    #[serde(default = "default_zoom")]
    pub cam_zoom: f64,
    #[serde(default)]
    pub cam_w: f64,
    #[serde(default)]
    pub cam_h: f64,
}

fn default_zoom() -> f64 {
    1.0
}

fn clean_text(
    raw: &str,
    min: usize,
    max: usize,
    error: &str,
    message: &str,
) -> Result<String, ApiError> {
    let value = raw.trim();
    let count = value.chars().count();
    if count < min || count > max || value.chars().any(|c| c.is_control()) {
        return Err(ApiError::bad_request(error, message));
    }
    Ok(value.to_string())
}

pub fn validate_username(raw: &str) -> Result<String, ApiError> {
    clean_text(
        raw,
        1,
        64,
        "invalid_username",
        "Username must be 1-64 characters without control characters",
    )
}

pub fn validate_title(raw: &str) -> Result<String, ApiError> {
    clean_text(
        raw,
        1,
        100,
        "invalid_title",
        "Title must be 1-100 characters without control characters",
    )
}
