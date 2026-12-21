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
    id                 INTEGER PRIMARY KEY AUTOINCREMENT,
    username           TEXT NOT NULL UNIQUE,
    secret_token       TEXT NOT NULL UNIQUE,
    is_root            INTEGER NOT NULL DEFAULT 0,
    created_by_game_id INTEGER REFERENCES games(id) ON DELETE SET NULL
);

CREATE TABLE IF NOT EXISTS games (
    id             INTEGER PRIMARY KEY AUTOINCREMENT,
    title          TEXT NOT NULL,
    host_player_id INTEGER NOT NULL REFERENCES players(id),
    revision       INTEGER NOT NULL DEFAULT 0,
    last_undo_rev  INTEGER NOT NULL DEFAULT 0,
    show_erased_strokes INTEGER NOT NULL DEFAULT 0,
    share_token    TEXT UNIQUE,
    created_at     INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS game_memberships (
    game_id   INTEGER NOT NULL REFERENCES games(id) ON DELETE CASCADE,
    player_id INTEGER NOT NULL REFERENCES players(id) ON DELETE CASCADE,
    role      TEXT NOT NULL CHECK (role IN ('painter', 'spectator')),
    status    TEXT NOT NULL DEFAULT 'accepted' CHECK (status IN ('invited', 'accepted')),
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
    cam_w       REAL NOT NULL DEFAULT 0.0,
    cam_h       REAL NOT NULL DEFAULT 0.0,
    started_at  INTEGER NOT NULL DEFAULT 0,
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

    // Migration for databases created before frames tracked their start time.
    let has_started_at: i64 = conn.query_row(
        "SELECT COUNT(*) FROM pragma_table_info('frames') WHERE name = 'started_at'",
        [],
        |row| row.get(0),
    )?;
    if has_started_at == 0 {
        conn.execute(
            "ALTER TABLE frames ADD COLUMN started_at INTEGER NOT NULL DEFAULT 0",
            [],
        )?;
        conn.execute(
            "UPDATE frames SET started_at = updated_at WHERE started_at = 0",
            [],
        )?;
    }

    // Migration for databases created before animation settings existed.
    let has_show_erased: i64 = conn.query_row(
        "SELECT COUNT(*) FROM pragma_table_info('games') WHERE name = 'show_erased_strokes'",
        [],
        |row| row.get(0),
    )?;
    if has_show_erased == 0 {
        conn.execute(
            "ALTER TABLE games ADD COLUMN show_erased_strokes INTEGER NOT NULL DEFAULT 0",
            [],
        )?;
    }

    // Migration for databases created before invitations required acceptance.
    let has_status: i64 = conn.query_row(
        "SELECT COUNT(*) FROM pragma_table_info('game_memberships') WHERE name = 'status'",
        [],
        |row| row.get(0),
    )?;
    if has_status == 0 {
        conn.execute(
            "ALTER TABLE game_memberships ADD COLUMN status TEXT NOT NULL DEFAULT 'accepted'",
            [],
        )?;
    }

    // Migration for tracking players created directly by a game invite.
    let has_created_by_game: i64 = conn.query_row(
        "SELECT COUNT(*) FROM pragma_table_info('players') WHERE name = 'created_by_game_id'",
        [],
        |row| row.get(0),
    )?;
    if has_created_by_game == 0 {
        conn.execute(
            "ALTER TABLE players ADD COLUMN created_by_game_id INTEGER REFERENCES games(id) ON DELETE SET NULL",
            [],
        )?;
    }

    // Migration for shareable spectator links.
    let has_share_token: i64 = conn.query_row(
        "SELECT COUNT(*) FROM pragma_table_info('games') WHERE name = 'share_token'",
        [],
        |row| row.get(0),
    )?;
    if has_share_token == 0 {
        conn.execute("ALTER TABLE games ADD COLUMN share_token TEXT", [])?;
    }
    let missing_shares: Vec<i64> = {
        let mut stmt =
            conn.prepare("SELECT id FROM games WHERE share_token IS NULL OR share_token = ''")?;
        let rows = stmt.query_map([], |r| r.get(0))?;
        let mut ids = Vec::new();
        for r in rows {
            ids.push(r?);
        }
        ids
    };
    for game_id in missing_shares {
        conn.execute(
            "UPDATE games SET share_token = ?1 WHERE id = ?2",
            rusqlite::params![crate::auth::generate_token(), game_id],
        )?;
    }
    conn.execute(
        "CREATE UNIQUE INDEX IF NOT EXISTS idx_games_share_token ON games(share_token)",
        [],
    )?;

    // Migration for the exact camera crop saved with each finished drawing.
    let has_cam_w: i64 = conn.query_row(
        "SELECT COUNT(*) FROM pragma_table_info('frames') WHERE name = 'cam_w'",
        [],
        |row| row.get(0),
    )?;
    if has_cam_w == 0 {
        conn.execute(
            "ALTER TABLE frames ADD COLUMN cam_w REAL NOT NULL DEFAULT 0.0",
            [],
        )?;
        conn.execute(
            "ALTER TABLE frames ADD COLUMN cam_h REAL NOT NULL DEFAULT 0.0",
            [],
        )?;
    }
    Ok(())
}

pub fn now_ts() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}
