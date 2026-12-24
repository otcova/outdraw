> **Historical archive:** This document is kept for context only. Current invariants live in `AGENTS.md`, and current architecture/operations live in `docs/technical_report.md`. Some details below are outdated.

# Agent Implementation Guide — Outdraw Collaborative Drawing Game

> **Read Order:** Before writing any code, read `game_specification.md` (product & UX rules), `implementation_plan.md` (architecture), and this `agent_guide.md` (exact contracts, invariants, and pitfalls).

---

## 1. Strict Constraints & "DO NOT" Rules

Follow these rules without deviation:
1. **Frontend:** Vanilla HTML5, CSS, and TypeScript bundled with **`rsbuild`**. **DO NOT** install React, Vue, Svelte, Tailwind, or canvas libraries (Konva, Fabric, Pixi). Use native DOM APIs and HTML5 `<canvas>` 2D API.
2. **Backend:** **Rust** with `axum`, `tokio`, `tower-http`, `rusqlite` (with `bundled` feature), `serde`, `serde_json`, `rand`, `base64`.
3. **Storage:** **SQLite** in `WAL` mode. **DO NOT** store individual stroke points as SQL rows. **DO NOT** store strokes as JSON. Store each action as a compact binary `BLOB`.
4. **No Offline Queueing:** **DO NOT** use `localStorage` or `IndexedDB` to queue unsaved strokes offline. Send actions immediately; if a request fails or times out (5–20s), show a visible warning banner.
5. **No Server Thumbnails:** **DO NOT** upload or store PNG/WebP thumbnails on the server.
6. **No Public Game URLs:** Games are **never** accessed by a public game ID. All access goes through a 22-character Base64URL `secret_token` belonging to a player, passed via URL query string: `https://otcova.github.io/outdraw/?<SECRET_TOKEN>` (or `http://localhost:3000/?<SECRET_TOKEN>` in dev).
7. **Always Enable Foreign Keys:** Every SQLite connection MUST execute `PRAGMA foreign_keys = ON;` on startup.

---

## 2. Recommended Repository Structure

```text
.
├── game_specification.md
├── implementation_plan.md
├── agent_guide.md
├── backend/
│   ├── Cargo.toml
│   └── src/
│       ├── main.rs          # CLI (--init-root, --port, --db), router setup, CORS, CompressionLayer
│       ├── db.rs            # SQLite connection, schema init, BEGIN IMMEDIATE helpers
│       ├── auth.rs          # Bearer token extraction, Player/Host/Root guards, token generator
│       ├── models.rs        # Serde JSON request/response structs
│       ├── binary.rs        # Binary payload validation & action stream framing
│       └── routes/
│           ├── mod.rs
│           ├── players.rs   # /api/me, /api/players, rotate-token
│           ├── games.rs     # CRUD games, invite, memberships
│           └── drawing.rs   # /meta, /actions (GET/POST), /undo, /frames/*
└── frontend/
    ├── package.json
    ├── rsbuild.config.ts
    ├── tsconfig.json
    ├── index.html
    └── src/
        ├── main.ts          # Entry point: parse ?token, call /api/me, route to Canvas or Folder
        ├── api.ts           # Typed fetch wrapper (JSON + binary ArrayBuffer + timeout/error events)
        ├── binary.ts        # DataView stroke encoder/decoder + bounding box calculation
        ├── types.ts         # Shared TS interfaces (Camera, Stroke, Action, Frame, GameMeta)
        ├── canvas/
        │   ├── engine.ts    # Infinite canvas renderer, viewport culling, DPR handling, rAF loop
        │   ├── input.ts     # Unified Pointer Events (1-finger draw, 2-finger pan/zoom, desktop)
        │   ├── simplify.ts  # Ramer-Douglas-Peucker simplification & speed-to-width smoothing
        │   └── hitTest.ts   # Eraser bounding-box + point-to-segment distance check
        └── ui/
            ├── folder.ts    # Player Folder view (game list, create game, root panel)
            ├── toolbar.ts   # Floating drawing tools, Camera Mode (2-step finish), status/warnings
            ├── playback.ts  # Frame stepper (< Prev / Next > / Play), animated transitions
            ├── mural.ts     # Comic/Mural grid view with client-side incremental rasterization
            └── settings.ts  # Host Settings modal (invite by username, roles, force-finish, delete)
```

