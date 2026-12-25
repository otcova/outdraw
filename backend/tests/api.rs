use std::fs::OpenOptions;
use std::net::SocketAddr;
use std::path::Path;
use std::process::{Command, Output, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant};

use axum::body::Body;
use axum::extract::ConnectInfo;
use axum::http::{header, HeaderMap, Method, Request, StatusCode};
use axum::Router;
use http_body_util::BodyExt;
use outdraw_backend::auth::{decode_share_token, hash_token};
use outdraw_backend::db;
use outdraw_backend::{
    build_app, init_root, origin_matches, parse_cors_origins, validate_production_origin,
    validate_production_origins, AppState, DEFAULT_CORS_ORIGINS, DEV_CORS_ORIGINS,
};
use serde_json::{json, Value};
use tower::ServiceExt;

static NEXT_TEST_DB: AtomicU64 = AtomicU64::new(1);

fn test_db_path(label: &str) -> String {
    let n = NEXT_TEST_DB.fetch_add(1, Ordering::SeqCst);
    std::env::temp_dir()
        .join(format!(
            "outdraw-test-{label}-{}-{n}.db",
            std::process::id()
        ))
        .to_string_lossy()
        .to_string()
}

fn test_app() -> (Router, i64, String) {
    let path = test_db_path("app");
    let conn = db::open(&path).expect("open db");
    let (root_id, root_token, _) = init_root(&conn, "root").expect("init root");
    let app = build_app(AppState::new(conn));
    (app, root_id, root_token)
}

async fn request(
    app: &Router,
    method: Method,
    path: &str,
    token: Option<&str>,
    body: Option<Vec<u8>>,
) -> (StatusCode, Vec<u8>) {
    let (status, _, bytes) = request_with_headers(app, method, path, token, body, &[]).await;
    (status, bytes)
}

async fn request_with_headers(
    app: &Router,
    method: Method,
    path: &str,
    token: Option<&str>,
    body: Option<Vec<u8>>,
    extra_headers: &[(&str, &str)],
) -> (StatusCode, HeaderMap, Vec<u8>) {
    let mut builder = Request::builder().method(method).uri(path);
    if let Some(t) = token {
        builder = builder.header(header::AUTHORIZATION, format!("Bearer {t}"));
    }
    if body.is_some() {
        builder = builder.header(header::CONTENT_TYPE, "application/octet-stream");
    }
    for (name, value) in extra_headers {
        builder = builder.header(*name, *value);
    }
    let req = builder
        .body(body.map(Body::from).unwrap_or_else(Body::empty))
        .unwrap();
    let resp = app.clone().oneshot(req).await.unwrap();
    let status = resp.status();
    let headers = resp.headers().clone();
    let bytes = resp
        .into_body()
        .collect()
        .await
        .unwrap()
        .to_bytes()
        .to_vec();
    (status, headers, bytes)
}

fn batch_body(items: &[(u8, Vec<u8>)]) -> Vec<u8> {
    let mut out = Vec::new();
    out.extend_from_slice(&(items.len() as u16).to_le_bytes());
    for (kind, payload) in items {
        out.push(*kind);
        out.extend_from_slice(&(payload.len() as u32).to_le_bytes());
        out.extend_from_slice(payload);
    }
    out
}

async fn request_json(
    app: &Router,
    method: Method,
    path: &str,
    token: Option<&str>,
    body: Option<Value>,
) -> (StatusCode, Value) {
    let mut builder = Request::builder().method(method).uri(path);
    if let Some(t) = token {
        builder = builder.header(header::AUTHORIZATION, format!("Bearer {t}"));
    }
    let body_bytes = body.map(|b| serde_json::to_vec(&b).unwrap());
    if body_bytes.is_some() {
        builder = builder.header(header::CONTENT_TYPE, "application/json");
    }
    let req = builder
        .body(body_bytes.map(Body::from).unwrap_or_else(Body::empty))
        .unwrap();
    let resp = app.clone().oneshot(req).await.unwrap();
    let status = resp.status();
    let bytes = resp
        .into_body()
        .collect()
        .await
        .unwrap()
        .to_bytes()
        .to_vec();
    let json = if bytes.is_empty() {
        Value::Null
    } else {
        serde_json::from_slice(&bytes).unwrap_or(Value::Null)
    };
    (status, json)
}

fn stroke_payload_with_width(x: f32, base_width: f32) -> Vec<u8> {
    let mut p = Vec::new();
    p.extend_from_slice(&[10, 20, 30, 255]); // color
    p.extend_from_slice(&base_width.to_le_bytes()); // f32 base width
    p.extend_from_slice(&1u16.to_le_bytes()); // point count
    p.extend_from_slice(&x.to_le_bytes());
    p.extend_from_slice(&0.0f32.to_le_bytes());
    p.push((-2i8) as u8); // delta exponent
    assert_eq!(p.len(), 19);
    p
}

fn stroke_payload(x: f32) -> Vec<u8> {
    stroke_payload_with_width(x, 2.5)
}

fn stroke_action_body(x: f32) -> Vec<u8> {
    let mut body = vec![0u8];
    body.extend_from_slice(&stroke_payload(x));
    body
}

fn erase_action_body(target: u32) -> Vec<u8> {
    let mut body = vec![1u8];
    body.extend_from_slice(&target.to_le_bytes());
    body
}

