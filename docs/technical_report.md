# Outdraw Technical Report

> **Current implementation update (post-backlog).** Several details in the historical sections below are superseded by the current code and `AGENTS.md`:
>
> - **Schema v2 (`PRAGMA user_version = 2`):** clean v1 baseline migrated in place to allow stroke action kind `3`; `players.token_hash`, `truncations`, `actions.group_id`, and truncation watermark columns are in the baseline; read-only reader pool + single writer; ETag support on `/actions`.
> - **Tokens & realtime:** player tokens are SHA-256 hashed and returned only once on creation/rotation; URLs use `/#<token>` with legacy `?` rewrite in the client. WebSockets authenticate with single-use 30s tickets from `POST /api/ws-ticket` / `POST /api/shares/{token}/ws-ticket`; events are scoped by game/player, revisioned, heartbeated, capped, and cancel sockets on token rotation.
> - **Actions:** stroke kind `2` adds zoom-aware `delta_exp: i8` (`2^delta_exp`, clamp `[-24, 8]`); stroke kind `3` carries an `f32` base width for extreme stroke sizes; batch action endpoint commits selection transforms atomically with `group_id`; undo records precise truncations and group undo removes all batch rows.
> - **Backend safety/ops:** compact binary validation (pen/base width/finite origin/target exists-stroke), auth before payload parsing, open-frame removal/demotion conflicts, spectator-host reopen protection, empty force-finish deletion, per-token/list secrecy, scoped CORS from `CORS_ORIGINS`, 16KB/512KB/1MB body limits, rate limiting, sanitized DB errors, tracing, graceful shutdown, deep `/health`, root `/api/admin/status`.
> - **Backups:** 3-slot compressed gzip rotation (`latest`/`mid`/`old`, 5-day maturity) plus untouched `pre-migration`, `VACUUM INTO` + `quick_check` + atomic 0600 writes, daily `PRAGMA optimize`/`wal_checkpoint(PASSIVE)`.
> - **Frontend:** lazy IntersectionObserver mural with culling and a download panel (single/all-individual/comic, PNG/JPG/WebP/SVG, preview); cached Path2D/sampled engine with static layer and tiled dot grid; coalesced pointer input, palm rejection, coarse selection handles, vector-first eyedropper sampled at most once per animation frame without `willReadFrequently`; zoom range `1e-6..1e6` and stroke size `1e-6..1e6`; shaped loading transition with delayed status text; in-memory idempotent outbox with retries/Retry-Discard banner and serialized smart erase; reconnect/backoff/visibility resync; modal accessibility/focus traps, history views, beforeunload guard, reduced-motion playback, fit drawing in the finish toolbar (`F`/`0`); modular docs/archive layout.
> - **Deployment:** `ops/` is parameterized via `OUTDRAW_DOMAIN`, `OUTDRAW_FRONTEND_URL`, `OUTDRAW_SSH_HOST`, and `PUBLIC_API_URL`; systemd/Caddy hardened with security headers.
>
> Where this note conflicts with older prose below, this note and `AGENTS.md` are authoritative.

**Status:** current implementation  
**Last updated:** 2026-12-22  
**Scope:** backend, data model, protocol, frontend runtime, deployment, testing, and operational limits. Visual design and component-level UI styling are intentionally out of scope.

---

## Contents

