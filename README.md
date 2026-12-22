# Outdraw — Collaborative Turn-Based Drawing Game

Repository: [github.com/otcova/outdraw](https://github.com/otcova/outdraw)

Outdraw (formerly House Draw) is an asynchronous, turn-based collaborative vector drawing game for friends. Players share an infinite canvas, take turns adding to a drawing, and keep a frame-by-frame visual history with playback and a mural view.

## Repository Layout

```text
backend/                  Rust + axum + SQLite backend
  src/
    main.rs               CLI (--init-root, --port, --bind, --db, --backup-dir) + server
    db.rs                 SQLite schema, WAL + foreign key setup
    backup.rs             Daily VACUUM INTO snapshots + tiered retention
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
docs/                     Specification, implementation plan, technical report
ops/                      systemd/Caddy/env template, backend setup/deploy,
                          local frontend gh-pages deploy script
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
- `--bind <ip>` or `BIND_ADDR` (default `0.0.0.0`; production uses `127.0.0.1`)
- `--db <path>` or `DB_PATH` (default `draw.db`)
- `--backup-dir <path>` or `BACKUP_DIR` (default disabled; enables in-process SQLite snapshots)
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

Build and publish the static frontend locally with:

```bash
./ops/deploy-frontend.sh
# Optional override of the production backend URL:
PUBLIC_API_URL=https://api.example.com ./ops/deploy-frontend.sh
```

The script runs the frontend type check and tests, builds with `PUBLIC_API_URL` (default `https://otcova.duckdns.org`), and force-pushes a clean single-commit snapshot of `frontend/dist` (including `.nojekyll`) to the `gh-pages` branch of `origin`. It does not modify your working tree.

One-time GitHub setup: open **Settings > Pages > Build and deployment > Source**, choose **Deploy from a branch**, and select branch `gh-pages`, folder `/ (root)`.

The deployed player URL is `https://otcova.github.io/outdraw/?<SECRET_TOKEN>`; spectator links use the same form with the game's share token. The backend CORS allowlist already accepts `https://otcova.github.io`.

## Self-Hosting & Backups

The `ops/` directory contains a minimal Linux backend deployment (systemd unit, Caddy reverse-proxy config, environment template, one-time bootstrap script, and an everyday cross-compile/deploy script) plus the local frontend GitHub Pages publisher.

### Prerequisites

Local machine:

- Rust toolchain with `rustup`
- `cargo-zigbuild` and `zig` for static musl cross-compilation
- SSH access to the server, preferably through an alias in `~/.ssh/config`
- The server must be Debian/Ubuntu with sudo and a public DNS name pointing at it (the supplied Caddyfile uses `otcova.duckdns.org`)

### One-time server setup

```bash
./ops/setup.sh <ssh-host> [duckdns-token]
```

The script installs Caddy and curl, creates the `outdraw` service account and `/opt/outdraw/{data,backups}`, installs the systemd/Caddy/env files, configures a narrowly scoped sudoers rule for service restarts, enables Caddy, and optionally installs a 5-minute DuckDNS cron entry. It is idempotent and does not overwrite an existing `/opt/outdraw/outdraw.env`.

### Deploy the backend

```bash
./ops/deploy.sh <ssh-host>
# defaults to the SSH alias "outdraw-srv" when omitted
```

The deploy script probes the remote CPU architecture, maps it to a Rust musl target, builds locally with `cargo zigbuild`, uploads to `outdraw-backend.new`, keeps the previous binary as `outdraw-backend.prev`, atomically swaps it in, restarts the service, and verifies `/health`. A failed health check prints recent logs and a one-line rollback command.

### Initialize the root player

```bash
ssh <ssh-host> "sudo -u outdraw /opt/outdraw/outdraw-backend --db /opt/outdraw/data/outdraw.db --init-root admin"
```

Review `/opt/outdraw/outdraw.env` after setup. Production values bind the backend to loopback (`BIND_ADDR=127.0.0.1`) and enable backups (`BACKUP_DIR=/opt/outdraw/backups`). Caddy terminates TLS and proxies to `127.0.0.1:8080`; CORS remains handled only by the Rust backend.

### Automated SQLite backups

When `BACKUP_DIR` is set, the backend checks immediately at startup and every 6 hours. It creates `outdraw-YYYY-MM-DD.db` in UTC using SQLite `VACUUM INTO` through a dedicated connection, writing to a `.tmp` file and renaming atomically. It keeps every backup from the last 14 days, keeps the earliest backup per calendar month for ages 15-90 days, deletes backups older than 90 days, and always keeps the single newest backup overall. Only strict `outdraw-YYYY-MM-DD.db` filenames are eligible for pruning. Backup failures are logged and retried on the next interval without stopping the server.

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
- `docs/deployment_backup_implementation_guide.md` — server deployment and backup guide
- `docs/frontend_github_pages_deployment_guide.md` — local frontend build and gh-pages guide
- `AGENTS.md` — implementation/UI notes for future agents
