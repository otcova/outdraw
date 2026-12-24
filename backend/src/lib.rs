pub mod auth;
pub mod backup;
pub mod binary;
pub mod db;
pub mod error;
pub mod models;
pub mod routes;

use std::collections::HashMap;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};
use std::ops::Deref;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, RwLock};
use std::time::{Duration, Instant};

use axum::http::header::{ACCEPT, AUTHORIZATION, CONTENT_TYPE};
use axum::http::{HeaderValue, Method, StatusCode};
use axum::Router;
use rusqlite::Connection;
use serde_json::{json, Value};
use tokio::sync::broadcast;
use tokio::sync::watch;
use tower_http::compression::CompressionLayer;
use tower_http::cors::{AllowOrigin, CorsLayer};
use tower_http::trace::{DefaultOnResponse, TraceLayer};
use tracing::Level;

use crate::auth::{hash_token, ACT_AS_PLAYER_HEADER};
use crate::backup::{BackupStatus, SharedBackupStatus};
use crate::error::ApiError;

pub const MAX_WS_CONNECTIONS: usize = 512;
const LOOPBACK_CORS_ORIGINS: &str = concat!(
    "http://localhost,http://localhost:*,",
    "http://127.0.0.1,http://127.0.0.1:*,",
    "http://[::1],http://[::1]:*"
);
pub const DEFAULT_CORS_ORIGINS: &str = LOOPBACK_CORS_ORIGINS;
pub const DEV_CORS_ORIGINS: &str = concat!(
    "http://localhost,http://localhost:*,",
    "http://127.0.0.1,http://127.0.0.1:*,",
    "http://[::1],http://[::1]:*,",
    "http://10.0.0.0/8,http://10.0.0.0/8:*,",
    "http://172.16.0.0/12,http://172.16.0.0/12:*,",
    "http://192.168.0.0/16,http://192.168.0.0/16:*"
);

/// Read-only connections are pooled independently from the single writer.
pub struct Db {
    pub path: Option<String>,
    writer: Mutex<Connection>,
    readers: Mutex<Vec<Connection>>,
}

impl Db {
    fn from_connection(conn: Connection) -> Arc<Self> {
        let path = connection_path(&conn);
        let mut readers = Vec::new();
        if let Some(ref path) = path {
            for _ in 0..4 {
                match db::open_read_only(path) {
                    Ok(reader) => readers.push(reader),
                    Err(error) => {
                        tracing::warn!(%error, "failed to open pooled read connection");
                        readers.clear();
                        break;
                    }
                }
            }
        }
        Arc::new(Self {
            path,
            writer: Mutex::new(conn),
            readers: Mutex::new(readers),
        })
    }

    pub fn write(&self) -> Result<MutexGuard<'_, Connection>, ApiError> {
        self.writer
            .lock()
            .map_err(|_| ApiError::internal("Internal server error"))
    }

    pub fn read(&self) -> Result<ReadGuard<'_>, ApiError> {
        let pooled = self
            .readers
            .lock()
            .ok()
            .and_then(|mut readers| readers.pop());
        if let Some(conn) = pooled {
            return Ok(ReadGuard::Pooled {
                db: self,
                conn: Some(conn),
            });
        }
        Ok(ReadGuard::Direct(self.write()?))
    }
}

pub enum ReadGuard<'a> {
    Pooled {
        db: &'a Db,
        conn: Option<Connection>,
    },
    Direct(MutexGuard<'a, Connection>),
}

impl Deref for ReadGuard<'_> {
    type Target = Connection;

    fn deref(&self) -> &Self::Target {
        match self {
            ReadGuard::Pooled { conn, .. } => conn.as_ref().expect("pooled connection present"),
            ReadGuard::Direct(conn) => conn,
        }
    }
}

impl Drop for ReadGuard<'_> {
    fn drop(&mut self) {
        if let ReadGuard::Pooled { db, conn } = self {
            if let Some(conn) = conn.take() {
                if let Ok(mut readers) = db.readers.lock() {
                    readers.push(conn);
                }
            }
        }
    }
}

