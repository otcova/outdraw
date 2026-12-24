use std::sync::atomic::{AtomicU64, Ordering};

use axum::body::Body;
use axum::http::{header, HeaderMap, Method, Request, StatusCode};
use axum::Router;
use http_body_util::BodyExt;
use outdraw_backend::db;
use outdraw_backend::{build_app, init_root, AppState};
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

fn stroke_payload(x: f32) -> Vec<u8> {
    let mut p = Vec::new();
    p.extend_from_slice(&[10, 20, 30, 255]); // color
    p.push(0); // pen type
    p.extend_from_slice(&25u16.to_le_bytes()); // base width
    p.extend_from_slice(&1u16.to_le_bytes()); // point count
    p.extend_from_slice(&x.to_le_bytes());
    p.extend_from_slice(&0.0f32.to_le_bytes());
    p.push(128);
    assert_eq!(p.len(), 18);
    p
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
fn init_root_creates_hashed_22_char_token_and_rotates_on_rerun() {
    let path = test_db_path("init-root");
    let conn = db::open(&path).unwrap();
    let (id, token, created) = init_root(&conn, "admin").unwrap();
    assert!(created);
    assert_eq!(token.len(), 22);
    let stored_hash: String = conn
        .query_row(
            "SELECT token_hash FROM players WHERE id = ?1",
            [id],
            |row| row.get(0),
        )
        .unwrap();
    assert_ne!(stored_hash, token);
    assert_eq!(stored_hash, outdraw_backend::auth::hash_token(&token));

    let (_, token2, created2) = init_root(&conn, "admin").unwrap();
    assert!(!created2);
    assert_ne!(token, token2);
    assert_eq!(token2.len(), 22);
    let stored_hash2: String = conn
        .query_row(
            "SELECT token_hash FROM players WHERE id = ?1",
            [id],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(stored_hash2, outdraw_backend::auth::hash_token(&token2));
    let _ = std::fs::remove_file(&path);
}

#[tokio::test]
async fn auth_and_token_rotation() {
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

    // Rotate Bob's token: old token invalidated, new token works.
    let (status, rotated) = request_json(
        &app,
        Method::POST,
        &format!("/api/players/{bob_id}/rotate-token"),
        Some(&root_token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let new_token = rotated["secret_token"].as_str().unwrap().to_string();
    assert_eq!(new_token.len(), 22);
    assert_ne!(new_token, bob_token);

    let (status, _) = request(&app, Method::GET, "/api/me", Some(&bob_token), None).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    let (status, _) = request(&app, Method::GET, "/api/me", Some(&new_token), None).await;
    assert_eq!(status, StatusCode::OK);

    // Players can generate their own new secret link.
    let (status, own_rotated) = request_json(
        &app,
        Method::POST,
        &format!("/api/players/{bob_id}/rotate-token"),
        Some(&new_token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let own_token = own_rotated["secret_token"].as_str().unwrap().to_string();
    assert_ne!(own_token, new_token);
    let (status, _) = request(&app, Method::GET, "/api/me", Some(&new_token), None).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    let (status, _) = request(&app, Method::GET, "/api/me", Some(&own_token), None).await;
    assert_eq!(status, StatusCode::OK);

    // Players cannot rotate another player's token.
    let (carol_id, _) = create_player(&app, &root_token, "carol").await;
    let (status, _) = request(
        &app,
        Method::POST,
        &format!("/api/players/{carol_id}/rotate-token"),
        Some(&own_token),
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
        Some(json!({"cam_x": 5.0, "cam_y": 6.0, "cam_zoom": 1.5})),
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
        None,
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
async fn spectator_share_link_is_read_only_and_rotates_with_saved_crop() {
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

    // Host can rotate the spectator link; the old one stops working.
    let (status, patched) = request_json(
        &app,
        Method::PATCH,
        &format!("/api/games/{game_id}"),
        Some(&root_token),
        Some(json!({"rotate_share_token": true})),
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
        Some(json!({"cam_x": 0.0, "cam_y": 0.0, "cam_zoom": 1.0})),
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
        Some(json!({"cam_x": 0.0, "cam_y": 0.0, "cam_zoom": 1.0})),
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
    let replacement_x = f32::from_le_bytes(records[0].2[9..13].try_into().unwrap());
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
        Some(json!({"cam_x": 0.0, "cam_y": 0.0, "cam_zoom": 1.0})),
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
        Some(json!({"cam_x": 0.0, "cam_y": 0.0, "cam_zoom": 1.0})),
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
        None,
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
        None,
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
