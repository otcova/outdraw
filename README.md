# Outdraw

Outdraw is a standalone collaborative turn-based vector drawing game. Players take turns adding strokes to a shared canvas, finish each drawing with a saved camera crop, browse the game mural, and share read-only spectator links.

- **Backend:** Rust (`axum`, `tokio`, `rusqlite` bundled SQLite in WAL mode)
- **Frontend:** Vanilla TypeScript + Canvas 2D bundled with `rsbuild`
- **Repository:** [github.com/otcova/outdraw](https://github.com/otcova/outdraw)

## Features

- Secret player links (`/#<token>`), hashed at rest in SQLite, plus replaceable read-only game share links (`/#<share_token>`).
- Turn-based frame locking, deferred frame creation for gestures, camera framing, finished-frame contain-fit restore, and a responsive mural with lazy rendering and a download panel (single, all files, or comic in PNG/JPG/WebP/SVG with preview).
- Server-side undo with precise truncation history, client-side redo, smart erase, geometry-based marquee selection, and atomic multi-stroke batch transforms.
- Real-time updates over one scoped WebSocket per tab using single-use tickets, heartbeats, resync signals, and jittered reconnect/backoff. No polling.
- In-memory optimistic outbox with idempotency keys, retries, and Retry/Discard controls. No offline drawing storage or server thumbnails.
- Root Admin tools for players/games, invitations, role/host management, read-only "View as player" inspection, and `GET /api/admin/status`.
- Self-hosted operations with hardened systemd, Caddy security headers, atomic deploys, and verified compressed SQLite backups.

## Local Development

### Backend

```bash
cd backend
cargo test
cargo run -- --db draw.db --init-root admin   # prints a fresh root player link, exits
cargo run -- --db draw.db --backup-dir backups --port 8080
cargo run -- --dev --db draw.db --backup-dir backups --port 8080
```

Configuration flags / environment variables:

CLI flags override environment variables. Invalid `PORT` values, conflicting `--dev`/`--prod`, and unrecognized `OUTDRAW_ENV` values fail fast with exit code `2`.

| Flag | Env | Default | Purpose |
| --- | --- | --- | --- |
| `--dev` | `OUTDRAW_ENV=development` (or `dev`) | off | LAN development mode: binds `0.0.0.0`, adds RFC 1918 `http://` origins, warns that plain HTTP is exposed |
| `--prod` | `OUTDRAW_ENV=production` (or `prod`) | off | Production mode: loopback bind only, explicit non-private HTTPS `CORS_ORIGINS` required |
| `--bind` | `BIND_ADDR` | mode-dependent (`127.0.0.1`; `0.0.0.0` in dev) | Listen address (use `127.0.0.1` behind Caddy) |
| `--port` | `PORT` | `8080` | Listen port |
| `--db` | `DB_PATH` | `draw.db` | SQLite database path |
| `--backup-dir` | `BACKUP_DIR` | disabled | Compressed backup directory |
| `--cors-origins` | `CORS_ORIGINS` | loopback origins (dev adds RFC 1918 LAN; production requires explicit HTTPS origins) | Comma-separated allowed browser origins (explicit origins or `host:*` port wildcard) |
| - | `PUBLIC_FRONTEND_URL` | `http://localhost:3000` | Public origin printed in `--init-root` links |
| - | `RUST_LOG` | `info` | Tracing filter |

`--backup-pre-migration` creates `outdraw-pre-migration.db.gz` manually. Re-running `--init-root` issues a new root token and prints a new recovery link because plaintext tokens are never stored. `--prod` validation runs after these early-exit ops commands so they keep working when `outdraw.env` is sourced.

Open the printed `/#<token>` link (or paste the full link or bare token into the landing form). Only fragment links are accepted; legacy `/?<token>` query links are not used. On boot the fragment is scrubbed from the address bar and the validated token is saved in browser `localStorage`, so reloads stay signed in until "Forget this device" or a new link replaces it. The frontend defaults its API base to `http://${window.location.hostname}:8080`; override at build/dev time with `PUBLIC_API_URL`.

### LAN Testing

For a phone or another device on the same Wi-Fi, start the backend with `--dev` (or `OUTDRAW_ENV=development`) and the frontend with `npm run dev` without setting `PUBLIC_API_URL`:

```bash
cd backend && cargo run -- --dev --db draw.db --port 8080
cd frontend && npm run dev
```

Open `http://<lan-ip>:3000` on the other device. The frontend derives the API host from the page hostname, and `--dev` allows RFC 1918 `http://` origins at any port without manual CORS configuration. This mode uses plain HTTP and is for trusted local networks only.

### Frontend

```bash
cd frontend
npm install
npm run dev        # http://localhost:3000
npm run typecheck
npm test
npm run build      # frontend/dist with relative asset paths
```

## Protocol and Data Notes

- Player tokens are 22-char Base64URL strings. Player token hashes are stored as raw 32-byte `BLOB`s (SHA-256) and game share tokens as raw 16-byte `BLOB`s. Secret tokens are returned only on creation or `POST /api/players/{id}/new-token`; `GET /api/players` never exposes them. Root can inspect another player read-only with `X-Act-As-Player` on `GET`/`HEAD`/`OPTIONS` requests.
- WebSocket connections use `POST /api/ws-ticket` (Bearer) or `POST /api/shares/{token}/ws-ticket`, then `GET /api/ws?ticket=<one-time-ticket>` (30 second TTL, single use).
- Actions are compact binary BLOBs:
  - Stroke kind `0`: legacy fixed-step (`0.25`) payload.
  - Stroke kind `2`: same header plus `delta_exp: i8` (clamped `[-24, 8]`, step `2^delta_exp`), enabling accurate drawing at high zoom.
  - Stroke kind `3`: wide-stroke variant using a `f32` base width and zoom-aware deltas for extreme stroke sizes.
  - Erase kind `1`: `u32 target_seq`.
- `/actions` responses begin with `[revision u32][truncate_to u32]` followed by records `[seq u32][kind u8][payload_len u32][payload]`. Undo truncations are recorded by revision; `GET /actions` supports `ETag` / `If-None-Match`.
- Multi-stroke selection transforms use `POST /api/games/{id}/actions/batch` (`count u16` + `[kind u8][len u32][payload]...`, max 500 items / 1 MB) committed atomically with a shared `group_id`.

## Self-Hosting

Requirements: Debian/Ubuntu host with sudo SSH access, a DNS name pointing at it, and Caddy for TLS. Set your domain and frontend origin:

```bash
export OUTDRAW_DOMAIN=draw.example.com
export OUTDRAW_FRONTEND_URL=https://app.example.com
export OUTDRAW_SSH_HOST=root@draw.example.com

./ops/setup.sh "$OUTDRAW_SSH_HOST" [optional-duckdns-token]
./ops/deploy.sh
ssh "$OUTDRAW_SSH_HOST" "sudo -u outdraw /opt/outdraw/outdraw-backend --db /opt/outdraw/data/outdraw.db --init-root admin"
```

`ops/setup.sh` installs the hardened systemd unit (strict filesystem protection, `UMask=0077`, empty capability set, write access only to `/opt/outdraw/data` and `/opt/outdraw/backups`), renders `/etc/caddy/Caddyfile` with HSTS/nosniff/no-referrer/CSP headers, creates `/opt/outdraw/outdraw.env` (preserving an existing file), narrow sudo permissions for restart/status, and optional DuckDNS cron. DuckDNS subdomain defaults to the first label of `OUTDRAW_DOMAIN`; override with `DUCKDNS_SUBDOMAIN`.

Update `/opt/outdraw/outdraw.env` for production (`OUTDRAW_ENV=production`, `BIND_ADDR=127.0.0.1`, `CORS_ORIGINS=https://app.example.com`, `PUBLIC_FRONTEND_URL=https://app.example.com`, `BACKUP_DIR=/opt/outdraw/backups`). Production refuses non-loopback binds, missing/empty CORS lists, wildcard origins, plain `http://`, and localhost/loopback/private-IP origins.

Backups use `VACUUM INTO` + `PRAGMA quick_check` + gzip with `0600` permissions and atomic renames:

- `outdraw-latest.db.gz` (overwritten daily)
- `outdraw-mid.db.gz` (promoted to `old` after 5 days, then recopied from `latest`)
- `outdraw-old.db.gz` (5–10 day safety net)
- `outdraw-pre-migration.db.gz` (never touched by daily rotation; created before future schema migrations)

Root-only `GET /api/admin/status` reports schema version, DB/WAL/SHM sizes, active WebSocket count, and backup status. Daily maintenance runs `PRAGMA optimize` and `PRAGMA wal_checkpoint(PASSIVE)`. `/health` performs a live SQLite check and returns `503` if unavailable.

## Frontend Deployment (GitHub Pages)

```bash
PUBLIC_API_URL=https://draw.example.com ./ops/deploy-frontend.sh
```

The script requires `PUBLIC_API_URL` to be explicitly set, runs typecheck/tests, builds with that API base, and force-pushes a clean single-commit snapshot of `frontend/dist` plus `.nojekyll` to the `gh-pages` branch. Set **Settings → Pages → Build and deployment → Source: Deploy from a branch → `gh-pages` → `/ (root)`**. No GitHub Actions workflow or repository secrets are required.

## Docs

- `docs/technical_report.md` — current architecture, protocol, operations, and testing report
- `docs/frontend_github_pages_deployment_guide.md` — local frontend publishing guide
- `docs/archive/` — historical specification, implementation plan, and agent guides (kept for context only)