fn connection_path(conn: &Connection) -> Option<String> {
    let path: Option<String> = conn
        .query_row(
            "SELECT file FROM pragma_database_list WHERE name = 'main'",
            [],
            |row| row.get(0),
        )
        .ok();
    path.filter(|p| !p.is_empty() && p != ":memory:")
}

#[derive(Debug, Clone, Copy)]
pub enum WsPrincipal {
    Player { player_id: i64, is_root: bool },
    Share { game_id: i64 },
}

struct WsTicket {
    principal: WsPrincipal,
    expires_at: Instant,
}

struct SocketEntry {
    principal: WsPrincipal,
    cancel: watch::Sender<bool>,
}

struct IdempotencyEntry {
    expires_at: Instant,
    status: StatusCode,
    body: Value,
}

struct RateWindow {
    started: Instant,
    count: u32,
}

pub struct WsSlot {
    active: Arc<AtomicUsize>,
}

impl Drop for WsSlot {
    fn drop(&mut self) {
        self.active.fetch_sub(1, Ordering::SeqCst);
    }
}

#[derive(Clone)]
pub struct AppState {
    pub db: Arc<Db>,
    game_channels: Arc<RwLock<HashMap<i64, broadcast::Sender<String>>>>,
    player_channels: Arc<RwLock<HashMap<i64, broadcast::Sender<String>>>>,
    tickets: Arc<Mutex<HashMap<String, WsTicket>>>,
    sockets: Arc<Mutex<HashMap<u64, SocketEntry>>>,
    next_socket_id: Arc<AtomicU64>,
    active_ws: Arc<AtomicUsize>,
    idempotency: Arc<Mutex<HashMap<String, IdempotencyEntry>>>,
    rate_limits: Arc<Mutex<HashMap<String, RateWindow>>>,
    pub backup_status: SharedBackupStatus,
    backup_dir: Arc<RwLock<Option<PathBuf>>>,
    cors_origins: Arc<Vec<String>>,
}

impl AppState {
    pub fn new(conn: Connection) -> Self {
        let db = Db::from_connection(conn);
        Self {
            db,
            game_channels: Arc::new(RwLock::new(HashMap::new())),
            player_channels: Arc::new(RwLock::new(HashMap::new())),
            tickets: Arc::new(Mutex::new(HashMap::new())),
            sockets: Arc::new(Mutex::new(HashMap::new())),
            next_socket_id: Arc::new(AtomicU64::new(1)),
            active_ws: Arc::new(AtomicUsize::new(0)),
            idempotency: Arc::new(Mutex::new(HashMap::new())),
            rate_limits: Arc::new(Mutex::new(HashMap::new())),
            backup_status: Arc::new(Mutex::new(BackupStatus::default())),
            backup_dir: Arc::new(RwLock::new(None)),
            cors_origins: Arc::new(parse_cors_origins(DEFAULT_CORS_ORIGINS)),
        }
    }

    pub fn with_cors_origins(mut self, origins: Vec<String>) -> Self {
        self.cors_origins = Arc::new(origins);
        self
    }

    pub fn set_backup_dir(&self, dir: Option<PathBuf>) {
        if let Ok(mut guard) = self.backup_dir.write() {
            *guard = dir;
        }
    }

    pub fn backup_dir(&self) -> Option<PathBuf> {
        self.backup_dir.read().ok().and_then(|g| g.clone())
    }