---

## 3. Exact SQLite Schema (`backend/src/db.rs`)

Execute this on startup:

```sql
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
```

### Critical SQLite Invariants
* **Token Generation:** Generate 16 cryptographically random bytes (`rand::RngCore::fill_bytes`) and encode with `base64::engine::general_purpose::URL_SAFE_NO_PAD` -> exactly **22 characters**.
* **Transactions:** Every write endpoint (`frames/start`, `actions`, `undo`, `frames/finish`, `frames/reopen`, `frames/force-finish`) **MUST** run inside `BEGIN IMMEDIATE ... COMMIT` so two painters cannot open a frame simultaneously.
* **Action Sequence Numbers (`seq`):** Zero-indexed (`0, 1, 2, ...`). For an empty game, `next_seq = 0`. When a frame is first opened (0 actions drawn yet), set `end_seq = prev_frame_end_seq` (or `-1` if `frame_index == 0`). When an action is appended, `seq = prev_max_seq + 1` and `frames.end_seq = seq`.

---

## 4. Exact Binary Format Specification (Little-Endian)

All multi-byte numbers are **Little-Endian**.

### 4.1 Action `payload` (stored in `actions.payload`)

#### `kind = 0` (Stroke)
| Offset | Type | Size | Description |
|---|---|---|---|
| 0 | `u8[4]` | 4 | Color RGBA (`0–255` each) |
| 4 | `u8` | 1 | `pen_type`: `0` = normal, `1` = speed-sensitive |
| 5 | `u16` | 2 | `base_width_x10`: `Math.round(baseWidth * 10)` (e.g. `2.5` -> `25`) |
| 7 | `u16` | 2 | `point_count` (`N >= 1`) |
| 9 | `f32` | 4 | `x0` (world X of first point) |
| 13 | `f32` | 4 | `y0` (world Y of first point) |
| 17 | `u8` | 1 | `w0` (`width_scale` of first point, `0–255`, where `128` = `1.0x`) |
| 18.. | `(i16, i16, u8)[N-1]` | `5*(N-1)` | Delta points: `dx`, `dy` in **0.25 world-unit steps** from previous quantized point, plus `width_scale` (`0–255`) |

* **Total byte length check (Rust validation):** `18 + 5 * (point_count - 1)`. Reject with `400 Bad Request` if `payload.len() < 18` or `point_count == 0` or length doesn't match.
* **Handling `i16` overflow (Frontend encoder):** `i16` holds `-32768..32767` (i.e. `±8191.75` world units per step). Before encoding, if `Math.abs(nextX - curX) * 4 > 32000` or `Math.abs(nextY - curY) * 4 > 32000`, linearly subdivide by inserting intermediate points.
* **Avoiding quantization drift (Frontend encoder):** Track `curX = x0`, `curY = y0`. For each next point:
  ```ts
  const qdx = Math.round((pt.x - curX) * 4);
  const qdy = Math.round((pt.y - curY) * 4);
  curX += qdx * 0.25;
  curY += qdy * 0.25;
  ```

#### `kind = 1` (Erase)
| Offset | Type | Size | Description |
|---|---|---|---|
| 0 | `u32` | 4 | `target_seq`: the `seq` of the stroke being erased |

* **Rust validation:** `payload.len() == 4`.

