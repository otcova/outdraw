use std::path::Path;

use rusqlite::{Connection, OpenFlags};

pub const LATEST_SCHEMA_VERSION: i64 = 2;

/// Schema v1 is the clean pre-launch baseline. Future releases add entries to
/// `MIGRATIONS` and bump `LATEST_SCHEMA_VERSION`.
const SCHEMA_V1: &str = r#"
CREATE TABLE players (
    id                 INTEGER PRIMARY KEY AUTOINCREMENT,
    username           TEXT NOT NULL UNIQUE CHECK (length(username) BETWEEN 1 AND 64),
    token_hash         BLOB NOT NULL UNIQUE CHECK (length(token_hash) = 32),
    is_root            INTEGER NOT NULL DEFAULT 0 CHECK (is_root IN (0, 1)),
    created_by_game_id INTEGER REFERENCES games(id) ON DELETE SET NULL
);

CREATE TABLE games (
    id             INTEGER PRIMARY KEY AUTOINCREMENT,
    title          TEXT NOT NULL CHECK (length(title) BETWEEN 1 AND 100),
    host_player_id INTEGER NOT NULL REFERENCES players(id),
    revision       INTEGER NOT NULL DEFAULT 0,
    show_erased_strokes INTEGER NOT NULL DEFAULT 0 CHECK (show_erased_strokes IN (0, 1)),
    share_token    BLOB NOT NULL UNIQUE CHECK (length(share_token) = 16),
    created_at     INTEGER NOT NULL,
    truncation_floor_rev INTEGER NOT NULL DEFAULT 0,
    truncation_floor_seq INTEGER NOT NULL DEFAULT -1
);

CREATE TABLE game_memberships (
    game_id   INTEGER NOT NULL REFERENCES games(id) ON DELETE CASCADE,
    player_id INTEGER NOT NULL REFERENCES players(id) ON DELETE CASCADE,
    role      TEXT NOT NULL CHECK (role IN ('painter', 'spectator')),
    status    TEXT NOT NULL DEFAULT 'accepted' CHECK (status IN ('invited', 'accepted')),
    PRIMARY KEY (game_id, player_id)
);

CREATE TABLE frames (
    game_id     INTEGER NOT NULL REFERENCES games(id) ON DELETE CASCADE,
    frame_index INTEGER NOT NULL,
    author_id   INTEGER NOT NULL REFERENCES players(id),
    end_seq     INTEGER NOT NULL,
    is_open     INTEGER NOT NULL CHECK (is_open IN (0, 1)),
    cam_x       REAL NOT NULL DEFAULT 0.0,
    cam_y       REAL NOT NULL DEFAULT 0.0,
    cam_zoom    REAL NOT NULL DEFAULT 1.0 CHECK (cam_zoom > 0),
    cam_w       REAL NOT NULL DEFAULT 0.0,
    cam_h       REAL NOT NULL DEFAULT 0.0,
    started_at  INTEGER NOT NULL DEFAULT 0,
    updated_at  INTEGER NOT NULL,
    PRIMARY KEY (game_id, frame_index)
);

CREATE TABLE actions (
    game_id   INTEGER NOT NULL REFERENCES games(id) ON DELETE CASCADE,
    seq       INTEGER NOT NULL,
    player_id INTEGER NOT NULL REFERENCES players(id),
    kind      INTEGER NOT NULL CHECK (kind IN (0, 1, 2)),
    payload   BLOB NOT NULL,
    group_id  INTEGER,
    PRIMARY KEY (game_id, seq)
) WITHOUT ROWID;

CREATE TABLE truncations (
    game_id      INTEGER NOT NULL REFERENCES games(id) ON DELETE CASCADE,
    revision     INTEGER NOT NULL,
    truncate_seq INTEGER NOT NULL,
    PRIMARY KEY (game_id, revision)
);

CREATE INDEX idx_memberships_player_status ON game_memberships(player_id, status);
CREATE INDEX idx_frames_game_open ON frames(game_id, is_open, frame_index);
CREATE INDEX idx_games_host ON games(host_player_id);
CREATE INDEX idx_actions_game_group ON actions(game_id, group_id);
"#;