    pub fn lock(&self) -> Result<MutexGuard<'_, Connection>, ApiError> {
        self.db.write()
    }

    pub fn read(&self) -> Result<ReadGuard<'_>, ApiError> {
        self.db.read()
    }

    // ---------------------------------------------------------- realtime hub

    fn subscribe_channel(
        map: &RwLock<HashMap<i64, broadcast::Sender<String>>>,
        key: i64,
    ) -> broadcast::Receiver<String> {
        if let Ok(mut channels) = map.write() {
            channels.retain(|_, tx| tx.receiver_count() > 0);
            if let Some(tx) = channels.get(&key) {
                return tx.subscribe();
            }
            let (tx, _) = broadcast::channel(128);
            let rx = tx.subscribe();
            channels.insert(key, tx);
            return rx;
        }
        broadcast::channel(1).1
    }

    fn send_scoped(map: &RwLock<HashMap<i64, broadcast::Sender<String>>>, key: i64, message: &str) {
        if let Ok(mut channels) = map.write() {
            if let Some(tx) = channels.get(&key) {
                let _ = tx.send(message.to_string());
            }
            channels.retain(|_, tx| tx.receiver_count() > 0);
        }
    }

    pub fn subscribe_game(&self, game_id: i64) -> broadcast::Receiver<String> {
        Self::subscribe_channel(&self.game_channels, game_id)
    }

    pub fn subscribe_player(&self, player_id: i64) -> broadcast::Receiver<String> {
        Self::subscribe_channel(&self.player_channels, player_id)
    }

    pub fn subscribe_principal(&self, principal: WsPrincipal) -> broadcast::Receiver<String> {
        match principal {
            WsPrincipal::Player { player_id, .. } => self.subscribe_player(player_id),
            WsPrincipal::Share { game_id } => self.subscribe_game(game_id),
        }
    }

    pub fn notify_game(&self, game_id: i64, revision: i64) {
        let message = json!({"type": "game", "game_id": game_id, "revision": revision}).to_string();
        Self::send_scoped(&self.game_channels, game_id, &message);
        let mut recipients = Vec::new();
        if let Ok(conn) = self.read() {
            if let Ok(mut stmt) = conn.prepare(
                "SELECT player_id FROM game_memberships WHERE game_id = ?1 AND status = 'accepted'
                 UNION SELECT id FROM players WHERE is_root = 1",
            ) {
                if let Ok(rows) = stmt.query_map([game_id], |row| row.get::<_, i64>(0)) {
                    for row in rows.flatten() {
                        recipients.push(row);
                    }
                }
            }
        }
        for player_id in recipients {
            Self::send_scoped(&self.player_channels, player_id, &message);
        }
    }

    pub fn notify_player(&self, player_id: i64, kind: &str) {
        let message = json!({"type": kind}).to_string();
        Self::send_scoped(&self.player_channels, player_id, &message);
    }

    pub fn notify_global(&self, kind: &str) {
        let message = json!({"type": kind}).to_string();
        if let Ok(mut channels) = self.player_channels.write() {
            for tx in channels.values() {
                let _ = tx.send(message.clone());
            }
            channels.retain(|_, tx| tx.receiver_count() > 0);
        }
    }

    // --------------------------------------------------------------- tickets

    pub fn issue_ws_ticket(&self, principal: WsPrincipal) -> String {
        let ticket = auth::generate_token();
        let now = Instant::now();
        if let Ok(mut tickets) = self.tickets.lock() {
            tickets.retain(|_, entry| entry.expires_at > now);
            tickets.insert(
                ticket.clone(),
                WsTicket {
                    principal,
                    expires_at: now + Duration::from_secs(30),
                },
            );
        }
        ticket
    }

    pub fn consume_ws_ticket(&self, ticket: &str) -> Option<WsPrincipal> {
        let now = Instant::now();
        let mut guard = self.tickets.lock().ok()?;
        guard.retain(|_, entry| entry.expires_at > now);
        let entry = guard.remove(ticket)?;
        if entry.expires_at > now {
            Some(entry.principal)
        } else {
            None
        }
    }

    // ---------------------------------------------------------- ws registry

    pub fn try_acquire_ws_slot(&self) -> Option<WsSlot> {
        let previous = self
            .active_ws
            .try_update(Ordering::SeqCst, Ordering::SeqCst, |count| {
                (count < MAX_WS_CONNECTIONS).then_some(count + 1)
            });
        previous.ok().map(|_| WsSlot {
            active: self.active_ws.clone(),
        })
    }

    pub fn active_ws_count(&self) -> usize {
        self.active_ws.load(Ordering::SeqCst)
    }

    pub fn register_socket(&self, principal: WsPrincipal) -> (u64, watch::Receiver<bool>) {
        let id = self.next_socket_id.fetch_add(1, Ordering::SeqCst);
        let (cancel, rx) = watch::channel(false);
        if let Ok(mut sockets) = self.sockets.lock() {
            sockets.insert(id, SocketEntry { principal, cancel });
        }
        (id, rx)
    }

    pub fn unregister_socket(&self, id: u64) {
        if let Ok(mut sockets) = self.sockets.lock() {
            sockets.remove(&id);
        }
    }

    pub fn cancel_sockets_for_player(&self, player_id: i64) {
        if let Ok(mut sockets) = self.sockets.lock() {
            sockets.retain(|_, entry| {
                let matches = matches!(
                    entry.principal,
                    WsPrincipal::Player { player_id: pid, .. } if pid == player_id
                );
                if matches {
                    let _ = entry.cancel.send(true);
                }
                !matches
            });
        }
    }

    pub fn cancel_sockets_for_share(&self, game_id: i64) {
        if let Ok(mut sockets) = self.sockets.lock() {
            sockets.retain(|_, entry| {
                let matches = matches!(
                    entry.principal,
                    WsPrincipal::Share { game_id: gid } if gid == game_id
                );
                if matches {
                    let _ = entry.cancel.send(true);
                }
                !matches
            });
        }
    }

    // ---------------------------------------------------------- idempotency

    pub fn idempotent_response(&self, key: &str) -> Option<(StatusCode, Value)> {
        let now = Instant::now();
        let mut guard = self.idempotency.lock().ok()?;
        guard.retain(|_, entry| entry.expires_at > now);
        guard
            .get(key)
            .map(|entry| (entry.status, entry.body.clone()))
    }

    pub fn store_idempotent_response(&self, key: String, status: StatusCode, body: Value) {
        let now = Instant::now();
        if let Ok(mut guard) = self.idempotency.lock() {
            guard.retain(|_, entry| entry.expires_at > now);
            while guard.len() >= 2000 {
                if let Some(first) = guard.keys().next().cloned() {
                    guard.remove(&first);
                } else {
                    break;
                }
            }
            guard.insert(
                key,
                IdempotencyEntry {
                    expires_at: now + Duration::from_secs(5 * 60),
                    status,
                    body,
                },
            );
        }
    }

    // ---------------------------------------------------------- rate limit

    pub fn check_rate_limit(&self, key: &str, limit: u32, window: Duration) -> bool {
        let now = Instant::now();
        let Ok(mut guard) = self.rate_limits.lock() else {
            return true;
        };
        if guard.len() > 10_000 {
            guard.retain(|_, entry| now.duration_since(entry.started) < Duration::from_secs(120));
        }
        let entry = guard.entry(key.to_string()).or_insert(RateWindow {
            started: now,
            count: 0,
        });
        if now.duration_since(entry.started) >= window {
            entry.started = now;
            entry.count = 0;
        }
        if entry.count >= limit {
            return false;
        }
        entry.count += 1;
        true
    }

    pub fn cors_origins(&self) -> Arc<Vec<String>> {
        self.cors_origins.clone()
    }
}

