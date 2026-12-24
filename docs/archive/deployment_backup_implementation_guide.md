> **Historical archive:** This document is kept for context only. Current invariants live in `AGENTS.md`, and current architecture/operations live in `docs/technical_report.md`. Some details below are outdated.

# Outdraw — Deployment, Operations & In-App Backup Implementation Guide

> **Authoring Note & Limitations:** This guide was written based on `technical_report.md` without direct access to the live repository source files (`Cargo.toml`, `main.rs`, `lib.rs`, `db.rs`), the local development machine, or the target Linux server.

---

## 1. Goals & Design Principles

Implement production self-hosting operations and automated database backups for **Outdraw** following these principles:

1. **Follow Linux conventions (Minimal 2-File OS Layout):** Do not fight `systemd` or Caddy with clever symlink tricks. Keep the runtime data in `/opt/outdraw/`, the service unit in `/etc/systemd/system/outdraw.service`, and the reverse proxy config in `/etc/caddy/Caddyfile`.
2. **Keep canonical ops files in the repository:** Store the templates and two readable scripts (`setup.sh` and `deploy.sh`) under `ops/` at the repository root.
3. **In-app SQLite backups with smart retention:** Run automated daily backups inside the Rust backend using SQLite's `VACUUM INTO` (no external `sqlite3` CLI dependency or extra systemd timers). Retain **daily backups for the last 14 days** *plus* **1 monthly backup for older history (1–2+ months old)**.
4. **Keep DuckDNS outside the Rust binary:** The backend must remain domain- and DNS-agnostic. Handle DuckDNS updates via a simple 1-line `cron` job configured during `setup.sh`.
5. **Local cross-compilation with SSH arch auto-detection:** `deploy.sh` should probe the remote server over SSH, detect its CPU architecture and userspace bitness, compile a static `musl` binary locally with `cargo-zigbuild`, upload it, and perform an atomic swap + restart.

---

## 2. Target Repository & Server Layout

### 2.1 New Repository Files (`ops/`)
Add an `ops/` directory at the repository root:

```text
outdraw/
├── backend/
│   ├── Cargo.toml
│   └── src/
│       ├── backup.rs        # NEW: Daily VACUUM INTO task + tiered retention pruning
│       ├── main.rs          # UPDATED: --bind / BIND_ADDR, --backup-dir / BACKUP_DIR, spawn backup task
│       └── ...
├── frontend/
├── ops/                     # NEW
│   ├── outdraw.service      # Canonical systemd unit -> /etc/systemd/system/outdraw.service
│   ├── Caddyfile            # Canonical Caddy config -> /etc/caddy/Caddyfile
│   ├── outdraw.env.example  # Template for /opt/outdraw/outdraw.env
│   ├── setup.sh             # One-time remote server bootstrap over SSH
│   └── deploy.sh            # Everyday auto-arch build, upload, atomic swap & restart
└── ...
```

### 2.2 Target Linux Server Layout

```text
/opt/outdraw/
├── outdraw-backend          # Static Rust binary (verify exact name in backend/Cargo.toml!)
├── outdraw-backend.prev     # Previous binary kept by deploy.sh for instant rollback
├── outdraw.env              # Secrets/config (chmod 600)
├── data/
│   └── outdraw.db           # SQLite DB (+ -wal / -shm)
└── backups/
    └── outdraw-YYYY-MM-DD.db # Managed automatically by Rust

/etc/systemd/system/outdraw.service   # Installed by ops/setup.sh
/etc/caddy/Caddyfile                  # Installed by ops/setup.sh
/etc/sudoers.d/outdraw                # Allows deploy user to restart only outdraw.service
```

---

## 3. Backend Changes (`backend/`)

### 3.1 Inspect First
Before editing, read:
- `backend/Cargo.toml` — Check the exact `[[bin]]` or `[package]` name (referred to as `outdraw-backend` in `technical_report.md`) and see whether `chrono` or `time` is already a dependency. **Do not add heavy crates** just for date formatting if none are present; a small, dependency-free civil-date helper using `std::time::SystemTime` is preferred.
- `backend/src/main.rs` — Check how `--port`, `--db`, `--init-root`, `PORT`, and `DB_PATH` are parsed.

