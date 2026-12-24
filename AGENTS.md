# AGENTS.md - Outdraw

Outdraw is a standalone collaborative turn-based drawing game.

You manage this repository. Keep the structure coherent, remove obsolete code and docs, and use git with clear commits for cohesive changes. Keep this file short and durable: do not add implementation trivia, temporary UI details, or change-by-change notes.

## Layout

- `backend/` - Rust (`axum`, `tokio`, `rusqlite` WAL SQLite), compact binary actions, scoped WebSocket sync.
- `frontend/` - Vanilla TypeScript + Canvas 2D, bundled with `rsbuild`; no UI framework or canvas library.
- `ops/` - Debian/Ubuntu setup, Caddy/systemd, atomic deploy, local `gh-pages` frontend publish.
- `docs/` - Current technical report and deployment guides; `docs/archive/` is historical.

## Commands

```bash
cd backend
cargo test
cargo clippy --all-targets -- -D warnings
cargo run -- --db draw.db --init-root admin
cargo run -- --db draw.db --backup-dir backups
cargo run -- --dev --db draw.db --port 8080

cd frontend
npm install
npm run dev
npm run typecheck
npm run lint
npm test
npm run build
npm run test:e2e
```

## Durable Constraints

- Auth: 22-char Base64URL player tokens are stored only as hashes and never exposed in lists or plaintext UI inputs. Player links use `/#<token>`; spectator links use `/#<share_token>`. Root can inspect players read-only with `X-Act-As-Player` on safe requests only.
- Runtime: default mode is local loopback; dev mode supports trusted LAN testing with a plain-HTTP warning; production requires loopback bind and explicit non-private HTTPS CORS origins. CLI flags override environment variables.
- Data/API: SQLite WAL with clean schema versioning, atomic writes, scoped revisions, compact binary actions, server-side undo history, idempotency, and verified compressed backups.
- Frontend: in-memory optimistic outbox only for pending actions; scoped WebSocket sync with reconnect/resync; read-only spectator and root view-as modes must not mutate state.
- UI: brand "Outdraw", label "Root Admin", friendly errors, custom canvas cursors, accessible dialogs/focus handling, and no native `alert`/`confirm` or em dashes in user-facing copy.
- Ops: no hardcoded deployment domain; `ops/deploy-frontend.sh` requires `PUBLIC_API_URL`; production env template enforces production checks.
