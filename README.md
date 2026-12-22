# Outdraw — Collaborative Turn-Based Drawing Game

Repository: [github.com/otcova/outdraw](https://github.com/otcova/outdraw)

Outdraw (formerly House Draw) is an asynchronous, turn-based collaborative vector drawing game for friends. Players share an infinite canvas, take turns adding to a drawing, and keep a frame-by-frame visual history with playback and a mural view.

## Repository Layout

```text
backend/                  Rust + axum + SQLite backend
  src/
    main.rs               CLI (--init-root, --port, --db) + server
    db.rs                 SQLite schema, WAL + foreign key setup
    auth.rs               Bearer token auth (22-char Base64URL tokens)
    binary.rs             Binary stroke validation + action stream framing
    models.rs             JSON request/response structs
    routes/               players, games, drawing/frame lifecycle, WebSocket notifications
  tests/api.rs            Integration tests for locking, undo, erase, invitations, sharing
frontend/                 Vanilla TypeScript + HTML5 Canvas (bundled by rsbuild)
  src/
    main.ts               Entry: token/share-link routing, auto-open, folder/canvas switching
    api.ts                Fetch wrapper with timeouts, friendly errors, share endpoints
    realtime.ts           Reconnecting WebSocket notification client
    binary.ts             Compact binary stroke/action codec
    types.ts              Shared interfaces
    style.css             UI styles (responsive, dvh/safe-area aware)
    canvas/               engine.ts, camera.ts, input.ts, simplify.ts, hitTest.ts
    ui/                   folder.ts, playerSettings.ts, confirm.ts, toolbar.ts,
                          playback.ts, mural.ts, settings.ts, shortcuts.ts,
                          game.ts, utils.ts, icons.ts
  tests/binary.test.mjs   Codec / simplification / hit-test / selection / camera-fit tests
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

Production output is written to `frontend/dist/` with relative asset paths (`assetPrefix: './'`), so the same build works from a project page such as `https://otcova.github.io/outdraw/`.

### GitHub Pages

The workflow in `.github/workflows/deploy-pages.yml` builds and deploys `frontend/dist` through GitHub Pages. To enable it:

1. In the repository, open **Settings > Pages** and select **GitHub Actions** as the source.
2. Add a repository variable (or secret) named `PUBLIC_API_URL` under **Settings > Secrets and variables > Actions**, pointing at the public backend, for example `https://api.example.com`.
3. Push to `main` or run the **Deploy frontend to GitHub Pages** workflow manually.

The deployed player URL is `https://otcova.github.io/outdraw/?<SECRET_TOKEN>`; spectator links use the same form with the game's share token. The backend CORS allowlist already accepts `https://otcova.github.io`.

## Key Behaviour

- **Secret player IDs:** 128-bit random tokens encoded as 22-char Base64URL strings in `/?<token>`. Player tokens stay private and authorize player API calls via `Authorization: Bearer <token>`.
- **Spectator share links:** each game has a separate generic 22-char share token in `/?<share_token>` that opens a read-only spectator view and can be copied from the Mural or Game Settings (host/root can regenerate it).
- **Realtime sync:** each tab keeps one WebSocket (`/api/ws?token=...`) for game, folder, and invitation updates. No polling. Writes remain optimistic with timeouts and a persistent warning banner on failure; no offline queueing.
- **Turn locking:** one open frame at a time; `POST /frames/start` returns `409 Conflict` if another painter holds the lock. Two-finger pan/pinch gestures do not leave empty open frames.
- **Smart erase:** erasing the most recent stroke of the current open frame pops it like undo; older strokes get an appended `erase` action referencing `target_seq`.
- **Undo / Redo:** `Ctrl+Z` pops the last action on the server; redo history is kept client-side only. Holding the undo/redo buttons repeats the action. Undoing an empty frame auto-deletes the open frame and releases the lock.
- **Frame finish (2-step):** the top-right "Finish drawing" button enters Camera Mode (pan/zoom only + exact 3:2 viewfinder), then the camera toolbar's "Finish drawing" (or Enter) saves the camera view and crop and closes the frame. Saved frames fit the current viewport on replay across desktop and mobile. Host/root can "Frame and finish" another player's open drawing and can edit another player's latest finished drawing.
- **Playback & Mural:** animated frame stepping with camera interpolation, compact playback controls while drawing, and client-side rasterized mural cards (including the in-progress drawing, no server thumbnails).
- **Invitations & players:** inviting an existing player creates a pending invitation they can accept or decline in the folder. Players can rename themselves and rotate their own secret link from Player Settings; root can manage players from the Root Admin panel. Removing a qualifying game-created player deletes the player and frees the username.
- **Host / Root tools:** invite by username (with inline create + secret link), change roles, remove members, frame and force-finish an open turn, transfer host, delete game, manage generic sharing, and Root Admin panel for all players/games + token rotation. Confirmation prompts use in-app styled dialogs instead of native browser alerts.
- **Editing details:** the game title auto-saves after a short pause, on Enter, or on blur. Escape inside a text input first reverts that input to its focus-time value and blurs it, then a second Escape closes the modal. Mobile drawing controls are 32px (30px under 350px), centered in a floating dock or a full-width bar only at 400px and below while drawing controls are shown.

## Tests

```bash
# Backend integration tests
cd backend && cargo test

# Frontend unit tests (binary codec, simplification, hit testing, selection, camera crop fit)
cd frontend && npm test

# Type check + production build
cd frontend && npm run typecheck && npm run build
```

## Documentation

- `docs/house_drawing_game_specification.md` — product and UX rules
- `docs/implementation_plan.md` — original architecture and endpoint plan (see AGENTS.md for current realtime/share contracts)
- `docs/agent_implementation_guide.md` — exact contracts, invariants, pitfalls
- `docs/technical_report.md` — self-contained technical architecture and operations report
- `AGENTS.md` — implementation/UI notes for future agents