### 4.2 `GET /api/games/{id}/actions` Response Framing (`application/octet-stream`)
```text
[revision: u32][truncate_to: u32]
followed by 0 or more records:
[seq: u32][kind: u8][payload_len: u32][payload: u8[payload_len]]
```
* `truncate_to`: Set to `0xFFFFFFFF` (`u32::MAX`) if no truncation is needed.
* **When `client_rev < game.last_undo_rev`:**
  * Find the last **finished** frame (`is_open = 0`). Let `cut = last_finished_frame.end_seq + 1` (or `0` if no finished frames exist).
  * Set `truncate_to = cut`.
  * Stream all actions with `seq >= cut` (which is only the current open frame's actions, if any).
  * On the frontend, if `truncate_to !== 0xFFFFFFFF`, remove all local actions with `seq >= truncate_to` before appending the streamed actions.
* **When `client_rev >= game.last_undo_rev`:**
  * Set `truncate_to = 0xFFFFFFFF`.
  * Stream all actions with `seq >= after_seq` (note: client passes `after_seq = localActions.length` or `lastSeq + 1`).

---

## 5. Exact Backend API Contract

All endpoints (except healthcheck if any) require header:
`Authorization: Bearer <secret_token>`
Return `401 Unauthorized` if missing/invalid, `403 Forbidden` if lacking role/host/root permission.

### 5.1 Player & Auth
* `GET /api/me` -> `200 OK`
  ```json
  {
    "id": 1,
    "username": "alice",
    "is_root": true,
    "games": [
      {
        "id": 10,
        "title": "Tower War",
        "role": "painter",
        "is_host": true,
        "frame_count": 4,
        "open_frame_author": "bob",
        "updated_at": 1700000000
      }
    ]
  }
  ```
* `POST /api/players` (Root only) -> Body `{ "username": "bob", "is_root": false }` -> `201 Created` `{ "id": 2, "username": "bob", "secret_token": "..." }`
* `GET /api/players` (Root only) -> List all players (including tokens so Root can copy/manage links).
* `POST /api/players/{id}/rotate-token` (Root only) -> `200 OK` `{ "id": 2, "secret_token": "<new_22_char_token>" }`

### 5.2 Games & Invites
* `POST /api/games` -> Body `{ "title": "My House" }` -> Creates game, sets caller as `host_player_id` and adds `game_memberships(role='painter')`. Returns `201 Created` `{ "id": 10, "title": "My House" }`.
* `PATCH /api/games/{id}` (Host or Root) -> Body `{ "title"?: "...", "host_player_id"?: 2 }`
* `DELETE /api/games/{id}` (Host or Root) -> `204 No Content`
* `POST /api/games/{id}/invite` (Host or Root)
  * Body: `{ "username": "charlie", "role": "painter", "create_if_missing": true }`
  * Behavior: Look up `username`.
    * If not found and `create_if_missing == false`: return `404 Not Found` `{ "error": "user_not_found" }` (so the UI can ask "User does not exist. Create & invite?").
    * If not found and `create_if_missing == true`: insert new player with random `secret_token`, insert membership, return `201 Created` `{ "player_id": 3, "username": "charlie", "role": "painter", "created": true, "secret_token": "..." }`.
    * If found: upsert `game_memberships` role, return `200 OK` `{ "player_id": 3, "username": "charlie", "role": "painter", "created": false }`.
* `DELETE /api/games/{id}/members/{player_id}` (Host or Root) -> Removes membership (prevent removing the current host).

### 5.3 Drawing & Frame Lifecycle
* `GET /api/games/{id}/meta` (Any member or Root)
  ```json
  {
    "id": 10,
    "title": "Tower War",
    "role": "painter",
    "is_host": true,
    "revision": 42,
    "last_undo_rev": 15,
    "members": [{ "id": 1, "username": "alice", "role": "painter", "is_host": true }],
    "frames": [
      {
        "frame_index": 0,
        "author_id": 1,
        "author_username": "alice",
        "end_seq": 12,
        "is_open": false,
        "cam_x": 0.0,
        "cam_y": -120.0,
        "cam_zoom": 0.85,
        "updated_at": 1700000000
      }
    ]
  }
  ```
* `GET /api/games/{id}/actions?after_seq=0&client_rev=0` -> Binary stream (Section 4.2).
* `POST /api/games/{id}/frames/start` (Painter)
  * Checks if any frame has `is_open = 1`.
  * If an open frame exists and `author_id != caller.id`: return `409 Conflict`.
  * If an open frame exists and `author_id == caller.id`: return `200 OK` (idempotent).
  * Otherwise insert new frame (`frame_index = prev + 1`, `is_open = 1`, `end_seq = prev_end_seq` or `-1`), increment `games.revision`, return `201 Created`.
* `POST /api/games/{id}/actions` (Painter, raw binary body: `[kind: u8][payload...]`)
  * Verify caller owns the current open frame (return `409 Conflict` if no open frame or owned by someone else).
  * **Smart Erase Rule:** If `kind == 1` (`erase`), read `target_seq` (`u32`). Check if `target_seq == open_frame.end_seq` AND `target_seq > prev_frame_end_seq` (i.e. it is the most recent stroke *in the current open frame*).
    * If YES: execute the exact same logic as `POST /undo` (delete row `target_seq`, decrement `end_seq`, increment `revision`, set `last_undo_rev = revision`, auto-delete open frame if empty) and return `200 OK` `{ "action": "popped", "revision": ... }`.
    * If NO: append the erase action normally.
  * For normal append: `new_seq = current_max_seq + 1`, insert into `actions`, update `frames.end_seq = new_seq`, `frames.updated_at = now`, increment `games.revision`. Return `201 Created` `{ "seq": new_seq, "revision": ... }`.
* `POST /api/games/{id}/undo` (Painter)
  * Verify caller owns the current open frame.
  * Let `prev_end = previous_frame.end_seq` (or `-1` if `frame_index == 0`).
  * If `open_frame.end_seq <= prev_end`: return `400 Bad Request` (cannot undo past current frame).
  * Delete `actions` row where `seq == open_frame.end_seq`.
  * Set `open_frame.end_seq -= 1`, increment `games.revision`, set `games.last_undo_rev = games.revision`.
  * **Empty Frame Auto-Delete:** If `open_frame.end_seq == prev_end`, delete the open frame row from `frames` (releasing the turn lock!).
  * Return `200 OK` `{ "revision": ..., "frame_deleted": bool }`.
* `POST /api/games/{id}/frames/finish` (Painter)
  * Body: `{ "cam_x": 0.0, "cam_y": 0.0, "cam_zoom": 1.0 }`
  * Verify caller owns the open frame.
  * If the open frame has 0 actions (`end_seq == prev_end`), delete the empty frame instead of saving an empty one.
  * Otherwise set `is_open = 0`, save `cam_x, cam_y, cam_zoom`, `updated_at = now`, increment `revision`.
* `POST /api/games/{id}/frames/reopen` (Author of latest frame OR Host/Root)
  * Verify there is at least one frame and the latest frame has `is_open = 0`.
  * Set `is_open = 1`, `updated_at = now`, increment `revision`, set `last_undo_rev = revision`.
* `POST /api/games/{id}/frames/force-finish` (Host or Root)
  * Finds open frame, sets `is_open = 0`, increments `revision`.

---

## 6. Frontend Engineering Details & Pitfalls

### 6.1 `rsbuild` Configuration (`frontend/rsbuild.config.ts`)
Set `output.assetPrefix: './'` so the static build works on both `localhost` and `https://otcova.github.io/outdraw/`.
Expose `PUBLIC_API_URL` via env var (defaulting to `http://localhost:8080` in dev).

### 6.2 Canvas & High-DPI (Retina) Setup
Always scale the canvas backing store by `window.devicePixelRatio`:
```ts
const dpr = window.devicePixelRatio || 1;
canvas.width = Math.floor(rect.width * dpr);
canvas.height = Math.floor(rect.height * dpr);
ctx.setTransform(
  camera.zoom * dpr, 0,
  0, camera.zoom * dpr,
  (-camera.x * camera.zoom + rect.width / 2) * dpr,
  (-camera.y * camera.zoom + rect.height / 2) * dpr
);
```
Set CSS `touch-action: none; user-select: none;` on the `<canvas>` element so mobile browsers do not hijack 2-finger pinch/pan.

### 6.3 Unified Pointer Input (Avoiding Accidental Mobile Strokes)
* Maintain `activePointers: Map<number, { x: number; y: number }>`.
* On `pointerdown`: add to map.
  * If `activePointers.size === 2`: **cancel any in-progress stroke** (do not send it to the server!) and switch to 2-finger pan/pinch-zoom mode.
  * If `activePointers.size === 1` and desktop button is left-click (`e.button === 0`) and `Space` is NOT held: begin local stroke preview.
* **Claiming the lock:** When a painter starts their first stroke while no frame is open, call `POST /frames/start` immediately. If it returns `409 Conflict`, cancel the stroke and refresh `/meta` so the user sees who is drawing.

### 6.4 Speed-Sensitive Pen & Simplification
* **Speed-sensitive pen (`pen_type = 1`):** Compute instantaneous speed `v = dist / Math.max(dt, 1)`. Smooth it with an exponential moving average (`smoothedV = 0.7 * prevV + 0.3 * v`) and map it to `width_scale` in `[64, 220]` (0.5x to ~1.7x base width). Render variable-width strokes as connected tapered quads or overlapping circles/capsules along segments.
* **Ramer-Douglas-Peucker:** On `pointerup`, simplify points with `epsilon = 1.5 / camera.zoom` before binary encoding.

### 6.5 Camera Mode (2-Step Frame Finish)

The viewfinder saves its centered world rectangle as `cam_x/cam_y/cam_zoom/cam_w/cam_h`; the saved center comes from the viewfinder center, not the canvas center. Finished frames restore with contain-fit across aspect ratios. Host/root force-finish enters the same camera mode for another player's open drawing.
1. User clicks **"Finish Drawing"** -> UI enters `CAMERA_MODE`:
   * Drawing/erasing is disabled; panning/zooming remains enabled.
   * Show a subtle viewfinder frame overlay on screen with helper text: *"Frame your shot for the comic history"*.
   * Toolbar swaps to **"Finish drawing"** (primary button) and **"Back to Drawing"**.
2. User clicks **"Finish drawing"** -> sends `POST /frames/finish` with `{ cam_x, cam_y, cam_zoom, cam_w, cam_h }`.

### 6.6 Client-Side Redo Stack
* Keep `redoStack: Action[]` in memory only (cleared whenever the user draws a new stroke or switches games).
* On `Ctrl+Z`, push the popped action onto `redoStack`.
* On `Ctrl+Y` / `Ctrl+Shift+Z`, pop from `redoStack`. If the frame was auto-deleted because it became empty, call `POST /frames/start` first, then `POST /actions` with the re-encoded binary action.

### 6.7 Polling & Error Banner
* Poll every **4 seconds** while `document.visibilityState === 'visible'` (and immediately on `visibilitychange` when returning to the tab).
* Pause polling mutations while the local user is actively holding down the pointer mid-stroke.
* Wrap all write `fetch()` calls with an `AbortController` timeout (e.g., 10 seconds). On network error, timeout, or `5xx`, display a persistent red/amber banner: *"Warning: Unable to save changes to server."* Clear it on the next successful save.

---

## 7. Step-by-Step Build & Verification Checklist

Build and verify in this exact order:

1. **Backend Core:** Initialize Cargo project, implement `db.rs` schema, `--init-root <username>` CLI flag, and `auth.rs`.
   * *Verify:* Running `cargo run -- --init-root admin` creates the SQLite DB and prints a 22-char token.
2. **Backend Routes & Tests:** Implement all JSON and binary endpoints.
   * *Verify:* Write Rust integration tests covering:
     * Token auth & rotation
     * Frame locking (`409 Conflict` when second painter tries to start)
     * Smart Erase (erasing last stroke pops; erasing older stroke appends)
     * Undo to empty frame auto-deletes frame and releases lock
     * `client_rev < last_undo_rev` returns `truncate_to` + fresh open frame
3. **Frontend Binary Codec & Canvas:** Initialize `rsbuild` TypeScript project, implement `binary.ts`, `simplify.ts`, `engine.ts`, `input.ts`, `hitTest.ts`.
   * *Verify:* Unit test binary encode -> decode roundtrip (including `i16` overflow jump). Test infinite pan/zoom, 2-finger pinch, pen types, and eraser locally.
4. **Frontend Sync & UI:** Wire up `api.ts`, `folder.ts`, auto-open 1-game painter UX, `toolbar.ts` (including 2-step Camera Mode), `playback.ts`, `mural.ts`, and `settings.ts`.
   * *Verify:* Open two browser tabs with two different painter tokens:
     * Tab A draws -> Tab B sees live strokes within 4s and cannot draw.
     * Tab A hits `Ctrl+Z` -> Tab B's canvas cleanly removes the undone stroke.
     * Tab A finishes frame via Camera Mode -> Tab B can now draw.
     * Tab B erases one of Tab A's strokes -> works, and playback animates it.
     * Mural view renders all frames and clicking any frame jumps to it.
5. **Production Build Check:** Run `cargo build --release` and `npm run build` (`rsbuild build`) and verify zero warnings/errors.