pub fn parse_cors_origins(raw: &str) -> Vec<String> {
    raw.split(',')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string)
        .collect()
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum ParsedHost {
    Domain(String),
    Ip(IpAddr),
}

#[derive(Debug, Clone)]
struct ParsedOrigin {
    scheme: String,
    host: ParsedHost,
    port: Option<u16>,
}

fn parse_host(raw: &str) -> Option<ParsedHost> {
    if raw.is_empty() {
        return None;
    }
    if let Some(inner) = raw.strip_prefix('[') {
        let inner = inner.strip_suffix(']')?;
        let ip: Ipv6Addr = inner.parse().ok()?;
        return Some(ParsedHost::Ip(IpAddr::V6(ip)));
    }
    if raw.contains(':') || raw.contains('[') || raw.contains(']') {
        return None;
    }
    if let Ok(ip) = raw.parse::<Ipv4Addr>() {
        return Some(ParsedHost::Ip(IpAddr::V4(ip)));
    }
    if raw
        .bytes()
        .any(|b| b.is_ascii_control() || b.is_ascii_whitespace())
    {
        return None;
    }
    Some(ParsedHost::Domain(raw.to_ascii_lowercase()))
}

fn parse_origin(raw: &str) -> Option<ParsedOrigin> {
    let (scheme, rest) = raw.split_once("://")?;
    if scheme.is_empty()
        || !scheme
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'+' || b == b'-' || b == b'.')
    {
        return None;
    }
    if rest.is_empty()
        || rest.contains('/')
        || rest.contains('?')
        || rest.contains('#')
        || rest.contains('@')
    {
        return None;
    }
    let (host_raw, port_raw) = if rest.starts_with('[') {
        let close = rest.find(']')?;
        let host = &rest[..=close];
        let after = &rest[close + 1..];
        if after.is_empty() {
            (host, None)
        } else {
            (host, Some(after.strip_prefix(':')?))
        }
    } else {
        match rest.rsplit_once(':') {
            Some((host, port)) if !host.contains(':') => (host, Some(port)),
            Some(_) => return None,
            None => (rest, None),
        }
    };
    let port = match port_raw {
        Some(port) => {
            if port.is_empty() || !port.bytes().all(|b| b.is_ascii_digit()) {
                return None;
            }
            Some(port.parse::<u16>().ok()?)
        }
        None => None,
    };
    Some(ParsedOrigin {
        scheme: scheme.to_ascii_lowercase(),
        host: parse_host(host_raw)?,
        port,
    })
}