### 3.2 CLI & Environment Variables (`backend/src/main.rs`)
Add two optional configuration options (CLI flag overrides env var, matching the existing `--port`/`PORT` and `--db`/`DB_PATH` pattern):

1. **`--bind <ip>` / `BIND_ADDR`** (default: `0.0.0.0`):
   - Bind to `{bind_addr}:{port}`.
   - In production (`outdraw.env`), set `BIND_ADDR=127.0.0.1` so the Rust server is only reachable through Caddy and cannot be accessed directly from the network.
   - Keep `0.0.0.0` as the default so existing local/LAN development behavior does not break.
2. **`--backup-dir <path>` / `BACKUP_DIR`** (default: `None` / disabled):
   - When unset (e.g., during `cargo test`, `--init-root`, or casual local dev), do not spawn the backup task.
   - When set (e.g., `BACKUP_DIR=/opt/outdraw/backups` in production), ensure the directory exists (`std::fs::create_dir_all`) and spawn the background backup task before starting the Axum server.

### 3.3 In-App SQLite Backup & Retention (`backend/src/backup.rs`)

Implement a clean, well-tested module `backend/src/backup.rs`:

#### A. Snapshot Mechanism (`VACUUM INTO`)
- Run the backup inside `tokio::task::spawn_blocking` so it never blocks Tokio's async executor.
- **Avoid holding the main `AppState` mutex:** Open a dedicated `rusqlite::Connection::open(&db_path)` with `PRAGMA busy_timeout = 5000;` inside the blocking task and execute:
  ```sql
  VACUUM INTO ?1
  ```
  *(SQLite's `VACUUM INTO` produces a clean, defragmented, standalone snapshot even while the main connection is in WAL mode.)*
- **Atomic file creation:** `VACUUM INTO` fails if the destination file already exists.
  1. Target filename: `outdraw-YYYY-MM-DD.db` (UTC date).
  2. If `outdraw-YYYY-MM-DD.db` already exists, skip creating a duplicate for today (still run pruning).
  3. Otherwise, write to `outdraw-YYYY-MM-DD.db.tmp` (remove any stale `.tmp` first), then atomically `std::fs::rename` to `outdraw-YYYY-MM-DD.db`.
- **Schedule:**
  - Run an initial backup check shortly after startup (e.g., after 30 seconds, or immediately if no backup exists for today).
  - Then check periodically (e.g., every 6 hours via `tokio::time::interval`). Checking every 6 hours and skipping if today's `outdraw-YYYY-MM-DD.db` already exists is resilient to server restarts and clock drift.
- **Error handling:** Never panic or crash the main server if a backup fails (e.g., disk full). Log the error to `eprintln!` and retry on the next interval.

#### B. Tiered Retention Policy (Daily + Monthly)
Instead of blindly deleting everything older than 14 days, implement a deterministic pure function:

```rust
/// Given today's UTC date (year, month, day) and a list of existing backup dates,
/// returns the dates that should be DELETED.
pub fn select_backups_to_delete(today: (i32, u32, u32), existing: &[(i32, u32, u32)]) -> Vec<(i32, u32, u32)>
```

**Retention rules:**
1. **Daily tier (0–14 days old):** Keep **all** backups where `age_days <= 14`.
2. **Monthly tier (15–90 days old):** Group backups with `15 <= age_days <= 90` by `(year, month)`. For each calendar month in that window, keep **1 backup** (specifically the earliest date in that month, or the latest—pick one consistently, e.g., earliest date in the month, and document it). This naturally preserves a backup from ~1 month ago and ~2 months ago.
3. **Expiration (> 90 days old):** Delete backups older than 90 days.
4. **Safety floor:** Never delete the single most recent backup overall (even if the server was offline for months).
5. **Filename safety:** Only ever consider deleting files that strictly match `outdraw-YYYY-MM-DD.db`. Ignore any manual backups or unrelated files in the directory.

#### C. Unit Tests (`backend/src/backup.rs`)
Write unit tests covering:
- `select_backups_to_delete` with 120 days of daily backups: verifies all last 14 days are kept, exactly 1 per month is kept in the 15–90 day window, older than 90 days are deleted.
- Safety floor: if only 1 backup exists and it is 200 days old, it is **not** deleted.
- Real SQLite `VACUUM INTO` test using a temporary directory: creates a WAL database, inserts rows, runs the backup function, opens the backup file, and verifies the rows exist and `outdraw-YYYY-MM-DD.db` is created cleanly.

### 3.4 Release Binary Optimization (`backend/Cargo.toml`)
Add (or verify) a `[profile.release]` section to keep uploaded binaries small and fast to transfer over SSH:

```toml
[profile.release]
strip = true
lto = "thin"
```

---

## 4. Operations Files (`ops/`)

> **Important:** Verify the exact binary name from `backend/Cargo.toml` before finalizing `outdraw.service` and `deploy.sh`. Below uses `outdraw-backend` as a placeholder matching `technical_report.md`.

### 4.1 `ops/outdraw.env.example`
```env
BIND_ADDR=127.0.0.1
PORT=8080
DB_PATH=/opt/outdraw/data/outdraw.db
BACKUP_DIR=/opt/outdraw/backups
```

### 4.2 `ops/Caddyfile`
```caddyfile
otcova.duckdns.org {
    reverse_proxy 127.0.0.1:8080
}
```
*(Note: Do **not** add CORS headers in Caddy. The Rust backend already configures `CorsLayer` for `https://otcova.github.io`, and duplicate CORS headers break browser requests.)*

### 4.3 `ops/outdraw.service`
```ini
[Unit]
Description=Outdraw Backend Server
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=outdraw
Group=outdraw
WorkingDirectory=/opt/outdraw
EnvironmentFile=/opt/outdraw/outdraw.env
ExecStart=/opt/outdraw/outdraw-backend
Restart=on-failure
RestartSec=5
UMask=0007

# Basic hardening
NoNewPrivileges=true
PrivateTmp=true

[Install]
WantedBy=multi-user.target
```

### 4.4 `ops/setup.sh` (One-Time Server Bootstrap)
Write a clean, readable, idempotent Bash script (`set -euo pipefail`) run from the **local machine** targeting an SSH host:

```bash
./ops/setup.sh <ssh-host> [duckdns-token]
```

**What `setup.sh` should do step-by-step:**
1. Validate arguments and check that `ops/outdraw.service`, `ops/Caddyfile`, and `ops/outdraw.env.example` exist relative to the script's directory (`SCRIPT_DIR`).
2. Connect to `<ssh-host>` via SSH and:
   - Install `caddy` and `curl` (if using `apt-get`, detect gracefully or print a clear note if not Debian/Ubuntu).
   - Create system user `outdraw` (`useradd --system --no-create-home --shell /usr/sbin/nologin outdraw || true`).
   - Create `/opt/outdraw`, `/opt/outdraw/data`, `/opt/outdraw/backups`.
   - Set ownership so the SSH user can upload binaries while `outdraw` owns `data/` and `backups/`:
     ```bash
     sudo chown -R "$USER:outdraw" /opt/outdraw
     sudo chmod 755 /opt/outdraw
     sudo chmod 770 /opt/outdraw/data /opt/outdraw/backups
     ```
   - Upload `ops/outdraw.service` -> `/etc/systemd/system/outdraw.service`.
   - Upload `ops/Caddyfile` -> `/etc/caddy/Caddyfile`.
   - If `/opt/outdraw/outdraw.env` does not exist yet, upload `ops/outdraw.env.example` as `/opt/outdraw/outdraw.env` and `chmod 600`.
   - Configure `/etc/sudoers.d/outdraw` (validated with `visudo -cf`) allowing `$USER` to run passwordless `systemctl restart outdraw`, `systemctl status outdraw`, and `systemctl is-active outdraw`.
   - Run `sudo systemctl daemon-reload`, `sudo systemctl enable outdraw`, and `sudo systemctl enable --now caddy && sudo systemctl reload caddy`.
   - If `[duckdns-token]` was passed, idempotently install a 5-minute `cron` entry for DuckDNS (`otcova.duckdns.org`) without duplicating existing lines. If omitted, print the exact 1-line `crontab -e` command for the user.
3. Print clear next steps:
   - Run `./ops/deploy.sh <ssh-host>` to build and push the binary.
   - Run the one-time `--init-root` command on the server as the `outdraw` user:
     ```bash
     ssh <ssh-host> "sudo -u outdraw /opt/outdraw/outdraw-backend --db /opt/outdraw/data/outdraw.db --init-root admin"
     ```

### 4.5 `ops/deploy.sh` (Everyday Build & Deploy)
Write a clean, readable Bash script (`set -euo pipefail`) run from the **local machine**:

```bash
./ops/deploy.sh [ssh-host]   # defaults to "outdraw-srv" if omitted
```

**What `deploy.sh` should do step-by-step:**
1. Check local prerequisites (`cargo`, `rustup`, `cargo-zigbuild`, `zig`, `ssh`, `scp`) and print a helpful install hint if any are missing.
2. **Auto-detect remote architecture over SSH:**
   ```bash
   read -r REMOTE_OS REMOTE_ARCH REMOTE_BITS < <(
     ssh "${HOST}" 'echo "$(uname -s) $(uname -m) $(getconf LONG_BIT)"'
   )
   ```
   Map to Rust `musl` target:
   - `x86_64:64` | `amd64:64` -> `x86_64-unknown-linux-musl`
   - `aarch64:64` | `arm64:64` -> `aarch64-unknown-linux-musl`
   - `aarch64:32` | `armv7l:32` -> `armv7-unknown-linux-musleabihf`
   - `riscv64:64` -> `riscv64gc-unknown-linux-musl`
   - Otherwise exit with a clear error.
3. Ensure the target is installed locally: `rustup target add "${TARGET}" >/dev/null`.
4. Cross-compile locally from `backend/`:
   ```bash
   cargo zigbuild --manifest-path "${REPO_ROOT}/backend/Cargo.toml" --release --target "${TARGET}"
   ```
5. Upload to `/opt/outdraw/${BIN_NAME}.new` (never overwrite a running binary directly).
6. Over SSH:
   - Keep the previous binary as `${BIN_NAME}.prev` for instant rollback.
   - `chmod +x "${BIN_NAME}.new"` and atomically `mv "${BIN_NAME}.new" "${BIN_NAME}"`.
   - `sudo systemctl restart outdraw`.
   - Verify the service is active (`sudo systemctl is-active --quiet outdraw`) and check `curl -fsS http://127.0.0.1:8080/health`.
   - If the health check fails, print the last 20 lines of `journalctl -u outdraw -n 20` and the exact 1-line rollback command.

Make both `ops/setup.sh` and `ops/deploy.sh` executable (`chmod +x`).

---

## 5. Documentation Updates

- Update `README.md` (and `docs/technical_report.md` if appropriate) with a concise **Self-Hosting & Deployment** section documenting:
  - One-time local prerequisites (`zig`, `cargo-zigbuild`, SSH alias in `~/.ssh/config`).
  - Running `./ops/setup.sh <ssh-host>`.
  - Running `./ops/deploy.sh <ssh-host>`.
  - Initializing the root user (`--init-root`).
  - How in-app backups and retention work.

---

## 6. Verification Checklist (What the Agent Must Run)

Because this guide was authored without access to the codebase or target server, the agent **must** verify every change locally:

1. **Rust tests & build:**
   ```bash
   cd backend
   cargo test
   cargo clippy --all-targets   # if clippy is installed
   ```
2. **Manual smoke test of CLI flags & backup:**
   - Run the backend locally with `--bind 127.0.0.1 --port 8089 --db /tmp/outdraw-test.db --backup-dir /tmp/outdraw-backups`.
   - Hit `http://127.0.0.1:8089/health` and confirm `ok`.
   - Confirm `/tmp/outdraw-backups/outdraw-YYYY-MM-DD.db` is created cleanly and readable.
3. **Shell script validation:**
   ```bash
   bash -n ops/setup.sh
   bash -n ops/deploy.sh
   shellcheck ops/setup.sh ops/deploy.sh   # if shellcheck is installed
   ```
4. **Report back to the user:** Clearly note anything that could not be verified locally (such as actual SSH execution, `cargo-zigbuild` cross-compilation if `zig` is not installed in the agent's environment, and Caddy TLS certificate issuance on `otcova.duckdns.org`).