> **Historical archive:** This document is kept for context only. Current invariants live in `AGENTS.md`, and current architecture/operations live in `docs/technical_report.md`. Some details below are outdated.

# Outdraw Collaborative Drawing Game — Implementation Plan

## 0. Tech Stack

To keep the project lightweight, fast, and easy to host for friends:

* **Frontend (GitHub Pages):** Vanilla HTML5, CSS, and TypeScript bundled with **`rsbuild`**, using the native HTML5 `<canvas>` 2D API. Zero heavy UI frameworks.
* **Backend:** **Rust** using:
  * `axum` + `tokio` (HTTP server)
  * `tower-http` (CORS + gzip/zstd/brotli `CompressionLayer`)
  * `rusqlite` with the `bundled` feature (SQLite driver)
  * `rand` + `base64` (URL-safe, no padding) for 128-bit (22-char) secret tokens
  * `serde` / `serde_json` strictly for small metadata (players, games, frames)
* **Database:** **SQLite** in `WAL` mode (`PRAGMA journal_mode = WAL;`), using `BEGIN IMMEDIATE` transactions for turn locking and compact binary `BLOB`s for drawing actions.

---

## Phase 1: Database Schema & Binary Action Format

Decouple internal database IDs from public secret tokens so tokens can be swapped/rotated without breaking relationships.

### 1.1 SQLite Tables

1. **`players`**
   * `id` (`INTEGER PRIMARY KEY`)
   * `username` (`TEXT UNIQUE NOT NULL`) — public identifier for invites
   * `secret_token` (`TEXT UNIQUE NOT NULL`) — 22-char Base64URL (128-bit random)
   * `is_root` (`INTEGER NOT NULL DEFAULT 0`)

2. **`games`**
   * `id` (`INTEGER PRIMARY KEY`)
   * `title` (`TEXT NOT NULL`)
   * `host_player_id` (`INTEGER NOT NULL REFERENCES players(id)`)
   * `revision` (`INTEGER NOT NULL DEFAULT 0`) — increments on every action, undo, or frame change
   * `last_undo_rev` (`INTEGER NOT NULL DEFAULT 0`) — tracks the most recent pop/reopen for safe polling
   * `created_at` (`INTEGER NOT NULL`) — Unix timestamp

3. **`game_memberships`**
   * `game_id` (`INTEGER NOT NULL REFERENCES games(id) ON DELETE CASCADE`)
   * `player_id` (`INTEGER NOT NULL REFERENCES players(id) ON DELETE CASCADE`)
   * `role` (`TEXT NOT NULL CHECK (role IN ('painter', 'spectator'))`)
   * `PRIMARY KEY (game_id, player_id)`

4. **`frames`**
   * `game_id` (`INTEGER NOT NULL REFERENCES games(id) ON DELETE CASCADE`)
   * `frame_index` (`INTEGER NOT NULL`) — `0, 1, 2...`
   * `author_id` (`INTEGER NOT NULL REFERENCES players(id)`)
   * `end_seq` (`INTEGER NOT NULL`) — points to the last action `seq` in this frame
   * `is_open` (`INTEGER NOT NULL`) — `1` while actively being drawn, `0` when finalized
   * `cam_x`, `cam_y`, `cam_zoom` (`REAL`) — saved camera viewport
   * `updated_at` (`INTEGER NOT NULL`) — Unix timestamp
   * `PRIMARY KEY (game_id, frame_index)`

5. **`actions`** (Clustered `WITHOUT ROWID` table for contiguous sequential reads)
   ```sql
   CREATE TABLE actions (
       game_id    INTEGER NOT NULL REFERENCES games(id) ON DELETE CASCADE,
       seq        INTEGER NOT NULL, -- 0, 1, 2... strictly sequential per game
       player_id  INTEGER NOT NULL,
       kind       INTEGER NOT NULL, -- 0 = stroke, 1 = erase
       payload    BLOB NOT NULL,    -- compact binary stroke OR 4-byte target_seq
       PRIMARY KEY (game_id, seq)
   ) WITHOUT ROWID;
   ```

### 1.2 Compact Binary Payload Format (Little-Endian)

The exact same binary layout is stored in SQLite and streamed to the browser—Rust never needs to parse or re-serialize stroke geometry.