enum PatternBase {
    Host {
        scheme: String,
        host: ParsedHost,
    },
    Cidr {
        scheme: String,
        base: Ipv4Addr,
        prefix: u8,
    },
}

fn parse_pattern_base(raw: &str) -> Option<PatternBase> {
    let (scheme, rest) = raw.split_once("://")?;
    if scheme.is_empty()
        || rest.is_empty()
        || rest.contains('?')
        || rest.contains('#')
        || rest.contains('@')
    {
        return None;
    }
    if let Some((ip, prefix)) = rest.split_once('/') {
        if prefix.is_empty() || !prefix.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        }
        let base: Ipv4Addr = ip.parse().ok()?;
        let prefix: u8 = prefix.parse().ok()?;
        if prefix > 32 {
            return None;
        }
        Some(PatternBase::Cidr {
            scheme: scheme.to_ascii_lowercase(),
            base,
            prefix,
        })
    } else {
        Some(PatternBase::Host {
            scheme: scheme.to_ascii_lowercase(),
            host: parse_host(rest)?,
        })
    }
}

fn pattern_base_matches(pattern_base: &str, origin: &ParsedOrigin) -> bool {
    let Some(base) = parse_pattern_base(pattern_base) else {
        return false;
    };
    match base {
        PatternBase::Host { scheme, host } => scheme == origin.scheme && host == origin.host,
        PatternBase::Cidr {
            scheme,
            base,
            prefix,
        } => {
            if scheme != origin.scheme {
                return false;
            }
            let ParsedHost::Ip(IpAddr::V4(ip)) = origin.host else {
                return false;
            };
            let mask = if prefix == 0 {
                0
            } else {
                u32::MAX << (32 - prefix)
            };
            (u32::from(ip) & mask) == (u32::from(base) & mask)
        }
    }
}

pub fn origin_matches(origin: &str, allowed: &[String]) -> bool {
    let Some(parsed) = parse_origin(origin) else {
        return false;
    };
    for pattern in allowed {
        if let Some(base) = pattern.strip_suffix(":*") {
            if parsed.port.is_some() && pattern_base_matches(base, &parsed) {
                return true;
            }
        } else if pattern.contains("://")
            && pattern
                .split_once("://")
                .map(|(_, rest)| rest.contains('/'))
                .unwrap_or(false)
        {
            if parsed.port.is_none() && pattern_base_matches(pattern, &parsed) {
                return true;
            }
        } else if origin == pattern {
            return true;
        }
    }
    false
}

pub fn is_rfc1918_ipv4(ip: Ipv4Addr) -> bool {
    let [a, b, ..] = ip.octets();
    a == 10 || (a == 172 && (16..=31).contains(&b)) || (a == 192 && b == 168)
}

