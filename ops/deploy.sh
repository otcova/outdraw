#!/usr/bin/env bash
#
# Build a static backend binary locally and deploy it atomically over SSH.
#
#   ./ops/deploy.sh [ssh-host]    # defaults to outdraw-srv
#
# Local prerequisites: cargo, rustup, cargo-zigbuild, zig, ssh, scp.
set -euo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd -- "${SCRIPT_DIR}/.." && pwd)"
HOST="${1:-${OUTDRAW_SSH_HOST:-outdraw-srv}}"

usage() {
    cat <<'EOF'
Usage: ./ops/deploy.sh [ssh-host]

Defaults to the SSH alias "outdraw-srv". The remote host must have been
bootstrapped with ./ops/setup.sh first.
EOF
}

die() {
    echo "error: $*" >&2
    exit 1
}

if [[ "$HOST" == "-h" || "$HOST" == "--help" ]]; then
    usage
    exit 0
fi

for command in cargo rustup cargo-zigbuild zig ssh scp; do
    if ! command -v "$command" >/dev/null 2>&1; then
        cat >&2 <<EOF
error: missing local command: ${command}

Install hints:
  rustup:       https://rustup.rs/
  cargo-zigbuild: cargo install cargo-zigbuild
  zig:          https://ziglang.org/download/
  ssh/scp:      OpenSSH client package
EOF
        exit 1
    fi
done

BIN_NAME="$(awk -F'"' '/^name = / { print $2; exit }' "${REPO_ROOT}/backend/Cargo.toml")"
[[ -n "$BIN_NAME" ]] || die "could not read the package name from backend/Cargo.toml"

echo "Probing ${HOST}..."
REMOTE_INFO="$(ssh "$HOST" 'printf "%s %s %s\n" "$(uname -s)" "$(uname -m)" "$(getconf LONG_BIT)"')"
read -r REMOTE_OS REMOTE_ARCH REMOTE_BITS <<< "$REMOTE_INFO"

[[ "$REMOTE_OS" == "Linux" ]] || die "remote OS must be Linux (got: ${REMOTE_OS})"

case "${REMOTE_ARCH}:${REMOTE_BITS}" in
    x86_64:64|amd64:64)
        TARGET="x86_64-unknown-linux-musl"
        ;;
    aarch64:64|arm64:64)
        TARGET="aarch64-unknown-linux-musl"
        ;;
    aarch64:32|armv7l:32|armv8l:32)
        TARGET="armv7-unknown-linux-musleabihf"
        ;;
    riscv64:64)
        TARGET="riscv64gc-unknown-linux-musl"
        ;;
    *)
        die "unsupported remote architecture: ${REMOTE_ARCH} (${REMOTE_BITS}-bit)"
        ;;
esac

echo "Remote: ${REMOTE_OS} ${REMOTE_ARCH} (${REMOTE_BITS}-bit) -> ${TARGET}"

rustup target add "$TARGET" >/dev/null

echo "Building ${BIN_NAME}..."
(
    cd "$REPO_ROOT"
    cargo zigbuild \
        --manifest-path "${REPO_ROOT}/backend/Cargo.toml" \
        --release \
        --target "$TARGET"
)

BUILD_PATH="${REPO_ROOT}/backend/target/${TARGET}/release/${BIN_NAME}"
[[ -x "$BUILD_PATH" ]] || die "expected build output was not produced: ${BUILD_PATH}"

echo "Uploading ${BIN_NAME}.new..."
scp -q "$BUILD_PATH" "${HOST}:/opt/outdraw/${BIN_NAME}.new"

echo "Activating ${BIN_NAME} on ${HOST}..."
if ! ssh "$HOST" "BIN_NAME=$(printf '%q' "$BIN_NAME") bash -s" <<'REMOTE'
set -euo pipefail
cd /opt/outdraw

if [[ -f "$BIN_NAME" ]]; then
    cp -p "$BIN_NAME" "$BIN_NAME.prev"
fi
chmod +x "$BIN_NAME.new"
mv "$BIN_NAME.new" "$BIN_NAME"
sudo systemctl restart outdraw

healthy=0
for _ in $(seq 1 10); do
    if sudo systemctl is-active --quiet outdraw \
        && curl -fsS http://127.0.0.1:8080/health >/dev/null 2>&1; then
        healthy=1
        break
    fi
    sleep 1
done

if [[ "$healthy" -ne 1 ]]; then
    echo "Health check failed after restart." >&2
    sudo systemctl status outdraw 2>/dev/null || true
    journalctl -u outdraw -n 20 --no-pager 2>/dev/null || true
    exit 1
fi

echo "Outdraw is active on ${HOST}."
REMOTE
then
    echo "Deployment failed. The previous binary was kept as ${BIN_NAME}.prev." >&2
    cat >&2 <<EOF
Rollback command:
  ssh ${HOST} 'cd /opt/outdraw && if [ -f ${BIN_NAME}.prev ]; then cp -p ${BIN_NAME}.prev ${BIN_NAME} && sudo systemctl restart outdraw; fi'
EOF
    exit 1
fi

cat <<EOF
Deployment complete: ${HOST}

Useful commands:
  ssh ${HOST} 'sudo systemctl status outdraw'
  ssh ${HOST} 'journalctl -u outdraw -n 50 --no-pager'
EOF
