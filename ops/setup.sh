#!/usr/bin/env bash
#
# One-time Outdraw server bootstrap.
# Run this from the repository root (or any directory) on the local machine:
#
#   OUTDRAW_DOMAIN=draw.example.com OUTDRAW_FRONTEND_URL=https://app.example.com ./ops/setup.sh <ssh-host> [duckdns-token]
#
# Overrides: OUTDRAW_SSH_HOST, OUTDRAW_DOMAIN, OUTDRAW_FRONTEND_URL,
#            DUCKDNS_TOKEN, DUCKDNS_SUBDOMAIN.
#
# The target host must be reachable with SSH and the SSH user must have sudo.
set -euo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
SERVICE_SRC="${SCRIPT_DIR}/outdraw.service"
CADDY_SRC="${SCRIPT_DIR}/Caddyfile"
ENV_SRC="${SCRIPT_DIR}/outdraw.env.example"

usage() {
    cat <<'EOF'
Usage: OUTDRAW_DOMAIN=draw.example.com OUTDRAW_FRONTEND_URL=https://app.example.com ./ops/setup.sh [ssh-host] [duckdns-token]

  ssh-host       SSH host or alias (or OUTDRAW_SSH_HOST), e.g. root@example.com
  duckdns-token  Optional DuckDNS token (or DUCKDNS_TOKEN). Installs a
                 dedicated /etc/cron.d entry for DUCKDNS_SUBDOMAIN
                 (defaults to the first label of OUTDRAW_DOMAIN).
Environment:
  OUTDRAW_DOMAIN        Public API DNS name (default: outdraw.example.com)
  OUTDRAW_FRONTEND_URL  Frontend origin for CORS/links (default: https://outdraw.example.com)
EOF
}

die() {
    echo "error: $*" >&2
    exit 1
}

HOST="${1:-${OUTDRAW_SSH_HOST:-}}"
if [[ -z "$HOST" || $# -gt 2 ]]; then
    usage
    exit 2
fi

DUCKDNS_TOKEN="${2:-${DUCKDNS_TOKEN:-}}"
OUTDRAW_DOMAIN="${OUTDRAW_DOMAIN:-outdraw.example.com}"
OUTDRAW_FRONTEND_URL="${OUTDRAW_FRONTEND_URL:-https://outdraw.example.com}"
DUCKDNS_SUBDOMAIN="${DUCKDNS_SUBDOMAIN:-${OUTDRAW_DOMAIN%%.*}}"
if [[ ! "$OUTDRAW_DOMAIN" =~ ^[A-Za-z0-9.-]+$ || ! "$OUTDRAW_FRONTEND_URL" =~ ^https?://[A-Za-z0-9./:_-]+$ ]]; then
    die "OUTDRAW_DOMAIN or OUTDRAW_FRONTEND_URL contains unsupported characters"
fi

for file in "$SERVICE_SRC" "$CADDY_SRC" "$ENV_SRC"; do
    [[ -f "$file" ]] || die "missing required file: $file"
done

if [[ -n "$DUCKDNS_TOKEN" && ! "$DUCKDNS_TOKEN" =~ ^[A-Za-z0-9-]+$ ]]; then
    die "DuckDNS token contains unsupported characters"
fi

for command in ssh scp; do
    command -v "$command" >/dev/null 2>&1 || die "missing local command: $command"
done

echo "Bootstrapping Outdraw on ${HOST}..."
REMOTE_USER="$(ssh "$HOST" 'id -un')"
[[ -n "$REMOTE_USER" ]] || die "could not determine the remote SSH user"

# Install the base packages and Caddy on Debian/Ubuntu. For other systems,
# require that the administrator has already installed Caddy and curl.
ssh "$HOST" 'bash -s' <<'REMOTE'
set -euo pipefail

if command -v apt-get >/dev/null 2>&1; then
    sudo apt-get update
    sudo DEBIAN_FRONTEND=noninteractive apt-get install -y \
        curl ca-certificates gpg cron debian-keyring debian-archive-keyring \
        apt-transport-https
    if ! command -v caddy >/dev/null 2>&1; then
        curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' \
            | sudo gpg --batch --yes --dearmor \
                -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
        curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' \
            | sudo tee /etc/apt/sources.list.d/caddy-stable.list >/dev/null
        sudo apt-get update
        sudo DEBIAN_FRONTEND=noninteractive apt-get install -y caddy
    fi
else
    echo "note: automatic package installation is only implemented for apt-based systems" >&2
    for command in caddy curl sudo systemctl; do
        command -v "$command" >/dev/null 2>&1 \
            || { echo "error: missing required remote command: $command" >&2; exit 1; }
    done
fi
REMOTE

REMOTE_TMP="$(ssh "$HOST" 'mktemp -d /tmp/outdraw-setup.XXXXXX')"
[[ -n "$REMOTE_TMP" ]] || die "could not create a remote temporary directory"

cleanup_remote_tmp() {
    if [[ -n "${REMOTE_TMP:-}" ]]; then
        ssh "$HOST" "rm -rf -- '${REMOTE_TMP}'" >/dev/null 2>&1 || true
    fi
}
trap cleanup_remote_tmp EXIT

scp -q "$SERVICE_SRC" "$CADDY_SRC" "$ENV_SRC" "${HOST}:${REMOTE_TMP}/"

# Create the service account, runtime directories, install canonical files,
# configure the narrowly scoped sudoers entry, and enable the services.
ssh "$HOST" bash -s -- "$REMOTE_USER" "$REMOTE_TMP" "$OUTDRAW_DOMAIN" "$OUTDRAW_FRONTEND_URL" <<'REMOTE'
set -euo pipefail
REMOTE_USER="$1"
REMOTE_TMP="$2"
OUTDRAW_DOMAIN="$3"
OUTDRAW_FRONTEND_URL="$4"

if ! getent group outdraw >/dev/null 2>&1; then
    sudo groupadd --system outdraw
fi
if ! id outdraw >/dev/null 2>&1; then
    sudo useradd --system --gid outdraw --no-create-home \
        --shell /usr/sbin/nologin outdraw
fi

sudo install -d -m 0755 /opt/outdraw
sudo install -d -m 0770 /opt/outdraw/data /opt/outdraw/backups
sudo chown -R "${REMOTE_USER}:outdraw" /opt/outdraw
sudo chmod 0755 /opt/outdraw
sudo chmod 0770 /opt/outdraw/data /opt/outdraw/backups

sudo install -m 0644 "${REMOTE_TMP}/outdraw.service" /etc/systemd/system/outdraw.service
CADDY_RENDERED="$(mktemp)"
ENV_RENDERED="$(mktemp)"
SUDOERS_TMP=""
cleanup_temps() {
    rm -f "$CADDY_RENDERED" "$ENV_RENDERED"
    if [[ -n "${SUDOERS_TMP:-}" ]]; then
        rm -f "$SUDOERS_TMP"
    fi
}
trap cleanup_temps EXIT
sed -e "s|__OUTDRAW_DOMAIN__|${OUTDRAW_DOMAIN}|g" "${REMOTE_TMP}/Caddyfile" > "$CADDY_RENDERED"
sed -e "s|__FRONTEND_URL__|${OUTDRAW_FRONTEND_URL}|g" "${REMOTE_TMP}/outdraw.env.example" > "$ENV_RENDERED"
sudo install -m 0644 "$CADDY_RENDERED" /etc/caddy/Caddyfile
if ! command -v caddy >/dev/null 2>&1 || sudo caddy validate --config /etc/caddy/Caddyfile >/dev/null 2>&1; then
    :
else
    echo "warning: caddy validation reported a problem; review /etc/caddy/Caddyfile" >&2
fi
if [[ ! -e /opt/outdraw/outdraw.env ]]; then
    sudo install -m 0600 "$ENV_RENDERED" /opt/outdraw/outdraw.env
fi
sudo chown root:root /opt/outdraw/outdraw.env
sudo chmod 0600 /opt/outdraw/outdraw.env

SYSTEMCTL="$(command -v systemctl)"
SUDOERS_TMP="$(mktemp)"
printf '%s ALL=(root) NOPASSWD: %s restart outdraw, %s status outdraw, %s is-active outdraw, %s is-active --quiet outdraw\n' \
    "$REMOTE_USER" "$SYSTEMCTL" "$SYSTEMCTL" "$SYSTEMCTL" "$SYSTEMCTL" \
    > "$SUDOERS_TMP"
sudo install -m 0440 "$SUDOERS_TMP" /etc/sudoers.d/outdraw
sudo visudo -cf /etc/sudoers.d/outdraw

sudo systemctl daemon-reload
sudo systemctl enable outdraw
sudo systemctl enable --now caddy
sudo systemctl reload caddy
REMOTE

if [[ -n "$DUCKDNS_TOKEN" ]]; then
    echo "Installing DuckDNS update cron entry..."
    CRON_LINE="*/5 * * * * root curl -fsS 'https://www.duckdns.org/update?domains=${DUCKDNS_SUBDOMAIN}&token=${DUCKDNS_TOKEN}&ip=' >/dev/null 2>&1"
    printf '%s\n' "$CRON_LINE" | ssh "$HOST" \
        'sudo install -d -m 0755 /etc/cron.d && sudo tee /etc/cron.d/outdraw-duckdns >/dev/null && sudo chmod 0644 /etc/cron.d/outdraw-duckdns'
    ssh "$HOST" 'sudo systemctl enable --now cron >/dev/null 2>&1 || true'
else
    cat <<EOF
DuckDNS was not configured. Add this line with `crontab -e` if needed:
*/5 * * * * curl -fsS 'https://www.duckdns.org/update?domains=${DUCKDNS_SUBDOMAIN}&token=YOUR_DUCKDNS_TOKEN&ip=' >/dev/null
EOF
fi

cat <<EOF
Server bootstrap complete.

Next steps:
  1. Build and deploy the backend:
       ./ops/deploy.sh ${HOST}
  2. Initialize the root player on the server:
       ssh ${HOST} "sudo -u outdraw /opt/outdraw/outdraw-backend --db /opt/outdraw/data/outdraw.db --init-root admin"
  3. Review /opt/outdraw/outdraw.env and confirm /etc/caddy/Caddyfile.
EOF