pub fn validate_production_origin(origin: &str) -> Result<(), String> {
    if origin.contains('*') {
        return Err(format!(
            "wildcard origin is not allowed in production: {origin}"
        ));
    }
    if !origin.starts_with("https://") {
        return Err(format!("production origins must use https://: {origin}"));
    }
    let parsed = parse_origin(origin).ok_or_else(|| format!("invalid origin: {origin}"))?;
    match &parsed.host {
        ParsedHost::Domain(host) if host == "localhost" || host.ends_with(".localhost") => Err(
            format!("localhost origin is not allowed in production: {origin}"),
        ),
        ParsedHost::Ip(IpAddr::V4(ip)) if ip.is_loopback() || is_rfc1918_ipv4(*ip) => Err(format!(
            "private or loopback origin is not allowed in production: {origin}"
        )),
        ParsedHost::Ip(IpAddr::V6(ip)) if ip.is_loopback() => Err(format!(
            "loopback origin is not allowed in production: {origin}"
        )),
        _ => Ok(()),
    }
}

pub fn validate_production_origins(origins: &[String]) -> Result<(), String> {
    if origins.is_empty() {
        return Err("CORS_ORIGINS must not be empty in production".to_string());
    }
    for origin in origins {
        validate_production_origin(origin)?;
    }
    Ok(())
}

pub fn build_app(state: AppState) -> Router {
    let origins = state.cors_origins();
    let cors = CorsLayer::new()
        .allow_origin(AllowOrigin::predicate(move |origin: &HeaderValue, _| {
            origin
                .to_str()
                .map(|s| origin_matches(s, &origins))
                .unwrap_or(false)
        }))
        .allow_methods([
            Method::GET,
            Method::POST,
            Method::PATCH,
            Method::DELETE,
            Method::OPTIONS,
        ])
        .allow_headers([
            AUTHORIZATION,
            CONTENT_TYPE,
            ACCEPT,
            axum::http::HeaderName::from_static("idempotency-key"),
            axum::http::HeaderName::from_static(ACT_AS_PLAYER_HEADER),
        ]);

    let trace = TraceLayer::new_for_http()
        .make_span_with(|req: &axum::http::Request<axum::body::Body>| {
            tracing::info_span!(
                "request",
                method = %req.method(),
                path = %req.uri().path(),
                version = ?req.version()
            )
        })
        .on_response(DefaultOnResponse::new().level(Level::INFO));

    routes::router(state)
        .layer(trace)
        .layer(CompressionLayer::new())
        .layer(cors)
}

pub fn init_root(conn: &Connection, username: &str) -> Result<(i64, String, bool), ApiError> {
    let username = username.trim();
    if username.is_empty() {
        return Err(ApiError::bad_request(
            "invalid_username",
            "Username cannot be empty",
        ));
    }
    let existing: Option<i64> = {
        use rusqlite::OptionalExtension;
        conn.query_row(
            "SELECT id FROM players WHERE username = ?1",
            [username],
            |r| r.get(0),
        )
        .optional()?
    };
    let token = auth::generate_token();
    let token_hash = hash_token(&token);
    if let Some(id) = existing {
        // Plaintext tokens are never stored, so re-running --init-root issues a
        // fresh recovery link for the existing root account.
        conn.execute(
            "UPDATE players SET is_root = 1, token_hash = ?1 WHERE id = ?2",
            rusqlite::params![&token_hash[..], id],
        )?;
        return Ok((id, token, false));
    }
    conn.execute(
        "INSERT INTO players (username, token_hash, is_root) VALUES (?1, ?2, 1)",
        rusqlite::params![username, &token_hash[..]],
    )?;
    Ok((conn.last_insert_rowid(), token, true))
}

pub fn status_error(status: StatusCode, error: &str) -> impl axum::response::IntoResponse {
    (status, axum::Json(json!({ "error": error })))
}

pub fn admin_db_sizes(db_path: Option<&Path>) -> Value {
    fn size(path: &Path) -> u64 {
        std::fs::metadata(path).map(|m| m.len()).unwrap_or(0)
    }
    let Some(path) = db_path else {
        return json!({"db_bytes": 0, "wal_bytes": 0, "shm_bytes": 0});
    };
    let wal = PathBuf::from(format!("{}-wal", path.display()));
    let shm = PathBuf::from(format!("{}-shm", path.display()));
    json!({
        "db_bytes": size(path),
        "wal_bytes": size(&wal),
        "shm_bytes": size(&shm),
    })
}