async fn create_player(app: &Router, root_token: &str, username: &str) -> (i64, String) {
    let (status, body) = request_json(
        app,
        Method::POST,
        "/api/players",
        Some(root_token),
        Some(json!({"username": username, "is_root": false})),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{body}");
    (
        body["id"].as_i64().unwrap(),
        body["secret_token"].as_str().unwrap().to_string(),
    )
}

async fn create_game(app: &Router, token: &str, title: &str) -> i64 {
    let (status, body) = request_json(
        app,
        Method::POST,
        "/api/games",
        Some(token),
        Some(json!({"title": title})),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{body}");
    body["id"].as_i64().unwrap()
}

async fn invite(app: &Router, host_token: &str, game_id: i64, username: &str, role: &str) -> Value {
    let (status, body) = request_json(
        app,
        Method::POST,
        &format!("/api/games/{game_id}/invite"),
        Some(host_token),
        Some(json!({"username": username, "role": role, "create_if_missing": true})),
    )
    .await;
    assert!(status.is_success(), "{status} {body}");
    body
}

async fn accept_invitation(app: &Router, game_id: i64, token: &str) {
    let (status, body) = request_json(
        app,
        Method::POST,
        &format!("/api/games/{game_id}/invitations/accept"),
        Some(token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::NO_CONTENT, "{body}");
}

#[test]
fn init_root_creates_hashed_22_char_token_and_new_token_on_rerun() {
    let path = test_db_path("init-root");
    let conn = db::open(&path).unwrap();
    let (id, token, created) = init_root(&conn, "admin").unwrap();
    assert!(created);
    assert_eq!(token.len(), 22);
    let stored_hash: Vec<u8> = conn
        .query_row(
            "SELECT token_hash FROM players WHERE id = ?1",
            [id],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(stored_hash.len(), 32);
    assert_ne!(stored_hash, token.as_bytes());
    assert_eq!(
        stored_hash,
        outdraw_backend::auth::hash_token(&token).to_vec()
    );

    let (_, token2, created2) = init_root(&conn, "admin").unwrap();
    assert!(!created2);
    assert_ne!(token, token2);
    assert_eq!(token2.len(), 22);
    let stored_hash2: Vec<u8> = conn
        .query_row(
            "SELECT token_hash FROM players WHERE id = ?1",
            [id],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(stored_hash2.len(), 32);
    assert_eq!(
        stored_hash2,
        outdraw_backend::auth::hash_token(&token2).to_vec()
    );
    let _ = std::fs::remove_file(&path);
}

#[tokio::test]
async fn auth_and_token_new_link() {
    let (app, _, root_token) = test_app();

    // Missing token is unauthorized.
    let (status, _) = request(&app, Method::GET, "/api/me", None, None).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);

    // Root can create players; non-root cannot.
    let (bob_id, bob_token) = create_player(&app, &root_token, "bob").await;
    let (status, _) = request_json(
        &app,
        Method::POST,
        "/api/players",
        Some(&bob_token),
        Some(json!({"username": "eve"})),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);

    // Bob can call /api/me.
    let (status, me) = request_json(&app, Method::GET, "/api/me", Some(&bob_token), None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(me["username"], "bob");

    // Create a new link for Bob: old token invalidated, new token works.
    let (status, created_link) = request_json(
        &app,
        Method::POST,
        &format!("/api/players/{bob_id}/new-token"),
        Some(&root_token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let new_token = created_link["secret_token"].as_str().unwrap().to_string();
    assert_eq!(new_token.len(), 22);
    assert_ne!(new_token, bob_token);

    let (status, _) = request(&app, Method::GET, "/api/me", Some(&bob_token), None).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    let (status, _) = request(&app, Method::GET, "/api/me", Some(&new_token), None).await;
    assert_eq!(status, StatusCode::OK);

    // Players can generate their own new secret link.
    let (status, own_created) = request_json(
        &app,
        Method::POST,
        &format!("/api/players/{bob_id}/new-token"),
        Some(&new_token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let own_new_token = own_created["secret_token"].as_str().unwrap().to_string();
    assert_ne!(own_new_token, new_token);
    let (status, _) = request(&app, Method::GET, "/api/me", Some(&new_token), None).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    let (status, _) = request(&app, Method::GET, "/api/me", Some(&own_new_token), None).await;
    assert_eq!(status, StatusCode::OK);

    // Players cannot create a new link for another player.
    let (carol_id, _) = create_player(&app, &root_token, "carol").await;
    let (status, _) = request(
        &app,
        Method::POST,
        &format!("/api/players/{carol_id}/new-token"),
        Some(&own_new_token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
}

#[tokio::test]
async fn frame_locking_conflict_and_idempotent_start() {
    let (app, _, root_token) = test_app();
    let game_id = create_game(&app, &root_token, "Tower War").await;
    let (_, bob_token) = create_player(&app, &root_token, "bob").await;
    invite(&app, &root_token, game_id, "bob", "painter").await;
    accept_invitation(&app, game_id, &bob_token).await;

    let (status, body) = request_json(
        &app,
        Method::POST,
        &format!("/api/games/{game_id}/frames/start"),
        Some(&root_token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{body}");
    assert_eq!(body["frame_index"], 0);

    // Same player starting again is idempotent.
    let (status, _) = request_json(
        &app,
        Method::POST,
        &format!("/api/games/{game_id}/frames/start"),
        Some(&root_token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    // Second painter is locked out.
    let (status, _) = request_json(
        &app,
        Method::POST,
        &format!("/api/games/{game_id}/frames/start"),
        Some(&bob_token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT);

    let (status, _) = request(
        &app,
        Method::POST,
        &format!("/api/games/{game_id}/actions"),
        Some(&bob_token),
        Some(stroke_action_body(1.0)),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT);
}

#[tokio::test]
async fn f32_stroke_roundtrips_at_extreme_widths_and_can_be_erased() {
    let (app, _, root_token) = test_app();
    let game_id = create_game(&app, &root_token, "Stroke Widths").await;
    let start = format!("/api/games/{game_id}/frames/start");
    let actions = format!("/api/games/{game_id}/actions");
    request_json(&app, Method::POST, &start, Some(&root_token), None).await;

    for (index, width) in [1e-12f32, 0.0001, 1e12].into_iter().enumerate() {
        let mut body = vec![0u8];
        body.extend_from_slice(&stroke_payload_with_width(1.5 + index as f32, width));
        let (status, _) =
            request(&app, Method::POST, &actions, Some(&root_token), Some(body)).await;
        assert_eq!(status, StatusCode::CREATED);
    }
    let (status, _) = request(
        &app,
        Method::POST,
        &actions,
        Some(&root_token),
        Some(erase_action_body(1)),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
}

#[tokio::test]
async fn smart_erase_pops_last_stroke_and_appends_older_erase() {
    let (app, _, root_token) = test_app();
    let game_id = create_game(&app, &root_token, "House").await;
    let start = format!("/api/games/{game_id}/frames/start");
    let actions_path = format!("/api/games/{game_id}/actions");

    request_json(&app, Method::POST, &start, Some(&root_token), None).await;
    let (status, body) = request(
        &app,
        Method::POST,
        &actions_path,
        Some(&root_token),
        Some(stroke_action_body(1.0)),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let v: Value = serde_json::from_slice(&body).unwrap();
    let seq0 = v["seq"].as_i64().unwrap();
    assert_eq!(seq0, 0);

    let (status, body) = request(
        &app,
        Method::POST,
        &actions_path,
        Some(&root_token),
        Some(stroke_action_body(2.0)),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let v: Value = serde_json::from_slice(&body).unwrap();
    let seq1 = v["seq"].as_i64().unwrap();
    assert_eq!(seq1, 1);

    // Erasing the most recent stroke is popped like undo.
    let (status, body) = request(
        &app,
        Method::POST,
        &actions_path,
        Some(&root_token),
        Some(erase_action_body(seq1 as u32)),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let v: Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(v["action"], "popped");

    // Add another stroke and erase the older stroke 0: appended normally.
    let (status, body) = request(
        &app,
        Method::POST,
        &actions_path,
        Some(&root_token),
        Some(stroke_action_body(3.0)),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let v: Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(v["seq"], 1);

    let (status, body) = request(
        &app,
        Method::POST,
        &actions_path,
        Some(&root_token),
        Some(erase_action_body(0)),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let v: Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(v["seq"], 2);
}

#[tokio::test]
async fn undo_to_empty_frame_auto_deletes_and_releases_lock() {
    let (app, _, root_token) = test_app();
    let game_id = create_game(&app, &root_token, "House").await;
    let (_, bob_token) = create_player(&app, &root_token, "bob").await;
    invite(&app, &root_token, game_id, "bob", "painter").await;
    accept_invitation(&app, game_id, &bob_token).await;
    let start = format!("/api/games/{game_id}/frames/start");
    let actions_path = format!("/api/games/{game_id}/actions");
    let undo_path = format!("/api/games/{game_id}/undo");

    request_json(&app, Method::POST, &start, Some(&root_token), None).await;

    // Undo on empty open frame is rejected.
    let (status, _) = request_json(&app, Method::POST, &undo_path, Some(&root_token), None).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);

    request(
        &app,
        Method::POST,
        &actions_path,
        Some(&root_token),
        Some(stroke_action_body(1.0)),
    )
    .await;

    let (status, body) =
        request_json(&app, Method::POST, &undo_path, Some(&root_token), None).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["frame_deleted"], true);

    // Lock released: Bob can start a frame now.
    let (status, body) = request_json(&app, Method::POST, &start, Some(&bob_token), None).await;
    assert_eq!(status, StatusCode::CREATED, "{body}");
    assert_eq!(body["frame_index"], 0);
}

type ParsedActionsStream = (u32, u32, Vec<(u32, u8, Vec<u8>)>);

fn parse_actions_stream(bytes: &[u8]) -> ParsedActionsStream {
    assert!(bytes.len() >= 8);
    let revision = u32::from_le_bytes(bytes[0..4].try_into().unwrap());
    let truncate_to = u32::from_le_bytes(bytes[4..8].try_into().unwrap());
    let mut records = Vec::new();
    let mut off = 8;
    while off < bytes.len() {
        let seq = u32::from_le_bytes(bytes[off..off + 4].try_into().unwrap());
        let kind = bytes[off + 4];
        let len = u32::from_le_bytes(bytes[off + 5..off + 9].try_into().unwrap()) as usize;
        let payload = bytes[off + 9..off + 9 + len].to_vec();
        records.push((seq, kind, payload));
        off += 9 + len;
    }
    (revision, truncate_to, records)
}

#[tokio::test]
async fn undo_sync_truncation_and_fresh_client() {
    let (app, _, root_token) = test_app();
    let game_id = create_game(&app, &root_token, "House").await;
    let start = format!("/api/games/{game_id}/frames/start");
    let actions_path = format!("/api/games/{game_id}/actions");
    let finish = format!("/api/games/{game_id}/frames/finish");
    let undo = format!("/api/games/{game_id}/undo");

    // Frame 0 with two strokes.
    request_json(&app, Method::POST, &start, Some(&root_token), None).await;
    request(
        &app,
        Method::POST,
        &actions_path,
        Some(&root_token),
        Some(stroke_action_body(1.0)),
    )
    .await;
    request(
        &app,
        Method::POST,
        &actions_path,
        Some(&root_token),
        Some(stroke_action_body(2.0)),
    )
    .await;
    let (status, _) = request_json(
        &app,
        Method::POST,
        &finish,
        Some(&root_token),
        Some(json!({"cam_x": 5.0, "cam_y": 6.0, "cam_zoom": 1.5, "cam_w": 480.0, "cam_h": 320.0})),
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    // Frame 1 with two strokes, then undo the last one (frame stays open with 1 stroke).
    request_json(&app, Method::POST, &start, Some(&root_token), None).await;
    request(
        &app,
        Method::POST,
        &actions_path,
        Some(&root_token),
        Some(stroke_action_body(3.0)),
    )
    .await;
    request(
        &app,
        Method::POST,
        &actions_path,
        Some(&root_token),
        Some(stroke_action_body(4.0)),
    )
    .await;
    let (status, body) = request_json(&app, Method::POST, &undo, Some(&root_token), None).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["frame_deleted"], false);
    let after_undo_rev = body["revision"].as_i64().unwrap();

    // A stale client (client_rev=0 < last_undo_rev) gets truncate_to = 2 and only seq 2.
    let (status, bytes) = request(
        &app,
        Method::GET,
        &format!("{actions_path}?after_seq=0&client_rev=0"),
        Some(&root_token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let (revision, truncate_to, records) = parse_actions_stream(&bytes);
    assert_eq!(revision as i64, after_undo_rev);
    assert_eq!(truncate_to, 3);
    assert!(records.is_empty());

    // A fresh client passing the current revision gets the full stream, no truncation.
    let (_, bytes) = request(
        &app,
        Method::GET,
        &format!("{actions_path}?after_seq=0&client_rev={after_undo_rev}"),
        Some(&root_token),
        None,
    )
    .await;
    let (_, truncate_to, records) = parse_actions_stream(&bytes);
    assert_eq!(truncate_to, u32::MAX);
    assert_eq!(records.len(), 3);
    assert_eq!(
        records.iter().map(|r| r.0).collect::<Vec<_>>(),
        vec![0, 1, 2]
    );

    // Incremental fetch after seq 2 with current revision returns nothing new.
    let (_, bytes) = request(
        &app,
        Method::GET,
        &format!("{actions_path}?after_seq=3&client_rev={after_undo_rev}"),
        Some(&root_token),
        None,
    )
    .await;
    let (_, _, records) = parse_actions_stream(&bytes);
    assert!(records.is_empty());
}

#[tokio::test]
async fn meta_force_finish_reopen_and_invite_permissions() {
    let (app, root_id, root_token) = test_app();
    let game_id = create_game(&app, &root_token, "House").await;
    invite(&app, &root_token, game_id, "bob", "painter").await;
    let (spectator_id, spectator_token) = create_player(&app, &root_token, "spec").await;
    let _ = spectator_id;
    invite(&app, &root_token, game_id, "spec", "spectator").await;
    accept_invitation(&app, game_id, &spectator_token).await;

    // Non-existent username without create_if_missing returns user_not_found.
    let (status, body) = request_json(
        &app,
        Method::POST,
        &format!("/api/games/{game_id}/invite"),
        Some(&root_token),
        Some(json!({"username": "nobody", "role": "painter", "create_if_missing": false})),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(body["error"], "user_not_found");

    // Spectator cannot draw.
    let (status, _) = request_json(
        &app,
        Method::POST,
        &format!("/api/games/{game_id}/frames/start"),
        Some(&spectator_token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);

    // Root opens a frame and draws.
    request_json(
        &app,
        Method::POST,
        &format!("/api/games/{game_id}/frames/start"),
        Some(&root_token),
        None,
    )
    .await;
    request(
        &app,
        Method::POST,
        &format!("/api/games/{game_id}/actions"),
        Some(&root_token),
        Some(stroke_action_body(1.0)),
    )
    .await;

    // Host force-finishes the open frame.
    let (status, body) = request_json(
        &app,
        Method::POST,
        &format!("/api/games/{game_id}/frames/force-finish"),
        Some(&root_token),
        Some(json!({"cam_x": 0.0, "cam_y": 0.0, "cam_zoom": 1.0, "cam_w": 480.0, "cam_h": 320.0})),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");

    let (status, meta) = request_json(
        &app,
        Method::GET,
        &format!("/api/games/{game_id}/meta"),
        Some(&spectator_token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(meta["frames"][0]["is_open"], false);
    assert!(meta["frames"][0]["started_at"].as_i64().unwrap_or(0) > 0);
    assert_eq!(meta["role"], "spectator");

    // Author can reopen the latest frame.
    let (status, body) = request_json(
        &app,
        Method::POST,
        &format!("/api/games/{game_id}/frames/reopen"),
        Some(&root_token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let (_, meta) = request_json(
        &app,
        Method::GET,
        &format!("/api/games/{game_id}/meta"),
        Some(&root_token),
        None,
    )
    .await;
    assert_eq!(meta["frames"][0]["is_open"], true);
    assert!(meta["frames"][0]["started_at"].as_i64().unwrap_or(0) > 0);
    assert_eq!(meta["members"][0]["id"], root_id);
    assert_eq!(meta["frames"][0]["cam_x"], 0.0);
}

#[tokio::test]
async fn invitations_require_acceptance_and_created_players_cleanup() {
    let (app, _, root_token) = test_app();
    let game_id = create_game(&app, &root_token, "House Rules").await;
    let (alice_id, alice_token) = create_player(&app, &root_token, "alice").await;
    let (bob_id, bob_token) = create_player(&app, &root_token, "bob").await;

    // Existing player receives an invitation rather than immediate membership.
    let (status, inv) = request_json(
        &app,
        Method::POST,
        &format!("/api/games/{game_id}/invite"),
        Some(&root_token),
        Some(json!({"username": "alice", "role": "painter", "create_if_missing": false})),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{inv}");
    assert_eq!(inv["created"], false);

    let (_, me) = request_json(&app, Method::GET, "/api/me", Some(&alice_token), None).await;
    assert_eq!(me["games"].as_array().unwrap().len(), 0);
    assert_eq!(me["invitations"][0]["id"], game_id);
    assert_eq!(me["invitations"][0]["host_username"], "root");

    // Pending invitee cannot enter the game before accepting.
    let (status, _) = request_json(
        &app,
        Method::GET,
        &format!("/api/games/{game_id}/meta"),
        Some(&alice_token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);

    accept_invitation(&app, game_id, &alice_token).await;
    let (_, me) = request_json(&app, Method::GET, "/api/me", Some(&alice_token), None).await;
    assert_eq!(me["games"][0]["id"], game_id);
    assert_eq!(me["invitations"].as_array().unwrap().len(), 0);
    let (status, _) = request_json(
        &app,
        Method::GET,
        &format!("/api/games/{game_id}/meta"),
        Some(&alice_token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    // Another existing player can decline and is removed from memberships.
    let (status, _) = request_json(
        &app,
        Method::POST,
        &format!("/api/games/{game_id}/invite"),
        Some(&root_token),
        Some(json!({"username": "bob", "role": "spectator", "create_if_missing": false})),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let (status, _) = request_json(
        &app,
        Method::POST,
        &format!("/api/games/{game_id}/invitations/decline"),
        Some(&bob_token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    let (_, me) = request_json(&app, Method::GET, "/api/me", Some(&bob_token), None).await;
    assert_eq!(me["invitations"].as_array().unwrap().len(), 0);
    let (_, meta) = request_json(
        &app,
        Method::GET,
        &format!("/api/games/{game_id}/meta"),
        Some(&root_token),
        None,
    )
    .await;
    assert!(meta["members"]
        .as_array()
        .unwrap()
        .iter()
        .all(|m| m["id"] != bob_id));
    let _ = alice_id;

    // Player can rename themselves, and conflicts are reported.
    let (status, body) = request_json(
        &app,
        Method::PATCH,
        &format!("/api/players/{alice_id}"),
        Some(&alice_token),
        Some(json!({"username": "alice-renamed"})),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["username"], "alice-renamed");
    let (status, _) = request_json(
        &app,
        Method::PATCH,
        &format!("/api/players/{alice_id}"),
        Some(&alice_token),
        Some(json!({"username": "bob"})),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT);

    // A player created by this game, with no drawings and no other game, is
    // removed together with the membership so the username can be reused.
    let (status, created) = request_json(
        &app,
        Method::POST,
        &format!("/api/games/{game_id}/invite"),
        Some(&root_token),
        Some(json!({"username": "newcomer", "role": "painter", "create_if_missing": true})),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{created}");
    let newcomer_id = created["player_id"].as_i64().unwrap();
    let (status, _) = request_json(
        &app,
        Method::DELETE,
        &format!("/api/games/{game_id}/members/{newcomer_id}"),
        Some(&root_token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    let (_, players) =
        request_json(&app, Method::GET, "/api/players", Some(&root_token), None).await;
    assert!(players
        .as_array()
        .unwrap()
        .iter()
        .all(|p| p["username"] != "newcomer"));
    let (status, recreated) = request_json(
        &app,
        Method::POST,
        &format!("/api/games/{game_id}/invite"),
        Some(&root_token),
        Some(json!({"username": "newcomer", "role": "painter", "create_if_missing": true})),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{recreated}");
    assert_ne!(recreated["player_id"], newcomer_id);
}

#[tokio::test]
async fn spectator_share_link_is_read_only_and_new_link_uses_saved_crop() {
    let (app, _, root_token) = test_app();
    let game_id = create_game(&app, &root_token, "Shared Story").await;

    let (status, _) = request_json(
        &app,
        Method::POST,
        &format!("/api/games/{game_id}/frames/start"),
        Some(&root_token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let (status, _) = request(
        &app,
        Method::POST,
        &format!("/api/games/{game_id}/actions"),
        Some(&root_token),
        Some(stroke_action_body(12.0)),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let (status, finished) = request_json(
        &app,
        Method::POST,
        &format!("/api/games/{game_id}/frames/finish"),
        Some(&root_token),
        Some(json!({
            "cam_x": 10.0,
            "cam_y": -5.0,
            "cam_zoom": 2.0,
            "cam_w": 480.0,
            "cam_h": 320.0
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{finished}");

    let (status, meta) = request_json(
        &app,
        Method::GET,
        &format!("/api/games/{game_id}/meta"),
        Some(&root_token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(meta["frames"][0]["cam_w"], 480.0);
    assert_eq!(meta["frames"][0]["cam_h"], 320.0);
    let share_token = meta["share_token"].as_str().unwrap().to_string();
    assert_eq!(share_token.len(), 22);

    // Anyone with the generic share token can read meta and actions as spectator.
    let (status, share_meta) = request_json(
        &app,
        Method::GET,
        &format!("/api/shares/{share_token}/meta"),
        None,
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{share_meta}");
    assert_eq!(share_meta["title"], "Shared Story");
    assert_eq!(share_meta["role"], "spectator");
    assert_eq!(share_meta["is_host"], false);
    let (status, stream) = request(
        &app,
        Method::GET,
        &format!("/api/shares/{share_token}/actions?after_seq=0&client_rev=0"),
        None,
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let (_, _, records) = parse_actions_stream(&stream);
    assert_eq!(records.len(), 1);

    // Share token cannot write actions or open settings-only mutation routes.
    let (status, _) = request(
        &app,
        Method::POST,
        &format!("/api/games/{game_id}/actions"),
        Some(&share_token),
        Some(stroke_action_body(1.0)),
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    let (status, _) = request_json(
        &app,
        Method::PATCH,
        &format!("/api/games/{game_id}"),
        Some(&share_token),
        Some(json!({"title": "Nope"})),
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);

    // Host can create a new spectator link; the old one stops working.
    let (status, patched) = request_json(
        &app,
        Method::PATCH,
        &format!("/api/games/{game_id}"),
        Some(&root_token),
        Some(json!({"new_share_token": true})),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{patched}");
    let new_share = patched["share_token"].as_str().unwrap().to_string();
    assert_ne!(new_share, share_token);
    let (status, _) = request_json(
        &app,
        Method::GET,
        &format!("/api/shares/{share_token}/meta"),
        None,
        None,
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let (status, _) = request_json(
        &app,
        Method::GET,
        &format!("/api/shares/{new_share}/meta"),
        None,
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
}

#[tokio::test]
async fn host_can_edit_others_latest_frame_and_frame_force_finish() {
    let (app, root_id, root_token) = test_app();
    let game_id = create_game(&app, &root_token, "Host Editing").await;
    let (_, alice_token) = create_player(&app, &root_token, "alice").await;
    let inv = invite(&app, &root_token, game_id, "alice", "painter").await;
    assert_eq!(inv["role"], "painter");
    accept_invitation(&app, game_id, &alice_token).await;

    // Alice draws and finishes a frame.
    let (status, _) = request_json(
        &app,
        Method::POST,
        &format!("/api/games/{game_id}/frames/start"),
        Some(&alice_token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let (status, _) = request(
        &app,
        Method::POST,
        &format!("/api/games/{game_id}/actions"),
        Some(&alice_token),
        Some(stroke_action_body(9.0)),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let (status, _) = request_json(
        &app,
        Method::POST,
        &format!("/api/games/{game_id}/frames/finish"),
        Some(&alice_token),
        Some(json!({"cam_x": 2.0, "cam_y": 3.0, "cam_zoom": 1.0, "cam_w": 480.0, "cam_h": 320.0})),
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    // The host reopens Alice's latest frame and claims it for editing.
    let (status, reopened) = request_json(
        &app,
        Method::POST,
        &format!("/api/games/{game_id}/frames/reopen"),
        Some(&root_token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{reopened}");
    let (_, meta) = request_json(
        &app,
        Method::GET,
        &format!("/api/games/{game_id}/meta"),
        Some(&root_token),
        None,
    )
    .await;
    assert_eq!(meta["frames"][0]["is_open"], true);
    assert_eq!(meta["frames"][0]["author_id"], root_id);
    let (status, _) = request(
        &app,
        Method::POST,
        &format!("/api/games/{game_id}/actions"),
        Some(&root_token),
        Some(stroke_action_body(11.0)),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let (status, _) = request_json(
        &app,
        Method::POST,
        &format!("/api/games/{game_id}/frames/finish"),
        Some(&root_token),
        Some(json!({"cam_x": 2.0, "cam_y": 3.0, "cam_zoom": 1.0, "cam_w": 480.0, "cam_h": 320.0})),
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    // Alice starts another frame and the host force-finishes it with a crop.
    let (status, _) = request_json(
        &app,
        Method::POST,
        &format!("/api/games/{game_id}/frames/start"),
        Some(&alice_token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let (status, _) = request(
        &app,
        Method::POST,
        &format!("/api/games/{game_id}/actions"),
        Some(&alice_token),
        Some(stroke_action_body(15.0)),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let (status, forced) = request_json(
        &app,
        Method::POST,
        &format!("/api/games/{game_id}/frames/force-finish"),
        Some(&root_token),
        Some(json!({"cam_x": 7.0, "cam_y": 8.0, "cam_zoom": 1.5, "cam_w": 240.0, "cam_h": 160.0})),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{forced}");
    let (_, meta) = request_json(
        &app,
        Method::GET,
        &format!("/api/games/{game_id}/meta"),
        Some(&root_token),
        None,
    )
    .await;
    let frame = &meta["frames"][1];
    assert_eq!(frame["is_open"], false);
    assert_eq!(frame["cam_x"], 7.0);
    assert_eq!(frame["cam_y"], 8.0);
    assert_eq!(frame["cam_zoom"], 1.5);
    assert_eq!(frame["cam_w"], 240.0);
    assert_eq!(frame["cam_h"], 160.0);
}

#[tokio::test]
async fn players_list_never_exposes_secret_tokens() {
    let (app, _, root_token) = test_app();
    let _ = create_player(&app, &root_token, "bob").await;
    let (status, players) =
        request_json(&app, Method::GET, "/api/players", Some(&root_token), None).await;
    assert_eq!(status, StatusCode::OK);
    let arr = players.as_array().unwrap();
    assert!(arr.iter().all(|p| p.get("secret_token").is_none()));
    assert!(arr.iter().any(|p| p["username"] == "bob"));
}

#[tokio::test]
async fn reopen_after_rewrite_uses_precise_truncation_history() {
    let (app, _, root_token) = test_app();
    let game_id = create_game(&app, &root_token, "Rewrite").await;
    let start = format!("/api/games/{game_id}/frames/start");
    let actions = format!("/api/games/{game_id}/actions");
    let finish = format!("/api/games/{game_id}/frames/finish");
    let reopen = format!("/api/games/{game_id}/frames/reopen");
    let undo = format!("/api/games/{game_id}/undo");

    request_json(&app, Method::POST, &start, Some(&root_token), None).await;
    for x in [0.0, 1.0, 2.0] {
        let (status, _) = request(
            &app,
            Method::POST,
            &actions,
            Some(&root_token),
            Some(stroke_action_body(x)),
        )
        .await;
        assert_eq!(status, StatusCode::CREATED);
    }
    let (status, _) = request_json(
        &app,
        Method::POST,
        &finish,
        Some(&root_token),
        Some(json!({"cam_x": 0.0, "cam_y": 0.0, "cam_zoom": 1.0, "cam_w": 480.0, "cam_h": 320.0})),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let (_, meta) = request_json(
        &app,
        Method::GET,
        &format!("/api/games/{game_id}/meta"),
        Some(&root_token),
        None,
    )
    .await;
    let rev_a = meta["revision"].as_i64().unwrap();

    let (status, _) = request_json(&app, Method::POST, &reopen, Some(&root_token), None).await;
    assert_eq!(status, StatusCode::OK);
    for _ in 0..2 {
        let (status, body) = request_json(&app, Method::POST, &undo, Some(&root_token), None).await;
        assert_eq!(status, StatusCode::OK, "{body}");
    }
    let (status, _) = request(
        &app,
        Method::POST,
        &actions,
        Some(&root_token),
        Some(stroke_action_body(9.0)),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let (status, _) = request_json(
        &app,
        Method::POST,
        &finish,
        Some(&root_token),
        Some(json!({"cam_x": 0.0, "cam_y": 0.0, "cam_zoom": 1.0, "cam_w": 480.0, "cam_h": 320.0})),
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    let (status, bytes) = request(
        &app,
        Method::GET,
        &format!("{actions}?after_seq=3&client_rev={rev_a}"),
        Some(&root_token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let (_, truncate_to, records) = parse_actions_stream(&bytes);
    assert_eq!(truncate_to, 1);
    assert_eq!(records.len(), 1);
    assert_eq!(records[0].0, 1);
    let replacement_x = f32::from_le_bytes(records[0].2[10..14].try_into().unwrap());
    assert_eq!(replacement_x, 9.0);
}

#[tokio::test]
async fn spectator_host_cannot_reopen_and_force_finish_deletes_empty_frame() {
    let (app, _, root_token) = test_app();
    let (_, host_token) = create_player(&app, &root_token, "hosty").await;
    let game_id = create_game(&app, &host_token, "Roles").await;
    let start = format!("/api/games/{game_id}/frames/start");
    let finish = format!("/api/games/{game_id}/frames/finish");
    let reopen = format!("/api/games/{game_id}/frames/reopen");
    let invite_path = format!("/api/games/{game_id}/invite");

    request_json(&app, Method::POST, &start, Some(&host_token), None).await;
    request(
        &app,
        Method::POST,
        &format!("/api/games/{game_id}/actions"),
        Some(&host_token),
        Some(stroke_action_body(1.0)),
    )
    .await;
    request_json(
        &app,
        Method::POST,
        &finish,
        Some(&host_token),
        Some(json!({"cam_x": 0.0, "cam_y": 0.0, "cam_zoom": 1.0, "cam_w": 480.0, "cam_h": 320.0})),
    )
    .await;

    // Host switches self to spectator; reopening must fail with guidance.
    let (status, _) = request_json(
        &app,
        Method::POST,
        &invite_path,
        Some(&host_token),
        Some(json!({"username": "hosty", "role": "spectator", "create_if_missing": false})),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let (status, body) = request_json(&app, Method::POST, &reopen, Some(&host_token), None).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert!(body["message"]
        .as_str()
        .unwrap()
        .contains("Switch your role"));
    let (_, meta) = request_json(
        &app,
        Method::GET,
        &format!("/api/games/{game_id}/meta"),
        Some(&host_token),
        None,
    )
    .await;
    assert_eq!(meta["frames"][0]["is_open"], false);

    // Root is allowed to reopen despite membership role, then finish it again.
    let (status, _) = request_json(&app, Method::POST, &reopen, Some(&root_token), None).await;
    assert_eq!(status, StatusCode::OK);
    let (status, _) = request_json(
        &app,
        Method::POST,
        &format!("/api/games/{game_id}/frames/force-finish"),
        Some(&root_token),
        Some(json!({"cam_x": 0.0, "cam_y": 0.0, "cam_zoom": 1.0, "cam_w": 480.0, "cam_h": 320.0})),
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    // Start an empty second frame as root (host is spectator, root painter) and
    // force-finish it away.
    let (status, _) = request_json(&app, Method::POST, &start, Some(&root_token), None).await;
    assert_eq!(status, StatusCode::CREATED);
    let (status, body) = request_json(
        &app,
        Method::POST,
        &format!("/api/games/{game_id}/frames/force-finish"),
        Some(&root_token),
        Some(json!({"cam_x": 0.0, "cam_y": 0.0, "cam_zoom": 1.0, "cam_w": 480.0, "cam_h": 320.0})),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["frame_deleted"], true);
    assert_eq!(body["finished"], false);
    let (_, meta) = request_json(
        &app,
        Method::GET,
        &format!("/api/games/{game_id}/meta"),
        Some(&root_token),
        None,
    )
    .await;
    assert_eq!(meta["frames"].as_array().unwrap().len(), 1);
    assert_eq!(meta["frames"][0]["is_open"], false);
}

#[tokio::test]
async fn cannot_remove_or_demote_player_with_open_frame() {
    let (app, _, root_token) = test_app();
    let game_id = create_game(&app, &root_token, "Locked").await;
    let (bob_id, bob_token) = create_player(&app, &root_token, "bob").await;
    invite(&app, &root_token, game_id, "bob", "painter").await;
    accept_invitation(&app, game_id, &bob_token).await;
    let (status, _) = request_json(
        &app,
        Method::POST,
        &format!("/api/games/{game_id}/frames/start"),
        Some(&bob_token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);

    let (status, body) = request_json(
        &app,
        Method::DELETE,
        &format!("/api/games/{game_id}/members/{bob_id}"),
        Some(&root_token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert_eq!(body["error"], "player_has_open_frame");

    let (status, body) = request_json(
        &app,
        Method::POST,
        &format!("/api/games/{game_id}/invite"),
        Some(&root_token),
        Some(json!({"username": "bob", "role": "spectator", "create_if_missing": false})),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert_eq!(body["error"], "player_has_open_frame");

    let (status, _) = request_json(
        &app,
        Method::POST,
        &format!("/api/games/{game_id}/frames/force-finish"),
        Some(&root_token),
        Some(json!({"cam_x": 0.0, "cam_y": 0.0, "cam_zoom": 1.0, "cam_w": 480.0, "cam_h": 320.0})),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let (status, _) = request_json(
        &app,
        Method::POST,
        &format!("/api/games/{game_id}/invite"),
        Some(&root_token),
        Some(json!({"username": "bob", "role": "spectator", "create_if_missing": false})),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let (status, _) = request_json(
        &app,
        Method::DELETE,
        &format!("/api/games/{game_id}/members/{bob_id}"),
        Some(&root_token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::NO_CONTENT);
}

#[tokio::test]
async fn action_auth_order_and_erase_target_validation() {
    let (app, _, root_token) = test_app();
    let game_id = create_game(&app, &root_token, "Validation").await;
    let actions = format!("/api/games/{game_id}/actions");

    // Unauthenticated garbage must fail authentication before payload parsing.
    let (status, _) = request(&app, Method::POST, &actions, None, Some(vec![99, 1, 2])).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    let (status, _) = request(
        &app,
        Method::POST,
        &actions,
        Some(&root_token),
        Some(vec![99, 1, 2]),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);

    request_json(
        &app,
        Method::POST,
        &format!("/api/games/{game_id}/frames/start"),
        Some(&root_token),
        None,
    )
    .await;
    for x in [0.0, 1.0, 2.0] {
        request(
            &app,
            Method::POST,
            &actions,
            Some(&root_token),
            Some(stroke_action_body(x)),
        )
        .await;
    }
    // seq0, seq1, seq2 are strokes; erase seq0 as seq3, then add seq4.
    let (status, _) = request(
        &app,
        Method::POST,
        &actions,
        Some(&root_token),
        Some(erase_action_body(0)),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let (status, _) = request(
        &app,
        Method::POST,
        &actions,
        Some(&root_token),
        Some(stroke_action_body(3.0)),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);

    // seq3 is an erase action (kind 1); it cannot be an erase target.
    let (status, body) = request(
        &app,
        Method::POST,
        &actions,
        Some(&root_token),
        Some(erase_action_body(3)),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    let v: Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(v["error"], "invalid_erase");

    let (status, body) = request(
        &app,
        Method::POST,
        &actions,
        Some(&root_token),
        Some(erase_action_body(999)),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    let v: Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(v["error"], "invalid_erase");
}

#[tokio::test]
async fn share_meta_hides_members_and_pending_invites() {
    let (app, _, root_token) = test_app();
    let game_id = create_game(&app, &root_token, "Private Roster").await;
    let _ = create_player(&app, &root_token, "secret_invitee").await;
    invite(&app, &root_token, game_id, "secret_invitee", "painter").await;
    let (_, meta) = request_json(
        &app,
        Method::GET,
        &format!("/api/games/{game_id}/meta"),
        Some(&root_token),
        None,
    )
    .await;
    let share_token = meta["share_token"].as_str().unwrap().to_string();
    let (status, share_meta) = request_json(
        &app,
        Method::GET,
        &format!("/api/shares/{share_token}/meta"),
        None,
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(share_meta["members"].as_array().unwrap().len(), 0);
    let serialized = serde_json::to_string(&share_meta).unwrap();
    assert!(!serialized.contains("secret_invitee"));
    assert!(!serialized.contains("\"is_host\":true"));
}

#[tokio::test]
async fn batch_actions_are_single_undo_group() {
    let (app, _, root_token) = test_app();
    let game_id = create_game(&app, &root_token, "Batch").await;
    request_json(
        &app,
        Method::POST,
        &format!("/api/games/{game_id}/frames/start"),
        Some(&root_token),
        None,
    )
    .await;
    let actions_path = format!("/api/games/{game_id}/actions");
    for i in 0..10 {
        let (status, _) = request(
            &app,
            Method::POST,
            &actions_path,
            Some(&root_token),
            Some(stroke_action_body(i as f32)),
        )
        .await;
        assert_eq!(status, StatusCode::CREATED);
    }
    let mut items = Vec::new();
    for i in 0..10 {
        items.push((0u8, stroke_payload(100.0 + i as f32)));
    }
    for seq in 0..10u32 {
        items.push((1u8, seq.to_le_bytes().to_vec()));
    }
    let body = batch_body(&items);
    let (status, response) = request(
        &app,
        Method::POST,
        &format!("/api/games/{game_id}/actions/batch"),
        Some(&root_token),
        Some(body),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let response: Value = serde_json::from_slice(&response).unwrap();
    assert_eq!(response["first_seq"], 10);
    assert_eq!(response["last_seq"], 29);
    assert_eq!(response["seqs"].as_array().unwrap().len(), 20);

    let (status, bytes) = request(
        &app,
        Method::GET,
        &format!("{actions_path}?after_seq=0&client_rev=0"),
        Some(&root_token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let (_, _, records) = parse_actions_stream(&bytes);
    assert_eq!(records.len(), 30);

    let (status, undone) = request_json(
        &app,
        Method::POST,
        &format!("/api/games/{game_id}/undo"),
        Some(&root_token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{undone}");
    assert_eq!(undone["deleted_count"], 20);
    assert_eq!(undone["deleted_from_seq"], 10);
    assert_eq!(undone["frame_deleted"], false);
    assert_eq!(undone["end_seq"], 9);

    let current_rev = undone["revision"].as_i64().unwrap();
    let (status, bytes) = request(
        &app,
        Method::GET,
        &format!("{actions_path}?after_seq=0&client_rev={current_rev}"),
        Some(&root_token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let (_, _, records) = parse_actions_stream(&bytes);
    assert_eq!(records.len(), 10);
    assert_eq!(
        records.iter().map(|r| r.0).collect::<Vec<_>>(),
        (0..10).collect::<Vec<_>>()
    );
}

#[tokio::test]
async fn idempotency_key_prevents_duplicate_actions() {
    let (app, _, root_token) = test_app();
    let game_id = create_game(&app, &root_token, "Idempotent").await;
    request_json(
        &app,
        Method::POST,
        &format!("/api/games/{game_id}/frames/start"),
        Some(&root_token),
        None,
    )
    .await;
    let path = format!("/api/games/{game_id}/actions");
    let body = stroke_action_body(4.0);
    let headers = [("Idempotency-Key", "retry-1")];
    let (status1, _, bytes1) = request_with_headers(
        &app,
        Method::POST,
        &path,
        Some(&root_token),
        Some(body.clone()),
        &headers,
    )
    .await;
    let (status2, _, bytes2) = request_with_headers(
        &app,
        Method::POST,
        &path,
        Some(&root_token),
        Some(body),
        &headers,
    )
    .await;
    assert_eq!(status1, StatusCode::CREATED);
    assert_eq!(status2, StatusCode::CREATED);
    assert_eq!(bytes1, bytes2);
    let (_, bytes) = request(
        &app,
        Method::GET,
        &format!("{path}?after_seq=0&client_rev=0"),
        Some(&root_token),
        None,
    )
    .await;
    let (_, _, records) = parse_actions_stream(&bytes);
    assert_eq!(records.len(), 1);
}

#[tokio::test]
async fn payload_limits_and_etag_work() {
    let (app, _, root_token) = test_app();
    let large_json = json!({"username": "x".repeat(20_000)});
    let (status, _) = request_json(
        &app,
        Method::POST,
        "/api/players",
        Some(&root_token),
        Some(large_json),
    )
    .await;
    assert_eq!(status, StatusCode::PAYLOAD_TOO_LARGE);

    let game_id = create_game(&app, &root_token, "Limits").await;
    let path = format!("/api/games/{game_id}/actions");
    let (status, _) = request(
        &app,
        Method::POST,
        &path,
        Some(&root_token),
        Some(vec![0u8; 600 * 1024]),
    )
    .await;
    assert_eq!(status, StatusCode::PAYLOAD_TOO_LARGE);

    request_json(
        &app,
        Method::POST,
        &format!("/api/games/{game_id}/frames/start"),
        Some(&root_token),
        None,
    )
    .await;
    request(
        &app,
        Method::POST,
        &path,
        Some(&root_token),
        Some(stroke_action_body(1.0)),
    )
    .await;
    let (status, headers, _) = request_with_headers(
        &app,
        Method::GET,
        &format!("{path}?after_seq=0&client_rev=0"),
        Some(&root_token),
        None,
        &[],
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let etag = headers
        .get(header::ETAG)
        .unwrap()
        .to_str()
        .unwrap()
        .to_string();
    let (status, _, body) = request_with_headers(
        &app,
        Method::GET,
        &format!("{path}?after_seq=0&client_rev=0"),
        Some(&root_token),
        None,
        &[("If-None-Match", &etag)],
    )
    .await;
    assert_eq!(status, StatusCode::NOT_MODIFIED);
    assert!(body.is_empty());
}

#[tokio::test]
async fn ws_ticket_routes_and_admin_status() {
    let (app, _, root_token) = test_app();
    let game_id = create_game(&app, &root_token, "Tickets").await;
    let (status, ticket) = request_json(
        &app,
        Method::POST,
        "/api/ws-ticket",
        Some(&root_token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(ticket["ticket"].as_str().unwrap().len(), 22);

    let (status, _) = request_json(&app, Method::POST, "/api/ws-ticket", None, None).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);

    let (_, meta) = request_json(
        &app,
        Method::GET,
        &format!("/api/games/{game_id}/meta"),
        Some(&root_token),
        None,
    )
    .await;
    let share = meta["share_token"].as_str().unwrap();
    let (status, share_ticket) = request_json(
        &app,
        Method::POST,
        &format!("/api/shares/{share}/ws-ticket"),
        None,
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(share_ticket["ticket"].as_str().unwrap().len(), 22);
    let (status, _) = request_json(
        &app,
        Method::POST,
        "/api/shares/not-a-share/ws-ticket",
        None,
        None,
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);

    let (status, status_body) = request_json(
        &app,
        Method::GET,
        "/api/admin/status",
        Some(&root_token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(status_body["schema_version"], 1);
    assert_eq!(status_body["active_ws"], 0);
    assert!(status_body.get("database").is_some());
}

#[tokio::test]
async fn token_hashes_and_share_tokens_are_raw_blobs_and_bad_share_tokens_404() {
    let path = test_db_path("blob");
    let conn = db::open(&path).unwrap();
    let (root_id, root_token, _) = init_root(&conn, "root").unwrap();
    let (hash_type, hash_len, hash_value): (String, i64, Vec<u8>) = conn
        .query_row(
            "SELECT typeof(token_hash), length(token_hash), token_hash FROM players WHERE id = ?1",
            [root_id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .unwrap();
    assert_eq!(hash_type, "blob");
    assert_eq!(hash_len, 32);
    assert_eq!(hash_value, hash_token(&root_token).to_vec());

    let state = AppState::new(conn);
    let app = build_app(state);
    let game_id = create_game(&app, &root_token, "Blob Game").await;
    let (_, meta) = request_json(
        &app,
        Method::GET,
        &format!("/api/games/{game_id}/meta"),
        Some(&root_token),
        None,
    )
    .await;
    let share_token = meta["share_token"].as_str().unwrap().to_string();
    assert_eq!(share_token.len(), 22);
    let decoded_share = decode_share_token(&share_token).expect("valid share token");
    assert_eq!(decoded_share.len(), 16);

    let inspect = rusqlite::Connection::open(&path).unwrap();
    let (share_type, share_len, share_bytes): (String, i64, Vec<u8>) = inspect
        .query_row(
            "SELECT typeof(share_token), length(share_token), share_token FROM games WHERE id = ?1",
            [game_id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .unwrap();
    assert_eq!(share_type, "blob");
    assert_eq!(share_len, 16);
    assert_eq!(share_bytes, decoded_share.to_vec());

    for bad in [
        "short",
        "not-a-valid-share-token!!!",
        "aaaaaaaaaaaaaaaaaaaaaa",
    ] {
        let (status, body) = request_json(
            &app,
            Method::GET,
            &format!("/api/shares/{bad}/meta"),
            None,
            None,
        )
        .await;
        assert_eq!(status, StatusCode::NOT_FOUND, "{bad}: {body}");
        assert_eq!(body["error"], "share_not_found");
        let (status, _) = request(
            &app,
            Method::GET,
            &format!("/api/shares/{bad}/actions?after_seq=-1&client_rev=0"),
            None,
            None,
        )
        .await;
        assert_eq!(status, StatusCode::NOT_FOUND);
        let (status, body) = request_json(
            &app,
            Method::POST,
            &format!("/api/shares/{bad}/ws-ticket"),
            None,
            None,
        )
        .await;
        assert_eq!(status, StatusCode::NOT_FOUND);
        assert_eq!(body["error"], "share_not_found");
    }
    let _ = std::fs::remove_file(&path);
}

#[test]
fn cors_origin_matching_is_strict_and_dev_allows_private_lan() {
    let default_origins = parse_cors_origins(DEFAULT_CORS_ORIGINS);
    for ok in [
        "http://localhost",
        "http://localhost:3000",
        "http://127.0.0.1:3000",
        "http://[::1]:3000",
    ] {
        assert!(origin_matches(ok, &default_origins), "{ok}");
    }
    for bad in [
        "http://localhost:evil.com",
        "http://localhost:99999",
        "http://localhost:3000.evil.com",
        "http://evil-localhost:3000",
        "http://192.168.1.5:3000",
        "https://localhost:3000",
    ] {
        assert!(!origin_matches(bad, &default_origins), "{bad}");
    }

    let dev_origins = parse_cors_origins(DEV_CORS_ORIGINS);
    for ok in [
        "http://localhost:3000",
        "http://10.0.0.5:3000",
        "http://10.255.255.254",
        "http://172.16.0.1:3000",
        "http://172.31.255.254:3000",
        "http://192.168.0.2:3000",
        "http://192.168.255.254",
    ] {
        assert!(origin_matches(ok, &dev_origins), "{ok}");
    }
    for bad in [
        "http://172.15.0.1:3000",
        "http://172.32.0.1:3000",
        "http://192.169.0.1:3000",
        "http://8.8.8.8:3000",
        "https://192.168.1.5:3000",
        "http://localhost:evil.com",
    ] {
        assert!(!origin_matches(bad, &dev_origins), "{bad}");
    }
}

#[test]
fn production_origin_validation_rejects_unsafe_origins() {
    assert!(validate_production_origin("https://app.example.com").is_ok());
    assert!(validate_production_origin("https://app.example.com:8443").is_ok());
    assert!(validate_production_origins(&["https://app.example.com".to_string()]).is_ok());
    assert!(validate_production_origins(&[]).is_err());
    for bad in [
        "*",
        "https://*.example.com",
        "http://app.example.com",
        "app.example.com",
        "https://localhost",
        "https://localhost:8443",
        "https://127.0.0.1",
        "https://127.0.0.2:8443",
        "https://[::1]",
        "https://10.0.0.1",
        "https://172.16.0.1",
        "https://172.31.255.254",
        "https://192.168.1.1",
        "https://app.example.com/path",
    ] {
        assert!(validate_production_origin(bad).is_err(), "{bad}");
    }
}

#[tokio::test]
async fn root_view_as_player_is_read_only_and_scoped() {
    let (app, root_id, root_token) = test_app();
    let (bob_id, bob_token) = create_player(&app, &root_token, "bob").await;
    let bob_game = create_game(&app, &bob_token, "Bob Game").await;
    let root_game = create_game(&app, &root_token, "Root Game").await;
    let bob_id_s = bob_id.to_string();
    let root_id_s = root_id.to_string();
    let xact = [("X-Act-As-Player", bob_id_s.as_str())];

    let (status, _, bytes) =
        request_with_headers(&app, Method::GET, "/api/me", Some(&root_token), None, &xact).await;
    assert_eq!(status, StatusCode::OK);
    let me: Value = serde_json::from_slice(&bytes).unwrap();
    assert_eq!(me["username"], "bob");
    assert_eq!(me["is_root"], false);
    let game_ids: Vec<i64> = me["games"]
        .as_array()
        .unwrap()
        .iter()
        .map(|g| g["id"].as_i64().unwrap())
        .collect();
    assert!(game_ids.contains(&bob_game));
    assert!(!game_ids.contains(&root_game));

    let (status, _, bytes) = request_with_headers(
        &app,
        Method::GET,
        &format!("/api/games/{bob_game}/meta"),
        Some(&root_token),
        None,
        &xact,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let meta: Value = serde_json::from_slice(&bytes).unwrap();
    assert_eq!(meta["role"], "painter");
    assert_eq!(meta["is_host"], true);

    let (status, _, _) = request_with_headers(
        &app,
        Method::GET,
        &format!("/api/games/{root_game}/meta"),
        Some(&root_token),
        None,
        &xact,
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);

    // Root-only endpoints reflect the viewed player's permissions.
    let (status, _, _) = request_with_headers(
        &app,
        Method::GET,
        "/api/players",
        Some(&root_token),
        None,
        &xact,
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);

    // A real non-root caller cannot use the header.
    let (status, _, _) = request_with_headers(
        &app,
        Method::GET,
        "/api/me",
        Some(&bob_token),
        None,
        &[("X-Act-As-Player", root_id_s.as_str())],
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);

    // All mutations are rejected while viewing as a player.
    for (method, path, body) in [
        (Method::POST, "/api/games".to_string(), Some(b"{}".to_vec())),
        (
            Method::PATCH,
            format!("/api/games/{bob_game}"),
            Some(b"{}".to_vec()),
        ),
        (Method::DELETE, format!("/api/games/{root_game}"), None),
        (
            Method::PATCH,
            format!("/api/players/{bob_id}"),
            Some(b"{}".to_vec()),
        ),
        (
            Method::POST,
            format!("/api/players/{bob_id}/new-token"),
            None,
        ),
    ] {
        let (status, _, bytes) =
            request_with_headers(&app, method, &path, Some(&root_token), body, &xact).await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{path}");
        let body: Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(body["error"], "forbidden");
        assert_eq!(body["message"], "View-as mode is read-only");
    }

    let (status, _, bytes) = request_with_headers(
        &app,
        Method::GET,
        "/api/me",
        Some(&root_token),
        None,
        &[("X-Act-As-Player", "not-a-number")],
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    let body: Value = serde_json::from_slice(&bytes).unwrap();
    assert_eq!(body["error"], "invalid_act_as_player");

    let (status, _, bytes) = request_with_headers(
        &app,
        Method::GET,
        "/api/me",
        Some(&root_token),
        None,
        &[("X-Act-As-Player", "999999")],
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let body: Value = serde_json::from_slice(&bytes).unwrap();
    assert_eq!(body["error"], "player_not_found");

    // CORS preflight must allow the view-as header before auth checks.
    let req = Request::builder()
        .method(Method::OPTIONS)
        .uri("/api/me")
        .header("origin", "http://localhost:3000")
        .header("access-control-request-method", "GET")
        .header(
            "access-control-request-headers",
            "authorization, x-act-as-player",
        )
        .body(Body::empty())
        .unwrap();
    let resp = app.clone().oneshot(req).await.unwrap();
    assert!(resp.status().is_success());
    assert_eq!(
        resp.headers()
            .get("access-control-allow-origin")
            .unwrap()
            .to_str()
            .unwrap(),
        "http://localhost:3000"
    );
    let allowed_headers = resp
        .headers()
        .get("access-control-allow-headers")
        .unwrap()
        .to_str()
        .unwrap()
        .to_ascii_lowercase();
    assert!(
        allowed_headers.contains("x-act-as-player"),
        "{allowed_headers}"
    );
}

async fn status_with_connect_info(
    app: &Router,
    path: &str,
    addr: SocketAddr,
    forwarded_for: &str,
) -> StatusCode {
    let mut req = Request::builder()
        .method(Method::POST)
        .uri(path)
        .header("x-forwarded-for", forwarded_for)
        .body(Body::empty())
        .unwrap();
    req.extensions_mut().insert(ConnectInfo(addr));
    app.clone().oneshot(req).await.unwrap().status()
}

#[tokio::test]
async fn rate_limit_uses_last_forwarded_for_from_loopback_only() {
    let (app, _, _) = test_app();
    let path = "/api/ws-ticket";
    let loopback: SocketAddr = "127.0.0.1:50000".parse().unwrap();
    for _ in 0..240 {
        assert_eq!(
            status_with_connect_info(&app, path, loopback, "1.2.3.4, 5.6.7.8").await,
            StatusCode::UNAUTHORIZED
        );
    }
    assert_eq!(
        status_with_connect_info(&app, path, loopback, "1.2.3.4, 5.6.7.8").await,
        StatusCode::TOO_MANY_REQUESTS
    );
    // Same first entry but a different final proxy entry is a separate bucket.
    assert_eq!(
        status_with_connect_info(&app, path, loopback, "1.2.3.4, 9.9.9.9").await,
        StatusCode::UNAUTHORIZED
    );

    // A non-loopback peer ignores X-Forwarded-For entirely and buckets by peer IP.
    let direct: SocketAddr = "203.0.113.7:50000".parse().unwrap();
    for i in 0..240 {
        let xff = format!("10.0.0.1, 198.51.100.{i}");
        assert_eq!(
            status_with_connect_info(&app, path, direct, &xff).await,
            StatusCode::UNAUTHORIZED
        );
    }
    assert_eq!(
        status_with_connect_info(&app, path, direct, "203.0.113.99").await,
        StatusCode::TOO_MANY_REQUESTS
    );
}

#[tokio::test]
async fn notify_game_delivers_to_player_channels_without_pooled_readers() {
    let path = test_db_path("notify");
    let conn = db::open(&path).unwrap();
    let (root_id, root_token, _) = init_root(&conn, "root").unwrap();
    let state = AppState::new(conn);
    let app = build_app(state.clone());
    let game_id = create_game(&app, &root_token, "Notify").await;
    let mut rx = state.subscribe_player(root_id);
    let guards: Vec<_> = (0..4).map(|_| state.read().unwrap()).collect();

    state.notify_game(game_id, 7);

    let message = rx
        .try_recv()
        .expect("player channel should receive game event");
    let event: Value = serde_json::from_str(&message).unwrap();
    assert_eq!(event["type"], "game");
    assert_eq!(event["game_id"], game_id);
    assert_eq!(event["revision"], 7);
    drop(guards);
    let _ = std::fs::remove_file(&path);
}

#[tokio::test]
async fn patch_game_root_only_erased_and_noop_revision() {
    let (app, _, root_token) = test_app();
    let (bob_id, bob_token) = create_player(&app, &root_token, "bob").await;
    let game_id = create_game(&app, &bob_token, "Bob Hosted").await;

    let (status, body) = request_json(
        &app,
        Method::PATCH,
        &format!("/api/games/{game_id}"),
        Some(&bob_token),
        Some(json!({"show_erased_strokes": true})),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN, "{body}");

    let (status, body) = request_json(
        &app,
        Method::PATCH,
        &format!("/api/games/{game_id}"),
        Some(&bob_token),
        Some(json!({"title": "Bob Hosted"})),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["revision"], 0);

    let (status, body) = request_json(
        &app,
        Method::PATCH,
        &format!("/api/games/{game_id}"),
        Some(&bob_token),
        Some(json!({"host_player_id": bob_id})),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["revision"], 0);

    let (status, body) = request_json(
        &app,
        Method::PATCH,
        &format!("/api/games/{game_id}"),
        Some(&root_token),
        Some(json!({"show_erased_strokes": true})),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["show_erased_strokes"], true);
    assert_eq!(body["revision"], 1);

    let (status, body) = request_json(
        &app,
        Method::PATCH,
        &format!("/api/games/{game_id}"),
        Some(&root_token),
        Some(json!({
            "title": "Bob Hosted",
            "show_erased_strokes": true,
            "host_player_id": bob_id
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["revision"], 1);

    let (status, _) = request_json(
        &app,
        Method::PATCH,
        &format!("/api/games/{game_id}"),
        Some(&bob_token),
        Some(json!({"show_erased_strokes": false})),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
}

#[tokio::test]
async fn root_can_transfer_host_of_any_game() {
    let (app, _, root_token) = test_app();
    let (_, bob_token) = create_player(&app, &root_token, "bob").await;
    let (carol_id, carol_token) = create_player(&app, &root_token, "carol").await;
    let game_id = create_game(&app, &bob_token, "Bob Hosted").await;

    // Root is neither host nor a member, and carol starts outside the game.
    let (status, body) = request_json(
        &app,
        Method::PATCH,
        &format!("/api/games/{game_id}"),
        Some(&root_token),
        Some(json!({"host_player_id": carol_id})),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["host_player_id"], carol_id);

    let (status, body) = request_json(
        &app,
        Method::PATCH,
        &format!("/api/games/{game_id}"),
        Some(&carol_token),
        Some(json!({"title": "Carol Hosted"})),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["title"], "Carol Hosted");

    let (status, _) = request_json(
        &app,
        Method::PATCH,
        &format!("/api/games/{game_id}"),
        Some(&bob_token),
        Some(json!({"title": "Bob Again"})),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
}

#[tokio::test]
async fn idempotency_keys_are_scoped_per_player() {
    let (app, _, root_token) = test_app();
    let game_id = create_game(&app, &root_token, "Scoped Keys").await;
    let (_, bob_token) = create_player(&app, &root_token, "bob").await;
    invite(&app, &root_token, game_id, "bob", "painter").await;
    accept_invitation(&app, game_id, &bob_token).await;
    request_json(
        &app,
        Method::POST,
        &format!("/api/games/{game_id}/frames/start"),
        Some(&root_token),
        None,
    )
    .await;
    let path = format!("/api/games/{game_id}/actions");
    let headers = [("Idempotency-Key", "same-key")];
    let (status, _, bytes) = request_with_headers(
        &app,
        Method::POST,
        &path,
        Some(&root_token),
        Some(stroke_action_body(1.0)),
        &headers,
    )
    .await;
    assert_eq!(
        status,
        StatusCode::CREATED,
        "{:?}",
        String::from_utf8_lossy(&bytes)
    );

    let (status, _, bytes) = request_with_headers(
        &app,
        Method::POST,
        &path,
        Some(&bob_token),
        Some(stroke_action_body(2.0)),
        &headers,
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT);
    let body: Value = serde_json::from_slice(&bytes).unwrap();
    assert_eq!(body["error"], "frame_locked");
}

fn cli_command() -> Command {
    let mut cmd = Command::new(env!("CARGO_BIN_EXE_outdraw-backend"));
    for key in [
        "OUTDRAW_ENV",
        "PORT",
        "BIND_ADDR",
        "DB_PATH",
        "BACKUP_DIR",
        "CORS_ORIGINS",
        "PUBLIC_FRONTEND_URL",
        "RUST_LOG",
    ] {
        cmd.env_remove(key);
    }
    cmd.env("RUST_LOG", "info");
    cmd
}

fn run_cli(args: &[&str], envs: &[(&str, &str)]) -> Output {
    let mut cmd = cli_command();
    cmd.args(args);
    for (key, value) in envs {
        cmd.env(key, value);
    }
    cmd.output().expect("run backend binary")
}

fn wait_for_log(path: &Path, needle: &str, timeout: Duration) -> String {
    let start = Instant::now();
    loop {
        let text = std::fs::read_to_string(path).unwrap_or_default();
        if text.contains(needle) {
            return text;
        }
        if start.elapsed() > timeout {
            return text;
        }
        std::thread::sleep(Duration::from_millis(25));
    }
}

#[test]
fn cli_fails_fast_for_bad_modes_ports_and_unsafe_production_config() {
    let conflict = run_cli(&["--dev", "--prod"], &[]);
    assert_eq!(conflict.status.code(), Some(2));
    let env_bad = run_cli(&[], &[("OUTDRAW_ENV", "staging")]);
    assert_eq!(env_bad.status.code(), Some(2));
    let port_bad = run_cli(&[], &[("PORT", "not-a-port")]);
    assert_eq!(port_bad.status.code(), Some(2));

    let db = test_db_path("prod-fail");
    let db_arg = db.as_str();
    let missing_cors = run_cli(&["--prod", "--db", db_arg], &[]);
    assert!(!missing_cors.status.success());
    let non_loopback = run_cli(
        &[
            "--prod",
            "--db",
            db_arg,
            "--bind",
            "0.0.0.0",
            "--cors-origins",
            "https://app.example.com",
        ],
        &[],
    );
    assert!(!non_loopback.status.success());
    for bad_origin in [
        "",
        "*",
        "https://*.example.com",
        "http://app.example.com",
        "https://localhost",
        "https://127.0.0.1",
        "https://192.168.1.5",
    ] {
        let out = run_cli(
            &["--prod", "--db", db_arg, "--cors-origins", bad_origin],
            &[],
        );
        assert!(
            !out.status.success(),
            "production accepted unsafe origin {bad_origin:?}"
        );
    }

    // Ops commands still work under production env even with otherwise unsafe config.
    let init_db = test_db_path("prod-init");
    let init = run_cli(
        &["--db", init_db.as_str(), "--init-root", "admin"],
        &[("OUTDRAW_ENV", "production"), ("BIND_ADDR", "0.0.0.0")],
    );
    assert!(
        init.status.success(),
        "init-root failed: {}",
        String::from_utf8_lossy(&init.stderr)
    );
    let _ = std::fs::remove_file(&init_db);
    let _ = std::fs::remove_file(&db);
}

#[test]
fn cli_logs_resolved_mode_addr_origins_and_db_in_production_and_dev() {
    for (label, args, envs, expected_mode, expected_origin) in [
        (
            "prod-log",
            vec![
                "--prod",
                "--port",
                "0",
                "--cors-origins",
                "https://app.example.com",
            ],
            Vec::<(&str, &str)>::new(),
            "production",
            "https://app.example.com",
        ),
        (
            "dev-log",
            vec!["--dev", "--port", "0"],
            Vec::<(&str, &str)>::new(),
            "dev",
            "http://192.168.0.0/16:*",
        ),
    ] {
        let db = test_db_path(label);
        let log = test_db_path(&format!("{label}-out"));
        let log_file = OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(true)
            .open(&log)
            .unwrap();
        let stderr_file = log_file.try_clone().unwrap();
        let mut cmd = cli_command();
        cmd.args(&args)
            .arg("--db")
            .arg(&db)
            .stdout(Stdio::from(log_file))
            .stderr(Stdio::from(stderr_file));
        for (key, value) in envs {
            cmd.env(key, value);
        }
        let mut child = cmd.spawn().expect("spawn backend");
        let text = wait_for_log(
            Path::new(&log),
            "Outdraw backend listening",
            Duration::from_secs(5),
        );
        let _ = child.kill();
        let _ = child.wait();
        assert!(
            text.contains("Outdraw backend listening"),
            "{label} did not start:\n{text}"
        );
        assert!(text.contains(&format!("mode={expected_mode}")), "{text}");
        assert!(
            text.contains("addr=127.0.0.1:0") || text.contains("addr=0.0.0.0:0"),
            "{text}"
        );
        if expected_mode == "production" {
            assert!(
                text.contains(&format!("cors_origins={expected_origin}")),
                "{text}"
            );
        } else {
            assert!(text.contains("cors_origins="), "{text}");
            assert!(text.contains(expected_origin), "{text}");
        }
        assert!(text.contains(&format!("db={db}")), "{text}");
        if expected_mode == "dev" {
            assert!(text.contains("WARN"), "{text}");
            assert!(
                text.contains("plain HTTP is exposed on the local network"),
                "{text}"
            );
        }
        let _ = std::fs::remove_file(&log);
        let _ = std::fs::remove_file(&db);
        let _ = std::fs::remove_file(format!("{db}-wal"));
        let _ = std::fs::remove_file(format!("{db}-shm"));
    }
}