/// Future migrations are appended here as `(target_version, sql)` entries.
const MIGRATIONS: &[(i64, &str)] = &[(
    2,
    r#"
CREATE TABLE actions_v2 (
    game_id   INTEGER NOT NULL REFERENCES games(id) ON DELETE CASCADE,
    seq       INTEGER NOT NULL,
    player_id INTEGER NOT NULL REFERENCES players(id),
    kind      INTEGER NOT NULL CHECK (kind IN (0, 1, 2, 3)),
    payload   BLOB NOT NULL,
    group_id  INTEGER,
    PRIMARY KEY (game_id, seq)
) WITHOUT ROWID;
INSERT INTO actions_v2 (game_id, seq, player_id, kind, payload, group_id)
    SELECT game_id, seq, player_id, kind, payload, group_id FROM actions;
DROP TABLE actions;
ALTER TABLE actions_v2 RENAME TO actions;
CREATE INDEX idx_actions_game_group ON actions(game_id, group_id);
"#,
)];

pub fn open(path: &str) -> Result<Connection, String> {
    open_with_backup(path, None)
}

/// Opens the database, creating the clean v1 baseline if needed. If a future
/// migration is required for an existing database, a pre-migration backup is
/// created first.
pub fn open_with_backup(path: &str, backup_dir: Option<&Path>) -> Result<Connection, String> {
    let conn = Connection::open(path).map_err(|e| format!("open database {path}: {e}"))?;
    configure(&conn)?;

    let version: i64 = conn
        .query_row("PRAGMA user_version", [], |row| row.get(0))
        .map_err(|e| format!("read schema version: {e}"))?;

    if version > LATEST_SCHEMA_VERSION {
        return Err(format!(
            "database schema version {version} is newer than this server supports ({LATEST_SCHEMA_VERSION})"
        ));
    }

    if version == 0 {
        let table_count: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
                [],
                |row| row.get(0),
            )
            .map_err(|e| format!("inspect database schema: {e}"))?;
        if table_count > 0 {
            return Err(
                "database has an unversioned legacy schema; delete it and start with the clean v1 schema"
                    .to_string(),
            );
        }
        conn.execute_batch(&format!(
            "BEGIN IMMEDIATE; {SCHEMA_V1} PRAGMA user_version = 1; COMMIT;"
        ))
        .map_err(|e| format!("initialize schema: {e}"))?;
        if LATEST_SCHEMA_VERSION > 1 {
            apply_migrations(&conn, 1)?;
        }
        return Ok(conn);
    }

    if version < LATEST_SCHEMA_VERSION {
        let db_path = Path::new(path);
        let backup_target = backup_dir
            .map(Path::to_path_buf)
            .or_else(|| db_path.parent().map(Path::to_path_buf))
            .unwrap_or_else(|| Path::new(".").to_path_buf());
        crate::backup::create_pre_migration_backup(db_path, &backup_target)?;
        apply_migrations(&conn, version)?;
    }

    Ok(conn)
}

fn apply_migrations(conn: &Connection, mut current: i64) -> Result<(), String> {
    for (target, sql) in MIGRATIONS {
        if *target <= current {
            continue;
        }
        conn.execute_batch(&format!(
            "BEGIN IMMEDIATE; {sql} PRAGMA user_version = {target}; COMMIT;"
        ))
        .map_err(|e| format!("migrate schema {current} -> {target}: {e}"))?;
        current = *target;
    }
    if current != LATEST_SCHEMA_VERSION {
        return Err(format!(
            "no migration path from schema version {current} to {LATEST_SCHEMA_VERSION}"
        ));
    }
    Ok(())
}

fn configure(conn: &Connection) -> Result<(), String> {
    conn.execute_batch(
        "PRAGMA journal_mode = WAL;
         PRAGMA synchronous = NORMAL;
         PRAGMA foreign_keys = ON;
         PRAGMA busy_timeout = 5000;",
    )
    .map_err(|e| format!("configure database: {e}"))
}

pub fn open_read_only(path: &str) -> Result<Connection, String> {
    let conn = Connection::open_with_flags(
        path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .map_err(|e| format!("open read-only database {path}: {e}"))?;
    conn.execute_batch(
        "PRAGMA query_only = ON;
         PRAGMA foreign_keys = ON;
         PRAGMA busy_timeout = 5000;",
    )
    .map_err(|e| format!("configure read-only database: {e}"))?;
    Ok(conn)
}

pub fn now_ts() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}