1. [Executive summary](#1-executive-summary)
2. [System architecture](#2-system-architecture)
3. [Repository and build layout](#3-repository-and-build-layout)
4. [Database model](#4-database-model)
5. [Identity, authentication, and authorization](#5-identity-authentication-and-authorization)
6. [HTTP API](#6-http-api)
7. [Binary drawing protocol](#7-binary-drawing-protocol)
8. [Frames, undo, camera crops, and playback](#8-frames-undo-camera-crops-and-playback)
9. [Realtime notification model](#9-realtime-notification-model)
10. [Frontend architecture](#10-frontend-architecture)
11. [Deployment and operations](#11-deployment-and-operations)
12. [Testing and verification](#12-testing-and-verification)
13. [Security considerations](#13-security-considerations)
14. [Known limitations and future work](#14-known-limitations-and-future-work)
15. [Appendix A: constants and defaults](#appendix-a-constants-and-defaults)
16. [Appendix B: error codes](#appendix-b-error-codes)

---

## 1. Executive summary

Outdraw is a single-page collaborative turn-based vector drawing application. The backend is a Rust service built on `axum`, `tokio`, and `rusqlite`; it stores players, games, memberships, frames, and compact binary actions in SQLite. The frontend is vanilla TypeScript and HTML5 Canvas, bundled by `rsbuild`.

The key design choices are:

- **Capability URLs instead of accounts.** Every player has a 22-character Base64URL secret token in `/#<token>`. A separate 22-character share token provides read-only spectator access. There are no passwords, cookies, or login sessions.
- **One open drawing at a time per game.** A frame acts as the turn lock. Only its author, or a host/root acting through an explicit administrative flow, can write to it.
- **Binary action storage and transfer.** Strokes and erases are stored as compact SQLite `BLOB`s, not JSON and not per-point rows. The `/actions` endpoint returns a binary stream.
- **Optimistic client writes with server reconciliation.** The client applies strokes locally, queues writes in a FIFO outbox, and reconciles against the server's sequence numbers and revision counters.
- **Realtime notifications only.** A WebSocket tells clients that metadata changed; actual data is fetched through REST. Polling is not used.
- **Exact saved camera crops.** Finished frames store the viewfinder center and crop size in world coordinates, allowing the mural and replay views to reconstruct the framed region across different viewport aspect ratios.
- **No offline drawing and no server thumbnails.** The server stores actions only. The mural is rasterized client-side from the same action history.
- **Static frontend deployment.** The frontend can be deployed to GitHub Pages at `/outdraw/`; the backend is a separate HTTPS service with a persistent SQLite volume.

The application is intentionally small enough to run as one backend process and one SQLite file. The design supports multiple browser tabs and concurrent users through serialized SQLite transactions and broadcast notifications, but it is not designed for horizontal scaling of the backend without replacing the in-memory event bus and database access model.

---

## 2. System architecture

### 2.1 Runtime topology

```text
                         HTTPS / WSS
┌────────────────────────┐        ┌──────────────────────────────────┐
│ Browser                │        │ Outdraw backend (one process)    │
│                        │        │                                  │
│  Vanilla TS SPA        │ REST   │  axum router                     │
│  Canvas 2D             │───────▶│    ├─ auth / JSON routes         │
│  Fetch + AbortController│       │    ├─ binary action routes       │
│  One WebSocket per tab │◀──────▶│    └─ WebSocket notification hub │
│  localStorage prefs    │  WS    │                                  │
└────────────────────────┘        │  AppState                        │
                                  │    ├─ Arc<Mutex<Connection>>     │
                                  │    └─ broadcast::Sender<String>  │
                                  └────────────────┬─────────────────┘
                                                   │
                                                   ▼
                                      SQLite database (WAL mode)
                                      players / games / memberships
                                      frames / actions
```

### 2.2 Backend characteristics

- HTTP framework: `axum` 0.8 with WebSocket support.
- Runtime: `tokio` with a full feature set.
- Database: `rusqlite` 0.32 with bundled SQLite.
- Middleware: `tower-http` CORS and gzip/zstd/brotli compression.
- Shared state: one `rusqlite::Connection` behind `Arc<std::sync::Mutex<_>>` and a Tokio broadcast channel for notifications.
- Serialization: JSON for metadata/control routes; raw binary for drawing actions and action streams.
- Tokens: 16 random bytes encoded with Base64URL without padding, producing 22 characters.

### 2.3 Frontend characteristics

- Vanilla TypeScript compiled by `rsbuild`; no UI framework and no canvas abstraction library.
- One HTML entry point, `frontend/src/main.ts`.
- REST wrapper with a 10-second abort timeout and normalized user-facing errors.
- One reconnecting WebSocket per open view/tab for change notifications.
- Canvas rendering with device-pixel-ratio scaling, camera transforms, viewport culling, and a dynamic dot grid.
- UI preferences only in `localStorage`; drawings are never queued locally for offline use.

---

## 3. Repository and build layout

```text
outdraw/
├── backend/
│   ├── Cargo.toml
│   ├── src/
│   │   ├── main.rs          CLI parsing, database open, server startup
│   │   ├── lib.rs           AppState, CORS/compression, root bootstrap
│   │   ├── backup.rs        VACUUM INTO snapshots and tiered retention
│   │   ├── auth.rs          token generation and Bearer authentication
│   │   ├── binary.rs        payload validation and action stream framing
│   │   ├── db.rs            schema and idempotent migrations
│   │   ├── error.rs         ApiError and JSON error conversion
│   │   ├── models.rs        request/response structs
│   │   └── routes/
│   │       ├── mod.rs       route table
│   │       ├── players.rs   player/folder APIs
│   │       ├── games.rs     game/membership APIs
│   │       ├── drawing.rs   frames/actions/undo/meta/share APIs
│   │       └── ws.rs        WebSocket endpoint
│   └── tests/api.rs         backend integration tests
├── frontend/
│   ├── index.html
│   ├── rsbuild.config.ts
│   ├── package.json
│   ├── public/favicon.svg
│   ├── src/
│   │   ├── main.ts          token/share routing and view lifecycle
│   │   ├── api.ts           typed REST client and share mode
│   │   ├── realtime.ts      reconnecting WebSocket client
│   │   ├── binary.ts        stroke/action codec
│   │   ├── types.ts         shared domain interfaces
│   │   ├── canvas/
│   │   │   ├── engine.ts    canvas, camera, rendering, hit/color sampling
│   │   │   ├── input.ts     Pointer Events, drawing, pan, pinch, wheel
│   │   │   ├── camera.ts    saved-crop contain fit
│   │   │   ├── simplify.ts  RDP simplification and width mapping
│   │   │   └── hitTest.ts   exact segment/rectangle geometry
│   │   └── ui/              folder/game/settings/mural controllers
│   └── tests/binary.test.mjs
├── ops/
│   ├── outdraw.service      systemd unit
│   ├── Caddyfile            reverse-proxy template
│   ├── outdraw.env.example  runtime environment template
│   ├── setup.sh             one-time remote bootstrap
│   ├── deploy.sh            cross-compile, upload, atomic swap, health check
│   └── deploy-frontend.sh   local build + gh-pages single-commit publish
├── docs/
├── AGENTS.md
└── README.md
```

### 3.1 Backend build and run

```bash
cd backend
cargo test
cargo build --release
cargo run -- --db draw.db --init-root admin   # create/promote root and print token
cargo run -- --db draw.db --port 8080
```

CLI flags:

- `--port <port>`: listen port, default `8080`.
- `--bind <ip>`: listen address, default `0.0.0.0`; production uses loopback behind Caddy.
- `--db <path>`: SQLite path, default `draw.db`.
- `--backup-dir <path>`: enable in-process SQLite backups; disabled by default.
- `--init-root <username>`: create or promote a root player, print its token and URLs, then exit.
- `--help` / `-h`: usage.
- `PORT`, `BIND_ADDR`, `DB_PATH`, and `BACKUP_DIR` environment variables are used only when the corresponding flag is absent.

The server binds `<bind>:<port>` and prints the listening address.

### 3.2 Frontend build and run

```bash
cd frontend
npm install
npm run dev
npm run typecheck
npm test
npm run build
```

`PUBLIC_API_URL` is injected at build time through `rsbuild.config.ts`; it defaults to `http://localhost:8080`. `assetPrefix` is `./`, so generated HTML uses relative asset URLs. This is compatible with local hosting, a project GitHub Pages path, and a custom domain.

---

## 4. Database model

### 4.1 SQLite configuration

`db::open` enables:

```sql
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 5000;
```

WAL permits readers and a writer to coexist at the SQLite level, but the backend serializes all access through one `Mutex<Connection>`. Writes that change drawing state use `BEGIN IMMEDIATE` transactions (`TransactionBehavior::Immediate`) to take the write lock up front and avoid late upgrade failures.

### 4.2 Tables

#### `players`

| Column | Type | Notes |
|---|---|---|
| `id` | INTEGER PK AUTOINCREMENT | internal player id |
| `username` | TEXT NOT NULL UNIQUE | display name; conflicts return `409` |
| `secret_token` | TEXT NOT NULL UNIQUE | 22-char capability token |
| `is_root` | INTEGER NOT NULL DEFAULT 0 | global administrator flag |
| `created_by_game_id` | INTEGER NULL REFERENCES games(id) ON DELETE SET NULL | marks players created by an invite; used for cleanup |

#### `games`

| Column | Type | Notes |
|---|---|---|
| `id` | INTEGER PK AUTOINCREMENT | internal game id |
| `title` | TEXT NOT NULL | non-empty after trimming |
| `host_player_id` | INTEGER NOT NULL REFERENCES players(id) | host role is independent of painting role |
| `revision` | INTEGER NOT NULL DEFAULT 0 | timeline revision used for synchronization |
| `last_undo_rev` | INTEGER NOT NULL DEFAULT 0 | latest revision at which an undo-like operation occurred |
| `show_erased_strokes` | INTEGER NOT NULL DEFAULT 0 | host-controlled animation option |
| `share_token` | TEXT UNIQUE | read-only spectator capability token |
| `created_at` | INTEGER NOT NULL | Unix seconds |

#### `game_memberships`

| Column | Type | Notes |
|---|---|---|
| `game_id` | INTEGER NOT NULL REFERENCES games(id) ON DELETE CASCADE | composite primary key |
| `player_id` | INTEGER NOT NULL REFERENCES players(id) ON DELETE CASCADE | composite primary key |
| `role` | TEXT NOT NULL CHECK IN ('painter','spectator') | drawing permission |
| `status` | TEXT NOT NULL DEFAULT 'accepted' CHECK IN ('invited','accepted') | pending invitations are visible but cannot enter the game |

The host does not need a separate membership row to be recognized as host, but game creation inserts the creator as an accepted painter. Host and painter/spectator roles are orthogonal: a host can set their own membership to spectator and still perform host actions.

#### `frames`

| Column | Type | Notes |
|---|---|---|
| `game_id` | INTEGER NOT NULL REFERENCES games(id) ON DELETE CASCADE | composite primary key |
| `frame_index` | INTEGER NOT NULL | zero-based, increasing per game |
| `author_id` | INTEGER NOT NULL REFERENCES players(id) | owner of the open turn |
| `end_seq` | INTEGER NOT NULL | inclusive last action sequence in this frame |
| `is_open` | INTEGER NOT NULL CHECK IN (0,1) | one open frame at a time by application invariant |
| `cam_x`, `cam_y` | REAL NOT NULL DEFAULT 0 | world center of the saved viewfinder |
| `cam_zoom` | REAL NOT NULL DEFAULT 1 | saved camera zoom |
| `cam_w`, `cam_h` | REAL NOT NULL DEFAULT 0 | saved viewfinder world width/height |
| `started_at` | INTEGER NOT NULL DEFAULT 0 | Unix seconds when the current drawing began |
| `updated_at` | INTEGER NOT NULL | Unix seconds of last change |

The primary key is `(game_id, frame_index)`. SQLite does not enforce "at most one open frame" with a unique partial index; the route layer maintains that invariant.

#### `actions`

| Column | Type | Notes |
|---|---|---|
| `game_id` | INTEGER NOT NULL REFERENCES games(id) ON DELETE CASCADE | part of primary key |
| `seq` | INTEGER NOT NULL | game-wide action sequence, zero-based |
| `player_id` | INTEGER NOT NULL REFERENCES players(id) | author of the action |
| `kind` | INTEGER NOT NULL CHECK IN (0,1,2,3) | `0` stroke, `1` erase, `2` zoom-aware stroke, `3` wide stroke |
| `payload` | BLOB NOT NULL | compact binary payload without kind byte |

The table is `WITHOUT ROWID` with primary key `(game_id, seq)`. Sequence numbers are per game, not per frame. A frame's `end_seq` is the sequence of the last visible/recorded action in that frame; a new frame starts with `end_seq` equal to the previous frame's last sequence, or `-1` if there is no previous frame.

### 4.3 Migrations

The database layer uses idempotent schema creation plus column-existence checks rather than a version table. Existing databases are upgraded in place:

- Add `frames.started_at`, backfilled from `updated_at`.
- Add `games.show_erased_strokes`.
- Add `game_memberships.status`, defaulting existing memberships to accepted.
- Add `players.created_by_game_id`.
- Add `games.share_token`, generate tokens for existing games, and create a unique index.
- Add `frames.cam_w` and `frames.cam_h`.

Because the checks are based on `pragma_table_info`, they are safe to run repeatedly. There is no destructive migration and no explicit schema version marker.

### 4.4 Entity relationships

```text
players 1 ───< game_memberships >─── 1 games
  │                                      │
  │ 1                                    │ 1
  ├────────────< frames >────────────────┤
  │                                      │
  └────────────< actions >───────────────┘
```

`players.created_by_game_id` is a soft ownership marker for invite-created accounts, not a membership relation.

---

## 5. Identity, authentication, and authorization

### 5.1 Tokens

`generate_token()` produces:

1. 16 random bytes from `rand::thread_rng`.
2. Base64URL encoding without padding.
3. A 22-character string (128 bits of entropy).

Two kinds of tokens exist:

- **Player token:** stored in `players.secret_token`; authorizes player APIs and WebSocket connections.
- **Game share token:** stored in `games.share_token`; authorizes public read-only meta/actions and a spectator WebSocket.

The frontend expects the token in the URL query string: `/#<token>`. The root bootstrap command prints both a local URL and the GitHub Pages URL.

### 5.2 Bearer authentication

Player routes require:

```http
Authorization: Bearer <player-token>
```

`auth::authenticate`:

- Extracts the `Authorization` header.
- Accepts `Bearer` or `bearer` prefix.
- Trims the token.
- Looks up the player by `secret_token`.
- Returns `id`, `username`, and `is_root`.

Missing or unknown tokens produce `401` with `error: "unauthorized"`. The WebSocket endpoint accepts the token in the query string because browser WebSocket clients cannot set arbitrary Authorization headers.

### 5.3 Permission model

| Capability | Painter | Spectator | Host | Root | Share viewer |
|---|---:|---:|---:|---:|---:|
| View game meta/actions | yes | yes | yes | yes | yes |
| Start/continue own open frame | yes | no | if painter | yes (own frame) | no |
| Post strokes/erases | own open frame | no | if own open frame | if own open frame | no |
| Undo own open frame | own open frame | no | if own open frame | if own open frame | no |
| Finish own open frame | own open frame | no | if own open frame | if own open frame | no |
| Reopen latest finished frame | if latest author | if latest author | yes | yes | no |
| Force-finish another open frame | no | no | yes | yes | no |
| Invite/remove/change host/delete | no | no | yes | yes | no |
| Change roles, title, share token | no | no | yes | yes | no |
| Create/list players/games globally | no | no | no | yes | no |
| Rotate own token | yes | yes | yes | yes | no |

Important details:

- `require_member` allows accepted members and lets root access any game; root without a membership is treated as a spectator for role reporting.
- `require_painter` bypasses the painter check for root.
- The host is identified from `games.host_player_id`, not from membership role.
- Share endpoints do not call authentication and expose only read-only metadata/actions.
- The frontend share mode never offers write controls or settings, but security is enforced by the backend.

### 5.4 Player lifecycle

- Root can create players (`POST /api/players`) and list all players, including their secret tokens.
- Any authenticated player can call `GET /api/me`, which returns accepted games and pending invitations.
- A player can rename themselves; root can rename any player. Duplicate usernames return `409 username_exists`.
- A player can rotate their own token; root can rotate any token. Rotation invalidates old links immediately.
- Inviting a username that does not exist with `create_if_missing: true` creates a player with `created_by_game_id` set and returns the new token once. Created players are accepted immediately.
- Inviting an existing player creates an `invited` membership unless they are already accepted or are the host. Invitees can accept or decline from the folder.
- Removing a membership or deleting a game may delete a game-created player if all of the following hold: the player is not root, has no actions, has no frames, and has no remaining memberships. This frees the username for reuse.

---

## 6. HTTP API

### 6.1 Conventions

- Base URL is the backend origin.
- JSON requests and responses use `Content-Type: application/json` unless noted.
- Player routes require `Authorization: Bearer <token>`.
- Share routes use the share token in the path and require no Authorization header.
- Error responses are JSON:

```json
{ "error": "machine_readable_code", "message": "optional human-readable text" }
```

- CORS is restricted to:
  - `configured via CORS_ORIGINS`
  - `http://localhost:*`
  - `http://127.0.0.1:*`
  - `http://localhost` and `http://127.0.0.1`
  - `removed (no hardcoded LAN origins)`
- Allowed methods: `GET`, `POST`, `PATCH`, `DELETE`, `OPTIONS`.
- Allowed request headers: `Authorization`, `Content-Type`, `Accept`.
- Responses are compressed by `tower-http` when the client supports it.

### 6.2 Endpoint table

#### Health and identity

| Method | Path | Auth | Behavior |
|---|---|---|---|
| GET | `/health` | none | Returns `ok` as plain text. |
| GET | `/api/me` | player | Player profile, accepted games, pending invitations. |
| GET | `/api/players` | root | All players, including secret tokens. |
| POST | `/api/players` | root | Create player (`username`, optional `is_root`). |
| PATCH | `/api/players/{id}` | self/root | Rename player (`username`). |
| POST | `/api/players/{id}/rotate-token` | self/root | Rotate secret token and return it. |

#### Games and memberships

| Method | Path | Auth | Behavior |
|---|---|---|---|
| POST | `/api/games` | player | Create game; creator becomes accepted painter and host; creates share token. |
| GET | `/api/games` | root | List all games with host/frame counts/timestamps. |
| PATCH | `/api/games/{id}` | host/root | Update title, host, `show_erased_strokes`, and/or rotate share token. |
| DELETE | `/api/games/{id}` | host/root | Delete game and clean up qualifying invite-created players. |
| POST | `/api/games/{id}/invite` | host/root | Invite existing or create missing player; body includes `username`, `role`, `create_if_missing`. |
| POST | `/api/games/{id}/invitations/accept` | invited player | Accept own pending invitation. |
| POST | `/api/games/{id}/invitations/decline` | invited player | Decline and remove own pending invitation. |
| DELETE | `/api/games/{id}/members/{player_id}` | host/root | Remove member; cannot remove current host; may delete unused game-created player. |

#### Drawing and frames

| Method | Path | Auth | Behavior |
|---|---|---|---|
| GET | `/api/games/{id}/meta` | accepted member/root | Game metadata, members, frames, revision, share token. |
| GET | `/api/games/{id}/actions?after_seq=&client_rev=` | accepted member/root | Binary action stream. |
| POST | `/api/games/{id}/actions` | painter/root | Append stroke or erase; body is binary. |
| POST | `/api/games/{id}/undo` | painter/root | Pop the last action from the open frame. |
| POST | `/api/games/{id}/frames/start` | painter/root | Start or resume the current open frame. |
| POST | `/api/games/{id}/frames/finish` | author painter/root | Finish own open frame with camera crop. |
| POST | `/api/games/{id}/frames/reopen` | latest author/host/root | Reopen the latest finished frame. |
| POST | `/api/games/{id}/frames/force-finish` | host/root | Finish another player's open frame, optionally with camera crop. |

#### Public share routes

| Method | Path | Auth | Behavior |
|---|---|---|---|
| GET | `/api/shares/{share_token}/meta` | none | Read-only game metadata, members, frames. |
| GET | `/api/shares/{share_token}/actions?after_seq=&client_rev=` | none | Read-only binary action stream. |

#### WebSocket

| Protocol | Path | Auth | Behavior |
|---|---|---|---|
| WS | `/api/ws?token=<player-or-share-token>` | token query | Subscribe to broadcast change notifications. |

### 6.3 Metadata shape

`GET /meta` and `GET /api/shares/{token}/meta` return a `MetaResp` containing:

- `id`, `title`
- `role` (`painter` or `spectator` for the requesting context)
- `is_host`
- `revision`, `last_undo_rev`
- `show_erased_strokes`
- `share_token`
- `members`: id, username, role, `is_host`, status
- `frames`: frame index, author id/username, `end_seq`, `is_open`, camera center/zoom/crop, `started_at`, `updated_at`

For a share request, `role` is always `spectator` and `is_host` is `false`.

### 6.4 Game metadata updates

`PATCH /api/games/{id}` accepts a partial object:

```json
{
  "title": "New title",
  "host_player_id": 12,
  "show_erased_strokes": true,
  "rotate_share_token": true
}
```

The route loads the game with host/root authorization, applies each provided field in one immediate transaction, and notifies the game. Title and other metadata changes do not increment `revision`; the notification causes clients to reload metadata. Drawing/frame mutations do increment `revision`.

### 6.5 Invitation behavior

- Role must be exactly `painter` or `spectator`.
- Username is trimmed and must be non-empty.
- If `create_if_missing` is false and the user does not exist, the route returns `404 user_not_found`.
- A newly created player is `accepted` and its secret token is returned in the invite response.
- An existing player who is already accepted remains accepted; an existing non-host player otherwise gets `invited`.
- The host is always accepted.
- The invite response is `201` when a player was created and `200` otherwise.
- Pending invitees cannot load game metadata because `require_member` only accepts `status = 'accepted'`.

---

## 7. Binary drawing protocol

### 7.1 Action request body

`POST /api/games/{id}/actions` uses `Content-Type: application/octet-stream` and sends:

```text
[0]      kind: u8 (0 = stroke, 1 = erase)
[1..]    payload
```

The backend validates the payload before taking a database transaction. It requires an open frame owned by the requesting painter (or root) and then either appends the action or applies smart-erase behavior.

### 7.2 Stroke payload

A stroke payload (without the leading kind byte) is:

| Offset | Size | Type | Meaning |
|---:|---:|---|---|
| 0 | 4 | `u8[4]` | RGBA color |
| 4 | 1 | `u8` | pen type (`0` static width, `1` legacy variable width) |
| 5 | 2 | `u16 LE` | base width multiplied by 10 |
| 7 | 2 | `u16 LE` | point count `N` |
| 9 | 4 | `f32 LE` | first point x |
| 13 | 4 | `f32 LE` | first point y |
| 17 | 1 | `u8` | first point width scale (`128` = 1.0x) |
| 18 | `5*(N-1)` | repeated | `dx i16 LE`, `dy i16 LE`, `widthScale u8` |

The total payload length must be exactly:

```text
18 + 5 * (N - 1)
```

`N` must be at least 1. Delta coordinates are quantized to quarter world units: the frontend multiplies each delta by 4, rounds to `i16`, and the decoder divides by 4. A single-point stroke is therefore 18 bytes.

#### Overflow handling

The frontend encoder subdivides large jumps before quantizing:

- It computes the largest absolute delta for a segment.
- It inserts `ceil(maxAbs / 4000)` evenly spaced intermediate points.
- It quantizes each substep to quarter units and clamps to `[-32768, 32767]`.
- It caps the encoded point count at 65,535 total points (`65534` deltas).

This prevents large pointer movements from overflowing the `i16` delta fields.

#### Width and pen semantics

- `baseWidth` is stored in tenths of a world unit in a `u16`.
- `widthScale` is an unsigned 8-bit multiplier where `128` means 1.0x.
- Static-width strokes use `penType = 0` and a width scale of `128`.
- Legacy dynamic-width strokes use `penType = 1`. The renderer densely samples a Catmull-Rom-derived path and draws round-capped capsule segments with interpolated width. New UI strokes are static width.

### 7.3 Erase payload

An erase payload is exactly 4 bytes:

```text
[0..4] target_seq: u32 LE
```

The target is a game-wide action sequence. Erasing is represented as an appended action rather than deleting the stroke row. During replay, an erase action removes the stroke with the matching sequence from the visible map.

### 7.4 Smart erase

When a painter erases the latest action of the current open frame, the backend treats it as an undo-like pop instead of appending an erase:

Conditions:

```text
kind == 1
target_seq == open_frame.end_seq
target_seq > previous_frame.end_seq
```

Response:

```json
{
  "action": "popped",
  "seq": 42,
  "revision": 17,
  "frame_deleted": false
}
```

This keeps the common "erase the last mark" case compact. Erasing an older stroke appends a normal erase action with the next sequence number.

### 7.5 Action stream response

`GET /actions` returns `application/octet-stream`:

```text
Header (8 bytes):
  [0..4] revision: u32 LE
  [4..8] truncate_to: u32 LE

Each record:
  [0..4] seq: u32 LE
  [4]    kind: u8
  [5..9] payload_len: u32 LE
  [9..]  payload bytes
```

`truncate_to` is either:

- `0xFFFFFFFF`: normal incremental response; client should keep existing actions and append records after `after_seq`.
- A sequence number: the client must discard actions at or above this point and rebuild from the returned records. This occurs when the client's `client_rev` is older than `games.last_undo_rev`.

In the stale-client case, the server chooses the last finished frame's `end_seq + 1` as the cut point (or `0` when there is no finished frame), and starts returning records from that sequence.

### 7.6 Client reconciliation

The frontend maintains a dense `actions` array indexed by sequence. On a normal stream:

- If `truncate_to` is not `0xFFFFFFFF`, it removes actions at or above the cut and clears redo history.
- It replaces existing records with matching sequences or appends the next contiguous sequence.
- If it sees a gap, it aborts the incremental apply and requests a full reload with `after_seq=0` and the current revision.

The client also detects a gap when `truncate_to` is greater than the local action count or when the first returned sequence is greater than the expected base length. A full reload replaces the local action array, re-derives colors, and continues.

---

## 8. Frames, undo, camera crops, and playback

### 8.1 Frame lifecycle

```text
no open frame
    │
    │ POST /frames/start (painter/root)
    ▼
open frame owned by player
    │  POST /actions (strokes/erases)
    │  POST /undo (pop last action)
    │  empty frame can be auto-deleted
    │
    │ POST /frames/finish (author) or force-finish (host/root)
    ▼
finished frame with saved camera crop
    │
    │ POST /frames/reopen (latest author/host/root)
    ▼
open frame (possibly claimed by host/root)
```

`POST /frames/start` behavior:

- If another player owns an open frame: `409 frame_locked`.
- If the caller owns the open frame: `200` with `already_open: true` and current revision.
- If no frame is open: create the next frame index, set `end_seq` to the previous frame's end sequence (or `-1`), set `is_open = 1`, set `started_at`/`updated_at`, and increment `revision`.

The frontend defers calling `startFrame` until the pointer has actually moved. This avoids empty open frames from taps or from two-finger gestures. If a gesture is canceled or ends empty, the client calls finish; the backend detects `end_seq == previous_end` and deletes the frame, releasing the lock.

### 8.2 Undo and redo

- **Undo** is server-authoritative. `POST /undo` deletes the action at `open_frame.end_seq`, decrements `end_seq`, and either updates the frame or deletes it if it becomes empty. It increments `revision` and sets `last_undo_rev` to the new revision.
- **Redo** is client-side only. The frontend keeps a stack of popped actions. Redo starts/reuses the open frame and reposts the original kind/payload; the server assigns a new sequence. Redo history is cleared by new drawing actions.
- The client optimistically pops the last action before the undo request. If the request fails, it restores the action.
- Undo of an empty open frame deletes it and releases the lock.
- Holding the undo/redo controls repeats the action through a pointer-repeat timer; each repeated operation still respects the pending-write and capability guards.

### 8.3 Reopen and host authorship

`POST /frames/reopen`:

- Requires accepted membership.
- Requires the latest frame to be finished.
- Allows the latest frame's author, the host, or root.
- Sets `is_open = 1`, updates `started_at`/`updated_at`, and increments `revision`/`last_undo_rev`.
- If the actor is host/root but not the original author, the frame's `author_id` is changed to the actor. This lets the host actually draw and finish the reopened frame. The frontend updates its local metadata immediately after the response.

### 8.4 Camera crop semantics

When finishing a frame, the frontend computes the viewfinder rectangle in CSS pixels and converts it to world space:

```text
world_center_x = camera.x + (viewfinder_center_sx - viewport_width / 2) / zoom
world_center_y = camera.y + (viewfinder_center_sy - viewport_height / 2) / zoom
world_crop_w   = viewfinder_css_width / zoom
world_crop_h   = viewfinder_css_height / zoom
```

The stored fields are:

- `cam_x`, `cam_y`: world center of the crop.
- `cam_zoom`: camera zoom at finish time.
- `cam_w`, `cam_h`: world size of the crop.

For a finished frame, replay fits the saved crop into the current viewport using contain-fit:

```text
fit = min(viewport_width * 0.96 / cam_w,
          viewport_height * 0.96 / cam_h)
zoom = clamp(fit, 0.000001, 1000000)
```

This keeps the entire framed region visible on both desktop and portrait/mobile viewports. Frames from older databases without `cam_w`/`cam_h` use a legacy 3:2 reference crop (`1146 x 764` world units divided by the saved zoom).

`POST /frames/finish` validates that camera values are finite, zoom is positive, and crop dimensions are non-negative. If the open frame has no actions, it deletes the frame and returns `finished: false, frame_deleted: true`.

`POST /frames/force-finish` is host/root only. It optionally accepts the same camera payload; if supplied, it saves the crop while preserving the original author. The frontend "Frame and finish" flow enters camera mode for the other player's open drawing and submits the selected crop.

### 8.5 Playback

The frontend can animate between frames:

- It interpolates the camera from the current view to the target frame's saved camera.
- It moves the visible action cutoff from the current sequence to the target frame's `end_seq`.
- Duration is bounded to roughly 500–1100 ms based on sequence distance.
- Position uses a smoothstep-like ease; zoom interpolates geometrically.
- If the host has not enabled `show_erased_strokes`, strokes that were both created and erased within the animated interval are suppressed during the transition.
- Navigation buttons are not disabled during animation; jumping to another frame cancels the current animation and starts the new one.
- The latest open frame keeps the current camera rather than applying a finished crop.

---

## 9. Realtime notification model

### 9.1 Backend broadcast

`AppState` owns a Tokio `broadcast::Sender<String>` with capacity 256. Route handlers emit JSON strings:

```json
{ "type": "game", "game_id": 7 }
{ "type": "games" }
{ "type": "players" }
```

- `notify_game(id)` is used after frame/action/undo/finish/reopen, membership changes, and game metadata changes.
- `notify_global("games")` is used after game creation/deletion.
- `notify_global("players")` is used after player creation/rename/token rotation/removal.

Notifications contain no drawing data. They are invalidation signals.

### 9.2 WebSocket endpoint

`GET /api/ws?token=<token>`:

- Rejects missing/empty tokens with `401`.
- Accepts a valid player token or a valid share token.
- Subscribes the socket to the broadcast channel.
- Sends every broadcast message as text.
- Closes when the client closes or the socket errors.
- On broadcast lag (`RecvError::Lagged`), it continues; subscribers may miss notifications and will catch up on the next notification or explicit refresh.

There is no per-game subscription filtering on the server; all connected clients receive all notifications. The frontend filters game notifications by `game_id` where appropriate, while folder views react to global changes.

### 9.3 Frontend reconnection and sync

`RealtimeClient`:

- Connects with `new WebSocket(api.getWebSocketUrl())`.
- Resets reconnect delay to 1000 ms after a successful open.
- On close/error, schedules reconnect with delay multiplied by 1.5, capped at 5000 ms.
- Parses JSON messages and ignores malformed payloads.
- Stops permanently when `close()` is called.

`GameView` debounces notifications by 90 ms and then requests metadata/actions. Sync is deferred while any of the following is true:

- A pointer gesture is actively drawing or selecting.
- A write is pending (`pendingWrites > 0`).
- A blocking operation is running (undo/finish/reopen).
- A frame-start request is in flight.
- A playback animation is running.

When the condition clears, the client sets `syncQueued` and requests sync again. This prevents remote updates from replacing a stroke that is still being drawn or from interleaving with optimistic writes.

---

## 10. Frontend architecture

### 10.1 Bootstrap and routing

`main.ts`:

1. Reads `window.location.search.slice(1)` as the token.
2. Calls `GET /api/me`.
3. If the token is a player token, opens the folder or auto-opens a single painter game.
4. If the player lookup returns `401`, tries the token as a share token via `GET /api/shares/{token}/meta`.
5. If the share lookup succeeds, creates a share-mode API client and opens a read-only `GameView`.
6. If neither succeeds, renders the landing page with a friendly error.

Token changes use `history.replaceState`, so the URL remains `/#<token>` without a full navigation. Share mode uses `me = { id: -1, username: "Guest", ... }` and never offers settings or write actions.

### 10.2 API client

`ApiClient` provides typed methods for every endpoint. Important behavior:

- Every request has a 10-second `AbortController` timeout.
- Network failures become `ApiError` with `isNetwork = true` and a friendly "Cannot reach the server" message.
- JSON errors are parsed for `error` and `message`.
- Binary action requests use `application/octet-stream`.
- Share mode switches meta/actions URLs to `/api/shares/{token}/...`.
- WebSocket URL is derived by replacing `http` with `ws` in the API base and appending the token as a query parameter.

### 10.3 Game state

`GameView` owns:

- `meta: GameMeta | null`
- `actions: Action[]`
- `revision: number`
- `viewingFrameIndex: number`
- `renderedCutoff: number`
- `redoStack: Action[]`
- `outbox: OutboxItem[]`
- `pendingWrites`, `blockingOp`, `frameStartPromise`
- `cameraMode`, `forceFinishMode`
- selection state (`selectedSeqs`, bounds, drag)
- animation state

Startup (`loadInitial`):

1. Fetch metadata.
2. Fetch the action stream from sequence 0 at the metadata revision.
3. Decode the stream.
4. Apply metadata and actions.
5. Remember colors seen on the canvas.
6. Restore the camera for the viewed frame.
7. Render and start the WebSocket.

### 10.4 Optimistic outbox

When a stroke or erase is committed:

- The client appends a local action with the next expected sequence and `pending = true`.
- It updates the open frame's `end_seq` and increments `pendingWrites`.
- It queues the action in a FIFO outbox and starts a single serialized sender loop.
- It immediately renders the pending action.

The sender:

1. Posts the action.
2. Requires the server's returned sequence to equal the local expected sequence.
3. Clears pending flags and updates the revision on success.
4. Handles a `popped` response by removing the target action and pushing it to the redo stack.
5. On failure, drops all pending outbox entries, removes pending actions, restores the open frame's end sequence, and shows the persistent save warning.
6. On non-network errors, triggers a full metadata/action resync.

There is no persistent offline queue. A failed write is not automatically retried from local storage; the user must draw again after recovery.

### 10.5 Frame start deferral

The input controller does not start a frame on pointer-down. It starts on the first actual stroke movement:

- `onStrokeStart` calls `ensureFrameStarted()`.
- If start fails (for example, another player acquired the lock), the active stroke is canceled.
- `onStrokeDone` calls `ensureFrameStarted()` again before committing, covering races.
- Canceled or empty strokes call `abandonEmptyFrame`, which finishes the empty open frame; the backend deletes it and releases the lock.

This behavior is important for touch: a two-finger gesture begins with one finger down, then a second finger cancels the stroke and starts pinch/pan. No empty open frame should remain.

### 10.6 Undo and redo

- `canUndoNow` requires the current player to own the open frame, have no pending writes, and have at least one non-pending action after the previous frame boundary.
- Undo optimistically removes the last action and posts `/undo`. A failed request restores it.
- Redo is local until reposted. It reuses the stored payload and starts a frame if needed.
- Both operations clear selection and cancel blocking conflicts.
- `canUndoUi`/`canRedoUi` deliberately ignore transient pending/blocking state so buttons do not flicker; action handlers still guard against concurrent writes.

### 10.7 Selection and transforms

The select tool supports marquee selection, additive selection with Shift, move, scale via corner handles, and rotation via a handle above the selection.

- Hit testing uses exact stroke geometry, not just AABBs.
- `strokeIntersectsRect` tests stroke points inside the rectangle plus centerline segment/rectangle intersection using Liang-Barsky clipping. Single-point strokes use their radius.
- Transform previews are rendered locally by replacing selected strokes with transformed copies.
- Commit order is: append all transformed strokes first, then append erase actions for the original sequences. This ensures the final visual state is the transformed content and the originals are hidden.
- Transform scaling clamps base width to the wire format range and recomputes bounding boxes.

### 10.8 Canvas engine

- The canvas is sized to CSS dimensions multiplied by `devicePixelRatio`.
- World-to-screen and screen-to-world conversions use camera center and zoom.
- Rendering fills a warm background, draws a dynamic dot grid, applies the camera transform, and draws only strokes whose bounding boxes intersect the viewport.
- Dot-grid spacing is chosen from powers of ten to stay performant at extreme zoom.
- Static strokes are traced as corner-aware Catmull-Rom-derived cubic Bézier runs. Sharp turns above roughly 70 degrees are treated as intentional corners; smooth runs are rounded.
- Legacy variable-width strokes are sampled densely and rendered as round-capped capsule segments with interpolated width.
- Preview strokes are drawn with slight transparency; marquee and selection overlays are drawn in screen/world space with zoom-compensated line widths.

### 10.9 Input controller

The input controller handles Pointer Events:

- One pointer:
  - Middle mouse picks a color.
  - Space + left drag or right drag pans.
  - Drawing tools start a stroke/erase/select when drawing is allowed.
  - If drawing is not allowed, dragging pans.
- Two pointers:
  - Any active stroke, erase, or selection is canceled.
  - Pinch zoom and pan around the midpoint are applied.
  - No empty frame is left behind.
- Wheel:
  - Ctrl/Meta + wheel (trackpad pinch) zooms around the cursor with exponential scaling.
  - Plain wheel/trackpad scroll pans.
- Eraser radius is `(10 + size * 0.6) / zoom` world units, with hit testing against the topmost visible stroke.
- Stroke points are ignored until movement exceeds 0.35 CSS pixels.
- On stroke completion, Ramer-Douglas-Peucker simplification uses epsilon `1.5 / zoom`; legacy dynamic width uses smoothed speed mapped to a width scale in `[64, 220]`.

### 10.10 Local persistence

Only UI preferences are stored in `localStorage`:

- `outdraw.custom-colors`
- `outdraw.shortcuts.<playerId>`

Legacy `house-draw.*` keys are read as fallbacks. There is no offline drawing queue, no IndexedDB, and no server thumbnail cache.

---

## 11. Deployment and operations

### 11.1 Local development

Backend:

```bash
cd backend
cargo run -- --db draw.db --init-root admin
cargo run -- --db draw.db --port 8080
```

Frontend:

```bash
cd frontend
npm install
npm run dev
```

Open `http://localhost:3000/?<token>`. The default API base is `http://localhost:8080`.

### 11.2 GitHub Pages frontend

Repository: `https://github.com/otcova/outdraw`

The frontend is built locally and published to the `gh-pages` branch with `ops/deploy-frontend.sh`; there is no GitHub Actions workflow or repository secret/variable configuration.

Two-step deployment:

1. Run `./ops/deploy-frontend.sh` from a checkout with an `origin` remote. Set `PUBLIC_API_URL=https://api.example.com` to override the default backend URL (`http://localhost:8080` (or configured PUBLIC_API_URL)).
2. One-time GitHub setup: **Settings > Pages > Build and deployment > Source: Deploy from a branch > `gh-pages` > `/ (root)`**.

The script:

1. Resolves the repository root, `origin` remote URL, and short source SHA.
2. Runs `npm run typecheck`, `npm test`, and `PUBLIC_API_URL=... npm run build` in `frontend/`.
3. Fails if `frontend/dist/index.html` was not produced.
4. Copies `frontend/dist/.` into a temporary directory, adds `.nojekyll`, initializes a fresh Git repository on `gh-pages`, and creates one commit named `Deploy frontend (<short-sha>)`. It uses the user's Git identity when configured and falls back to a local deploy identity otherwise.
5. Force-pushes the clean single-commit snapshot to `gh-pages:gh-pages` on the `origin` remote without touching the working tree.

Deployed URL shape:

```text
configured via CORS_ORIGINS/outdraw/?<player-token>
configured via CORS_ORIGINS/outdraw/?<share-token>
```

Relative assets (`./static/...`, `favicon.svg`) make the build independent of the `/outdraw/` path. The backend CORS allowlist already includes `configured via CORS_ORIGINS`.

### 11.3 Backend hosting

The canonical self-hosting layout is documented by `ops/`:

```text
/opt/outdraw/
├── outdraw-backend
├── outdraw-backend.prev
├── outdraw.env
├── data/outdraw.db
└── backups/outdraw-YYYY-MM-DD.db

/etc/systemd/system/outdraw.service
/etc/caddy/Caddyfile
/etc/sudoers.d/outdraw
```

`ops/setup.sh <ssh-host> [duckdns-token]` performs the one-time bootstrap: installs Caddy/curl (and cron on Debian/Ubuntu), creates the system `outdraw` user and directories, installs the unit/Caddy/environment files, configures a narrow passwordless sudoers rule for restart/status checks, enables Caddy, and optionally installs a five-minute DuckDNS update cron entry. It preserves an existing `outdraw.env`.

`ops/deploy.sh [ssh-host]` detects the remote OS/architecture and userspace bitness, maps it to a musl Rust target, runs `cargo zigbuild` locally, uploads `outdraw-backend.new`, preserves the old binary as `.prev`, atomically renames the new binary, restarts the service, and checks `/health` with up to ten one-second retries. A failed check prints service logs and a rollback command.

Production environment values:

```env
BIND_ADDR=127.0.0.1
PORT=8080
DB_PATH=/opt/outdraw/data/outdraw.db
BACKUP_DIR=/opt/outdraw/backups
```

Caddy terminates TLS for `OUTDRAW_DOMAIN` and proxies to `127.0.0.1:8080`. CORS remains configured only in the Rust backend; adding CORS headers in Caddy would duplicate them.

Initial root bootstrap after the first deploy:

```bash
ssh <ssh-host> "sudo -u outdraw /opt/outdraw/outdraw-backend --db /opt/outdraw/data/outdraw.db --init-root admin"
```

The frontend build must point `PUBLIC_API_URL` at the public backend origin. If a custom frontend domain is used, the CORS allowlist in `backend/src/lib.rs` must be extended.

### 11.4 Backup and recovery

The backend can take its own snapshots without an external `sqlite3` binary or systemd timer. When `BACKUP_DIR` is set, it spawns a background task that checks immediately at startup and every six hours:

- Open a dedicated `rusqlite::Connection` with a 5-second busy timeout; do not hold the main application database mutex.
- Run `VACUUM INTO` into `outdraw-YYYY-MM-DD.db.tmp`, then atomically rename to `outdraw-YYYY-MM-DD.db` in UTC.
- Skip the snapshot if today's file already exists, but still run retention pruning.
- On error, log and retry at the next interval without stopping the HTTP server.

Retention policy:

- Keep every backup aged 0-14 days.
- For ages 15-90 days, group by calendar month and keep the earliest date in each month.
- Delete backups older than 90 days.
- Always keep the single most recent backup overall.
- Only strict `outdraw-YYYY-MM-DD.db` filenames are considered; manual backups and unrelated files are ignored.

The snapshot is a clean, standalone SQLite database suitable for restoring while the source uses WAL. A cold backup remains the safest option if the host itself is being retired: stop the backend and copy the database plus `-wal`/`-shm` sidecars together. Because schema migrations are idempotent and run at startup, restoring an older snapshot is supported.

### 11.5 Observability

The backend logs startup/bind errors, backup successes/failures, and CLI output to stderr/stdout. There is no structured request logging, metrics endpoint, tracing, or error reporting. Production deployments should add reverse-proxy access logs and process supervision at minimum.

---

## 12. Testing and verification

### 12.1 Backend integration tests

`backend/tests/api.rs` uses an in-process Axum router with a temporary SQLite database. The 10 integration tests cover:

1. Root creation, 22-character token, and idempotent promotion.
2. Authentication and token rotation.
3. Frame locking conflicts and idempotent frame start.
4. Smart erase popping the latest stroke and appending an older erase.
5. Undo to an empty frame deleting it and releasing the lock.
6. Undo synchronization/truncation and fresh-client behavior.
7. Metadata, force-finish, reopen, and invite permissions.
8. Invitations requiring acceptance and cleanup of game-created players.
9. Read-only share links, token rotation, and saved crop fields.
10. Host editing another player's latest frame and host force-finish framing.

The tests parse action streams directly and assert sequence/truncation behavior. `backend/src/backup.rs` adds 3 unit tests for the daily/monthly retention policy, the newest-backup safety floor, and a real WAL database snapshot created with `VACUUM INTO` and reopened to verify its rows.

### 12.2 Frontend unit tests

`frontend/tests/binary.test.mjs` uses the Node test runner and covers 9 areas:

1. Stroke encode/decode round trip.
2. Large-jump intermediate point insertion for `i16` safety.
3. Single-point stroke encoding at 18 bytes.
4. Erase payload and action stream framing.
5. RDP simplification of collinear points.
6. Dynamic-pen speed-to-width mapping.
7. Hit testing against stroke segments and eraser radius.
8. Rectangle selection using stroke geometry rather than only bbox overlap.
9. Saved-crop contain-fit across desktop and portrait viewports.

### 12.3 Static verification

```bash
cd backend && cargo test
cd backend && cargo clippy --all-targets -- -D warnings
cd frontend && npm run typecheck && npm test && npm run build
bash -n ops/setup.sh && bash -n ops/deploy.sh && bash -n ops/deploy-frontend.sh
```

`npm run build` emits `frontend/dist` with relative asset paths and the favicon.

### 12.4 Optional visual QA

The project has been verified with headless Firefox and geckodriver WebDriver sessions against a seeded temporary database. That process is useful for checking camera framing, mural rendering, presence states, mobile viewport behavior, and modal interactions, but it is not part of an automated CI test suite.

---

## 13. Security considerations

### 13.1 Capability URLs

Player and share tokens are bearer capabilities. Anyone with a token has the corresponding access. Risks include:

- Tokens appearing in browser history, screenshots, clipboard history, referrer headers, proxy logs, or support messages.
- WebSocket tokens appearing in URL query strings and access logs.
- Share links granting read access to all game metadata and action history.

Mitigations present:

- 128-bit random tokens.
- Player tokens are never exposed to spectators.
- Share links are read-only and can be rotated by the host/root.
- Players can rotate their own tokens; root can rotate any token.

There is no token expiration, device binding, rate limiting, or per-token audit log.

### 13.2 Authorization boundaries

- Share routes are intentionally public to holders of the share token.
- Settings and write controls are hidden in share mode, but the backend independently enforces read-only behavior.
- Host/root administrative actions are checked server-side.
- Root can access every game and every player token.
- A share token rotation invalidates the old link immediately.

### 13.3 CORS and browser security

CORS restricts browser origins to the GitHub Pages origin and local/LAN development origins. CORS is not authentication; non-browser clients can call the API directly with a stolen token. Authorization relies entirely on bearer secrets.

### 13.4 Data handling

- Drawings and usernames are the only user data.
- There is no encryption at rest beyond host/filesystem controls.
- SQLite foreign keys are enabled.
- The backend does not sanitize or render user-provided SVG; strokes are binary geometry and usernames are rendered as text by the frontend.
- Game titles and usernames are length-limited only by client input attributes; the server trims and rejects empty values but does not impose a hard maximum in the route code.

---

## 14. Known limitations and future work

### 14.1 Scaling and concurrency

- All database access goes through one `Mutex<Connection>`, so requests are serialized at the database boundary.
- The realtime broadcast channel is in-process memory. Running multiple backend instances would require a shared event bus (for example Redis/NATS) or sticky routing.
- SQLite WAL is suitable for a small single-node deployment but not for horizontal write scaling.
- Synchronous `rusqlite` work runs inside async handlers; a busy database can occupy Tokio worker threads.

### 14.2 Protocol and storage

- `revision`, sequence numbers, and payload lengths are serialized as `u32` in the binary stream even though the database stores `i64`. Practical limits are far below overflow, but a long-lived game with more than 4.29 billion actions would wrap.
- The action stream does not include checksums or compression at the application layer; HTTP compression handles transport.
- There is no database-level uniqueness constraint for a single open frame.
- Erase targets are not validated for existence at write time; replay simply deletes a matching sequence if present.
- There is no server-side rendering or thumbnail generation; the mural is reconstructed on the client.

### 14.3 Client behavior

- No offline drawing queue. Failed writes are discarded after the outbox is cleared.
- The client reloads the full action history when it detects a gap or stale truncation.
- Large games keep all actions in memory in the browser.
- The UI preference schema has a legacy fallback but no versioned migration framework.

### 14.4 Operations

- CORS origins are compiled into the backend.
- No built-in TLS; a reverse proxy or platform must terminate HTTPS.
- No structured logging, metrics, tracing, health checks beyond `/health`, or alerting.
- No automated CI test workflow yet; the Pages workflow builds the frontend but does not run backend/frontend tests.
- No rate limiting or abuse protection for token guessing, WebSocket connections, or invite creation.

---

## Appendix A: constants and defaults

| Constant / default | Value |
|---|---|
| Token entropy | 128 bits (16 random bytes) |
| Token encoding | Base64URL, no padding |
| Token length | 22 characters |
| Default backend port | `8080` |
| Default bind address | `0.0.0.0` |
| Default database | `draw.db` |
| SQLite busy timeout | `5000` ms |
| Backup check interval | `6` hours |
| Daily backup retention | ages 0-14 days |
| Monthly backup window | ages 15-90 days, earliest per month |
| Backup expiration | older than 90 days |
| Backup filename | `outdraw-YYYY-MM-DD.db` (UTC) |
| Broadcast channel capacity | `256` messages |
| Frontend API timeout | `10` seconds |
| Realtime reconnect base delay | `1000` ms |
| Realtime reconnect multiplier | `1.5` |
| Realtime reconnect cap | `5000` ms |
| Realtime sync debounce | `90` ms |
| Stroke payload base length | `18` bytes |
| Stroke delta record | `5` bytes (`i16 dx`, `i16 dy`, `u8 widthScale`) |
| Stroke delta quantization | quarter world units (`*4` encode, `/4` decode) |
| Frontend delta subdivision threshold | `4000` world units per substep |
| Maximum encoded points | `65535` |
| Default static width scale | `128` (1.0x) |
| Legacy dynamic width range | `64..220` |
| Camera zoom range | `1e-6 .. 1e6` |
| Saved-crop contain margin | `0.96` |
| Legacy crop reference | `1146 x 764` world units |
| Animation duration | `500..1100` ms |
| RDP epsilon | `1.5 / zoom` |
| Eraser radius | `(10 + size * 0.6) / zoom` |
| Pointer movement threshold | `0.35` CSS px |

---

## Appendix B: error codes

Common JSON error codes emitted by the backend:

| Code | Typical status | Meaning |
|---|---|---|
| `unauthorized` | 401 | Missing or invalid player token. |
| `forbidden` | 403 | Authenticated but not allowed. |
| `game_not_found` | 404 | Game does not exist. |
| `share_not_found` | 404 | Share token does not exist. |
| `player_not_found` | 404 | Player does not exist. |
| `user_not_found` | 404 | Invite target does not exist and `create_if_missing` is false. |
| `invalid_title` | 400 | Empty/whitespace title. |
| `invalid_username` | 400 | Empty/whitespace username. |
| `invalid_role` | 400 | Role is not `painter` or `spectator`. |
| `username_exists` | 409 | Username already taken. |
| `frame_locked` | 409 | Another player owns the open frame. |
| `no_open_frame` | 409 | Action/undo/finish requested without an open frame. |
| `frame_already_open` | 409 | Reopen requested while the latest frame is open. |
| `no_frames` | 409 | Reopen requested when there are no frames. |
| `nothing_to_undo` | 400 | Open frame has no actions to undo. |
| `invalid_action_kind` | 400 | Action kind is not 0 or 1. |
| `invalid_stroke` | 400 | Stroke payload is malformed or has a length mismatch. |
| `invalid_erase` | 400 | Erase payload is not exactly 4 bytes. |
| `invalid_camera` | 400 | Camera values are non-finite, zoom is non-positive, or crop is negative. |
| `cannot_remove_host` | 400 | Attempt to remove the current host. |
| `invitation_not_found` | 404 | No pending invitation for the player. |
| `constraint_violation` | 409 | Generic SQLite constraint conflict. |
| `internal_error` | 500 | Database/connection/internal failure. |

The frontend maps network failures and timeouts to friendlier messages and shows the persistent save warning banner when a write cannot be confirmed.
