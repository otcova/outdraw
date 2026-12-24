# Outdraw

Outdraw is a standalone collaborative turn-based vector drawing game. Players take turns adding strokes to a shared canvas, finish each drawing with a saved camera crop, browse the game mural, and share read-only spectator links.

- **Backend:** Rust (`axum`, `tokio`, `rusqlite` bundled SQLite in WAL mode)
- **Frontend:** Vanilla TypeScript + Canvas 2D bundled with `rsbuild`
- **Repository:** [github.com/otcova/outdraw](https://github.com/otcova/outdraw)

## Features

- Secret player links (`/#<token>`), hashed at rest in SQLite, plus rotatable read-only game share links (`/#<share_token>`).
- Turn-based frame locking, deferred frame creation for gestures, camera framing, finished-frame contain-fit restore, and a responsive mural with lazy PNG/SVG export.
- Server-side undo with precise truncation history, client-side redo, smart erase, geometry-based marquee selection, and atomic multi-stroke batch transforms.
- Real-time updates over one scoped WebSocket per tab using single-use tickets, heartbeats, resync signals, and jittered reconnect/backoff. No polling.
- In-memory optimistic outbox with idempotency keys, retries, and Retry/Discard controls. No offline drawing storage or server thumbnails.
- Root Admin tools for players/games, invitations, role/host management, and `GET /api/admin/status`.
- Self-hosted operations with hardened systemd, Caddy security headers, atomic deploys, and verified compressed SQLite backups.

## Local Development

### Backend

```bash
cd backend
cargo test
cargo run -- --db draw.db --init-root admin   # prints a fresh root player link, exits
cargo run -- --db draw.db --backup-dir backups --port 8080
```

Configuration flags / environment variables:

| Flag | Env | Default | Purpose |
| --- | --- | --- | --- |
| `--bind` | `BIND_ADDR` | `0.0.0.0` | Listen address (use `127.0.0.1` behind Caddy) |
| `--port` | `PORT` | `8080` | Listen port |
| `--db` | `DB_PATH` | `draw.db` | SQLite database path |
| `--backup-dir` | `BACKUP_DIR` | disabled | Compressed backup directory |
| `--cors-origins` | `CORS_ORIGINS` | localhost dev origins | Comma-separated allowed browser origins (wildcards like `https://*.example.com` supported) |
| - | `PUBLIC_FRONTEND_URL` | `http://localhost:3000` | Public origin printed in `--init-root` links |
| - | `RUST_LOG` | `info` | Tracing filter |

`--backup-pre-migration` creates `outdraw-pre-migration.db.gz` manually. Re-running `--init-root` rotates the existing root token and prints a new recovery link because plaintext tokens are never stored.

Open the printed `/#<token>` link (or paste the token/link into the landing form). Legacy `/?<token>` URLs are rewritten to the fragment form. The frontend defaults its API base to `http://localhost:8080`; override at build/dev time with `PUBLIC_API_URL`.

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

- Player tokens are 22-char Base64URL strings. Tokens are stored as SHA-256 hashes and returned only on creation/rotation. `GET /api/players` never exposes them.
- WebSocket connections use `POST /api/ws-ticket` (Bearer) or `POST /api/shares/{token}/ws-ticket`, then `GET /api/ws?ticket=<one-time-ticket>` (30 second TTL, single use).
- Actions are compact binary BLOBs:
  - Stroke kind `0`: legacy fixed-step (`0.25`) payload.
  - Stroke kind `2`: same header plus `delta_exp: i8` (clamped `[-16, 8]`, step `2^delta_exp`), enabling accurate drawing at high zoom.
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

Update `/opt/outdraw/outdraw.env` for production (`BIND_ADDR=127.0.0.1`, `CORS_ORIGINS=https://app.example.com`, `PUBLIC_FRONTEND_URL=https://app.example.com`, `BACKUP_DIR=/opt/outdraw/backups`).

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

The script runs typecheck/tests, builds with `PUBLIC_API_URL` (default `http://localhost:8080`), and force-pushes a clean single-commit snapshot of `frontend/dist` plus `.nojekyll` to the `gh-pages` branch. Set **Settings → Pages → Build and deployment → Source: Deploy from a branch → `gh-pages` → `/ (root)`**. No GitHub Actions workflow or repository secrets are required.

## Docs

- `docs/technical_report.md` — current architecture, protocol, operations, and testing report
- `docs/frontend_github_pages_deployment_guide.md` — local frontend publishing guide
- `docs/archive/` — historical specification, implementation plan, and agent guides (kept for context only)