* **For `kind = 0` (`stroke`):**
  * `color`: `u8[4]` (RGBA, 4 bytes)
  * `pen_type`: `u8` (`0` = normal, `1` = speed-sensitive, 1 byte)
  * `base_width`: `u16` (fixed-point `width * 10`, 2 bytes)
  * `point_count`: `u16` (2 bytes)
  * `x0`, `y0`: `f32`, `f32` (world-space origin on the infinite canvas, 8 bytes)
  * `points[1..N]`: `i16` (`dx`), `i16` (`dy` in 0.25-unit steps from previous point), `u8` (`width_scale` 0–255) — **5 bytes per point**
* **For `kind = 1` (`erase`):**
  * `target_seq`: `u32` (4 bytes) referencing the erased stroke's `seq`.

---

## Phase 2: Rust Backend API & Concurrency

All endpoints authenticate via `Authorization: Bearer <secret_token>`. Wrap all write operations in `BEGIN IMMEDIATE` SQLite transactions.

### 2.1 Auth & Player Endpoints (JSON)
* `GET /api/me` — Returns player profile (`username`, `is_root`) and assigned games (`role`, `is_host`, latest frame status, `updated_at`).
* `POST /api/players` — Create a new player (Root or Host during invite). Generates a 128-bit Base64URL `secret_token`.
* `POST /api/players/{id}/rotate-token` — Generates a new `secret_token` (Root only).

### 2.2 Game Management Endpoints (JSON)
* `POST /api/games` — Create a new game (caller becomes Host and Painter).
* `PATCH /api/games/{id}` — Update title or transfer `host_player_id` (Host/Root).
* `DELETE /api/games/{id}` — Delete game and cascade actions/frames (Host/Root).
* `POST /api/games/{id}/invite` — Accepts `{ username, role, createIfMissing }`. Adds membership; if `createIfMissing` is true and username doesn't exist, creates the player and returns their new `secret_token`.

### 2.3 Drawing, Locking & Binary Sync Endpoints
* `GET /api/games/{id}/meta` — Returns JSON metadata: `revision`, `last_undo_rev`, `frames[]`, and current lock status (`openFrame`).
* `GET /api/games/{id}/actions?after_seq=<n>&client_rev=<r>` — Binary endpoint (`application/octet-stream`, compressed via `CompressionLayer`).
  * **Header:** `[revision: u32][truncate_to: u32]` (`0xFFFFFFFF` if no truncation needed).
  * **Undo/Reopen Sync:** If `client_rev < last_undo_rev`, the server sets `truncate_to = last_finished_frame_end_seq` and streams only the current open frame's actions so the client cleanly replaces its stale tail.
  * **Body:** Repeated records of `[seq: u32][kind: u8][payload_len: u32][payload bytes...]`.
* `POST /api/games/{id}/frames/start` — Verifies no frame has `is_open = 1`. Creates a new open frame owned by the caller (or returns `409 Conflict`).
* `POST /api/games/{id}/actions` — Accepts raw binary body (`[kind: u8][payload...]`). Verifies caller owns the open frame.
  * *Smart Erase:* If `kind == 1` and `target_seq` equals the most recent `seq` in the open frame, pops it as an undo instead of appending.
  * Otherwise appends the action, increments `end_seq` and `revision`, and updates `updated_at`.
* `POST /api/games/{id}/undo` — Verifies caller owns the open frame and `end_seq` is past the previous frame's end. Deletes the tail row, increments `revision`, and sets `last_undo_rev = revision`. If the open frame now has 0 actions, deletes the open frame and releases the lock.
* `POST /api/games/{id}/frames/finish` — Verifies caller owns the open frame. Saves `{ cam_x, cam_y, cam_zoom }`, sets `is_open = 0`, increments `revision`.
* `POST /api/games/{id}/frames/reopen` — Allowed for the latest frame's author or Host if no newer frame exists. Sets `is_open = 1`, increments `revision`, sets `last_undo_rev = revision`.
* `POST /api/games/{id}/frames/force-finish` — Host/Root only. Forces `is_open = 0` on an abandoned frame.

---

## Phase 3: Frontend Core — Infinite Canvas & Binary Codec (`rsbuild` + TypeScript)

Build the canvas engine and binary codec as standalone TypeScript modules before wiring up the network.

1. **Binary Stroke Codec (`DataView`)**
   * `encodeStroke(stroke): Uint8Array` and `decodeActionsStream(buffer): { revision, truncateTo, actions }`.
   * Handle large single-frame mouse jumps by inserting intermediate points if `dx` or `dy` exceeds `i16` range.
   * Compute bounding boxes `[minX, minY, maxX, maxY]` on decode for fast culling and hit-testing (no need to store bounding boxes in SQLite).

