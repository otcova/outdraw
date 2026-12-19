use rusqlite::Connection;

pub fn open(path: &str) -> Result<Connection, rusqlite::Error> {
    let conn = Connection::open(path)?;
    init(&conn)?;
    Ok(conn)
}

pub fn init(conn: &Connection) -> Result<(), rusqlite::Error> {
    conn.execute_batch(
        r#"
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 5000;

CREATE TABLE IF NOT EXISTS players (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    username     TEXT NOT NULL UNIQUE,
    secret_token TEXT NOT NULL UNIQUE,
    is_root      INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS games (
    id             INTEGER PRIMARY KEY AUTOINCREMENT,
    title          TEXT NOT NULL,
    host_player_id INTEGER NOT NULL REFERENCES players(id),
    revision       INTEGER NOT NULL DEFAULT 0,
    last_undo_rev  INTEGER NOT NULL DEFAULT 0,
    created_at     INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS game_memberships (
    game_id   INTEGER NOT NULL REFERENCES games(id) ON DELETE CASCADE,
    player_id INTEGER NOT NULL REFERENCES players(id) ON DELETE CASCADE,
    role      TEXT NOT NULL CHECK (role IN ('painter', 'spectator')),
    PRIMARY KEY (game_id, player_id)
);

CREATE TABLE IF NOT EXISTS frames (
    game_id     INTEGER NOT NULL REFERENCES games(id) ON DELETE CASCADE,
    frame_index INTEGER NOT NULL,
    author_id   INTEGER NOT NULL REFERENCES players(id),
    end_seq     INTEGER NOT NULL,
    is_open     INTEGER NOT NULL CHECK (is_open IN (0, 1)),
    cam_x       REAL NOT NULL DEFAULT 0.0,
    cam_y       REAL NOT NULL DEFAULT 0.0,
    cam_zoom    REAL NOT NULL DEFAULT 1.0,
    updated_at  INTEGER NOT NULL,
    PRIMARY KEY (game_id, frame_index)
);

CREATE TABLE IF NOT EXISTS actions (
    game_id   INTEGER NOT NULL REFERENCES games(id) ON DELETE CASCADE,
    seq       INTEGER NOT NULL,
    player_id INTEGER NOT NULL REFERENCES players(id),
    kind      INTEGER NOT NULL CHECK (kind IN (0, 1)),
    payload   BLOB NOT NULL,
    PRIMARY KEY (game_id, seq)
) WITHOUT ROWID;
"#,
    )?;
    Ok(())
}

pub fn now_ts() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}
