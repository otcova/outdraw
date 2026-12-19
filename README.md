# House Draw — Collaborative House Drawing Game

An asynchronous, turn-based collaborative vector drawing game for friends. Players share an infinite canvas, take turns adding to their houses, and keep a frame-by-frame comic history with playback and mural views.

## Repository Layout

```text
backend/                  Rust + axum + SQLite backend
  src/
    main.rs               CLI (--init-root, --port, --db) + server
    db.rs                 SQLite schema, WAL + foreign key setup
    auth.rs               Bearer token auth (22-char Base64URL tokens)
    binary.rs             Binary stroke validation + action stream framing
    models.rs             JSON request/response structs
    routes/               players, games, drawing/frame lifecycle routes
  tests/api.rs            Integration tests for locking, undo, smart erase, sync
frontend/                 Vanilla TypeScript + HTML5 Canvas (bundled by rsbuild)
  src/
    main.ts               Entry: token routing, auto-open, folder/canvas switching
    api.ts                Fetch wrapper with timeouts and error events
    binary.ts             Compact binary stroke/action codec
    types.ts              Shared interfaces
    style.css             UI styles
    canvas/               engine.ts, input.ts, simplify.ts, hitTest.ts
    ui/                   folder.ts, toolbar.ts, playback.ts, mural.ts,
                          settings.ts, game.ts, utils.ts
  tests/binary.test.mjs   Codec / simplification / hit-test unit tests
docs/                     Specification, implementation plan, agent guide
AGENTS.md                 Commands, invariants, frontend/UI notes for agents
```

## Run Locally

### 1. Backend

```bash
cd backend

# Create the initial Root player and print its secret token/URLs.
cargo run -- --init-root admin --db draw.db

# Start the API server (default: http://localhost:8080).
cargo run -- --port 8080 --db draw.db
```

Options / environment variables:

- `--port <port>` or `PORT` (default `8080`)
- `--db <path>` or `DB_PATH` (default `draw.db`)
- `--init-root <username>` creates (or promotes) a Root player, prints the 22-character secret token and URLs, then exits.

CORS allows `https://otcova.github.io` and `http://localhost:*` / `http://127.0.0.1:*` for development.

### 2. Frontend

```bash
cd frontend
npm install
npm run dev
```

Open `http://localhost:3000/?<SECRET_TOKEN>`.

The frontend uses `PUBLIC_API_URL` at build/dev time (defaults to `http://localhost:8080`):

```bash
PUBLIC_API_URL=https://your-backend.example npm run build
```

Production output is written to `frontend/dist/` with relative asset paths (`assetPrefix: './'`) so it works from `https://otcova.github.io/draw/`. Host `frontend/dist/` on the `gh-pages` branch of `otcova.github.io`, and keep the `GET ?<PLAYER_ID>` query-string routing.

## Key Behaviour

- **Secret player IDs:** 128-bit random tokens encoded as 22-char Base64URL strings. No public game URLs; every API call uses `Authorization: Bearer <token>`.
- **Turn locking:** one open frame at a time; `POST /frames/start` returns `409 Conflict` if another painter holds the lock.
- **Smart erase:** erasing the most recent stroke of the current open frame pops it like undo; older strokes get an appended `erase` action referencing `target_seq`.
- **Undo / Redo:** `Ctrl+Z` pops the last action on the server; redo history is kept client-side only. Undoing an empty frame auto-deletes the open frame and releases the lock.
- **Frame finish (2-step):** "Finish Drawing" enters Camera Mode (pan/zoom only + viewfinder), then "Take Picture" saves camera coordinates and closes the frame.
- **Sync:** polling every 4s while visible, plus immediate save-on-pointer-up with a timeout and a persistent warning banner on errors. No offline queueing.
- **Playback & Mural:** animated frame stepping with camera interpolation, play/pause, and client-side incremental rasterized mural thumbnails (no server thumbnails).
- **Host / Root tools:** invite by username (with inline create + secret link), change roles, remove members, force-finish an open turn, transfer host, delete game, and Root panel for all players/games + token rotation.

## Tests

```bash
# Backend integration tests
cd backend && cargo test

# Frontend unit tests (binary codec, simplification, hit testing)
cd frontend && npm test

# Type check + production build
cd frontend && npm run typecheck && npm run build
```

## Documentation

- `docs/house_drawing_game_specification.md` — product and UX rules
- `docs/implementation_plan.md` — architecture and endpoint plan
- `docs/agent_implementation_guide.md` — exact contracts, invariants, pitfalls
- `AGENTS.md` — implementation/UI notes for future agents