2. **Camera & Coordinate Transforms**
   * Maintain `camera = { x, y, zoom }`.
   * Implement `screenToWorld(sx, sy)` and `worldToScreen(wx, wy)`.
   * Apply transforms via `ctx.setTransform(zoom, 0, 0, zoom, -x * zoom + width/2, -y * zoom + height/2)`.

3. **Unified Input Handling (Pointer Events)**
   * Track active pointers in a `Map<pointerId, Point>`.
   * **Touch:** 1 finger draws/erases; 2 fingers pan & pinch-zoom (canceling any accidental micro-stroke).
   * **Desktop:** Left-click draws/erases; `Space` + drag or middle/right-click pans; `wheel` zooms toward the cursor.

4. **Pen & Stroke Simplification**
   * **Dynamic Pen:** Map pointer velocity smoothly to `width_scale` (`0–255`).
   * **Simplification:** On `pointerup`, run Ramer-Douglas-Peucker simplification (tolerance scaled by `1 / zoom`) to reduce point count by 60–80% before binary encoding.

5. **Eraser Hit-Testing & Render Loop**
   * Maintain a `Set<number>` of erased `seq` values for the active playback position.
   * Viewport-cull strokes using their computed bounding boxes before rendering.
   * Eraser iterates visible strokes in reverse order, testing bounding box intersection followed by point-to-segment distance.

---

## Phase 4: Frontend Game Flow, Sync & UI

1. **URL Routing & Auto-Open**
   * Read `const token = window.location.search.slice(1)` on load.
   * Call `GET /api/me`. If `games.length === 1 && games[0].role === 'painter'`, jump straight into the game canvas. Otherwise render the **Player Folder** list.
   * Always keep a corner escape-hatch button to return to the Player Folder / Host Settings.

2. **Toolbar & Camera Mode (2-Step Finish)**
   * Minimal floating bar: Pen Type, Color, Size, Eraser, Undo (`Ctrl+Z`), Redo (client-side stack), and **"Finish Drawing"**.
   * Clicking **"Finish Drawing"** enters **Camera Mode** (disables drawing, shows viewfinder overlay, swaps toolbar to **"Take Picture"** and **"Back to Drawing"**).
   * Clicking **"Take Picture"** sends `POST /frames/finish` with the current camera coordinates.

3. **Real-Time Sync & Error Handling**
   * **Write Path:** Send binary actions immediately on `pointerup`. If a request fails or exceeds a 5–20s timeout, show a persistent warning banner: *"Connection issue — your latest changes may not be saved."*
   * **Read Path (Polling):** When `document.visibilityState === 'visible'`, poll `/meta` and `/actions?after_seq=...&client_rev=...` every 3–5 seconds.
   * If `truncateTo !== 0xFFFFFFFF`, slice local actions back to `truncateTo` and append the fresh open frame actions.
   * Show `"<Username> is drawing... (last update 2m ago)"` when another player holds the lock.

---

## Phase 5: Playback & Mural / Comic View

1. **Frame Stepper & Animation**
   * Bottom control bar: `< Prev`, `Frame X / N`, `Next >`, and `Play / Pause`.
   * Disable painter tools whenever `viewingFrameIndex < frames.length - 1`.
   * **Animated Jump:** Smoothly interpolate the camera between frame viewports while stepping through intervening `actions` on `requestAnimationFrame`.

2. **Mural / Comic View**
   * Toggleable grid view showing all finalized frames.
   * **Client-Side Incremental Rasterization:** Render Frame 0 onto a shared offscreen `<canvas>`, snapshot it, apply Frame 1's incremental actions, snapshot it, and repeat. Clicking any frame jumps directly to it.

---

## Phase 6: Host/Root Tools & Deployment

1. **Host Settings Modal**
   * Invite player by username + role (`painter`/`spectator`), with inline "Create & Copy Link" if the username doesn't exist.
   * Manage player roles, "Force Finish Current Turn", Transfer Host, and Delete Game.

2. **Root Panel**
   * Visible only when `me.is_root === true`: manage all players/games and rotate leaked `secret_token`s.

3. **Deployment**
   * **Frontend:** Build with `rsbuild build` and deploy static assets to the `gh-pages` branch of `otcova.github.io/outdraw`.
   * **Backend:** Compile release binary (`cargo build --release`) and deploy to a lightweight host (Fly.io, Render, or VPS + Caddy for automatic HTTPS) with a persistent volume for the SQLite file and CORS restricted to `https://otcova.github.io`.
   * **Bootstrap:** Add a one-time CLI flag (e.g., `--init-root <username>`) to seed the initial Root player and print your secret Root URL.