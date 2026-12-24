# AGENTS.md — Outdraw

Outdraw is a standalone collaborative turn-based vector drawing game.

## Layout

- `backend/` — Rust (`axum`, `tokio`, `rusqlite` bundled, `tower-http`, WAL SQLite, compact binary actions).
- `frontend/` — Vanilla TypeScript + Canvas 2D bundled with `rsbuild`; no UI framework or canvas library.
- `ops/` — Debian/Ubuntu setup, atomic backend deploy, Caddy config, systemd unit, local `gh-pages` frontend publish.
- `docs/` — Current `technical_report.md` and deployment guides; `docs/archive/` is historical context.

## Commands

```bash
# Backend
cd backend
cargo test
cargo clippy --all-targets -- -D warnings
cargo build --release
cargo run -- --db draw.db --init-root admin   # prints fresh root link, exits
cargo run -- --db draw.db --backup-dir backups --port 8080

# Frontend
cd frontend
npm install
npm run dev          # http://localhost:3000
npm run typecheck    # noUnusedLocals/Parameters enabled
npm test             # Node test runner (binary, hit tests, crops)
npm run build        # frontend/dist with relative assets
```

Frontend API base is `PUBLIC_API_URL` at build/dev time, default `http://localhost:8080`.

## Core Invariants

- Secret player tokens are 22-char Base64URL values, SHA-256 hashed in SQLite (`players.token_hash`), returned only on creation/rotation. Never store or expose plaintext player tokens. URLs use `/#<token>`; legacy `/?<token>` is rewritten client-side to the fragment. Share links use the generic 22-char `share_token` with `/#<share_token>`.
- Auth is `Authorization: Bearer <token>`. WebSocket auth uses single-use 128-bit tickets from `POST /api/ws-ticket` or `POST /api/shares/{token}/ws-ticket`, consumed at `GET /api/ws?ticket=...` (30s TTL). Rotating a player/share token disconnects that principal's sockets.
- SQLite uses WAL, `PRAGMA user_version = 1` clean baseline schema (no legacy migration baggage), pooled read-only readers plus one writer, `BEGIN IMMEDIATE` writes, and FK/CHECK constraints. Pre-migration backups run before future version upgrades.
- Actions are compact binary BLOBs, never JSON geometry. Stroke kinds: `0` legacy fixed step 0.25; `2` zoom-aware `delta_exp: i8` (`step = 2^delta_exp`, clamp `[-16, 8]`) after the 18-byte header; erase kind `1` is `u32 target_seq`. `/actions` header is `[revision u32][truncate_to u32]` then `[seq u32][kind u8][payload_len u32][payload]`. `GET /actions` supports ETag/If-None-Match (304).
- Undo pops server-side and records precise `truncations(game_id, revision, truncate_seq)`; redo is client-only. Batch selection transforms use one `POST /api/games/{id}/actions/batch` transaction (`count u16`, items, max 500/1 MB, `group_id = first_seq`) and undo restores the whole group. Smart erase of the latest action behaves like undo. Empty open frames are deleted on undo/finish/force-finish. Gesture frame start is deferred; canceled two-finger gestures leave no empty frame.
- Frames store saved crop (`cam_w/cam_h`) and `started_at`. Camera Mode saves the viewfinder-centered world crop. Finished frames restore with contain-fit across aspect ratios.
- Host role is independent from painter/spectator. Spectator non-root hosts must switch to painter before reopening. Root can reopen any latest frame and claims authorship when reopening others. Removing/demoting an open-frame owner returns `409 player_has_open_frame`.
- Consumers sync with revisioned/scoped WebSocket events (`{"type":"game","game_id","revision"}`, `resync`, player/global events); heartbeat 30s, dead at 90s, capped connections, one socket per tab. No polling. Clients reconnect with jittered backoff + visibility/online hooks and skip stale events.
- Outbox is in-memory only (`localStorage`/`IndexedDB` never queue drawings). Each action has UUID `Idempotency-Key`; transient failures retry 3x (500/1500/3000ms) then pause with Retry/Discard banner. Explicit 4xx drops and resyncs. Smart-erase/undo pass through the FIFO queue. Warn with `beforeunload` while pending.
- `localStorage` stores only UI preferences: `outdraw.custom-colors`, `outdraw.shortcuts.<playerId>` (legacy `house-draw.*` fallback). Max 14 custom colors. Stroke size numeric `0.1–6553.5`; camera zoom `1e-4–1e4`. No server thumbnails.
- Canvas strokes use corner-aware smooth Catmull-Rom/Bezier (sharp corners stay crisp). Engine caches `Path2D`/sampled capsules, uses a static layer + live preview/overlay layer and tiled dot-grid pattern. Eyedropper hit-tests strokes vector-first then canvas fallback. Input coalesces pointer events and ignores touch palms during pen strokes.
- Share viewers are read-only: share meta has `members: []`; no writes/settings/folder. Share links are host-rotatable.
- UI: brand "Outdraw" with crossed-pens mark/favicon; label "Root Admin"; no em dashes in user-facing copy; no explanatory helper blocks, success notices, or native `alert`/`confirm` (use `confirmDialog`); friendly network errors. Modals use dialog a11y/focus trap/restore. Escape in editable inputs reverts/blurs first. Popovers close on Escape. Game title autosaves after ~700ms idle/Enter/blur. Recenter/Fit is `F` or `0`. Mural cards lazily rasterize, cull strokes, and export PNG/SVG. No auto-play loop.
- UI layout: top-left user/settings/mural/title; top-right Finish drawing or presence/author chip (older frames say "Drawn by", under 400px drop prefix). Drawing toolbar hidden when drawing unavailable; camera mode swaps top-center Back/Finish. Mobile bottom dock floats centered except <=400px while drawing expands full width; buttons 32px (30px <=350px). `.overlay-root` z-index 50 stacks above canvas/viewfinder/top controls.
- Deployment: GitHub Pages via `ops/deploy-frontend.sh` force-pushes single-commit `gh-pages` (no Actions). Self-hosting via parameterized `OUTDRAW_DOMAIN`/`OUTDRAW_FRONTEND_URL`, `ops/setup.sh`, `ops/deploy.sh`, hardened systemd, Caddy headers, and `VACUUM INTO` gzip backups in `latest/mid/old` 3-slot rotation (5-day maturity) plus untouched `pre-migration` slot, verified with `quick_check`. Root-only `GET /api/admin/status`; deep `/health` checks SQLite. Default CORS is localhost dev origins; production sets `CORS_ORIGINS`.
