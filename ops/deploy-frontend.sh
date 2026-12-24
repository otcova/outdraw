#!/usr/bin/env bash
#
# Build the frontend locally and publish a clean single-commit snapshot to
# the gh-pages branch of the origin remote.
#
# PUBLIC_API_URL is required:
#   PUBLIC_API_URL=https://example.com ./ops/deploy-frontend.sh
set -euo pipefail

if [[ -z "${PUBLIC_API_URL:-}" ]]; then
    echo "Usage: PUBLIC_API_URL=https://api.example.com $0" >&2
    exit 2
fi
API_URL="${PUBLIC_API_URL}"
BRANCH="gh-pages"
SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"

for cmd in git npm; do
    if ! command -v "${cmd}" >/dev/null 2>&1; then
        echo "Error: '${cmd}' is required but not installed." >&2
        exit 1
    fi
done

if ! REPO_ROOT="$(git -C "${SCRIPT_DIR}/.." rev-parse --show-toplevel 2>/dev/null)"; then
    echo "Error: could not resolve the repository root." >&2
    exit 1
fi

if ! REMOTE_URL="$(git -C "${REPO_ROOT}" remote get-url origin 2>/dev/null)"; then
    echo "Error: the 'origin' remote is not configured." >&2
    exit 1
fi

SHORT_SHA="$(git -C "${REPO_ROOT}" rev-parse --short HEAD)"
FRONTEND_DIR="${REPO_ROOT}/frontend"
DIST_DIR="${FRONTEND_DIR}/dist"

echo "1. Checking and building frontend for ${API_URL}..."
cd "${FRONTEND_DIR}"
npm run typecheck
npm test
PUBLIC_API_URL="${API_URL}" npm run build

if [[ ! -f "${DIST_DIR}/index.html" ]]; then
    echo "Error: frontend/dist/index.html was not generated." >&2
    exit 1
fi

echo "2. Preparing clean publish directory..."
TMP_DIR="$(mktemp -d)"
trap 'rm -rf "${TMP_DIR}"' EXIT

cp -R "${DIST_DIR}/." "${TMP_DIR}/"
touch "${TMP_DIR}/.nojekyll"

echo "3. Pushing single-commit snapshot to '${BRANCH}' on origin..."
git -C "${TMP_DIR}" init -q -b "${BRANCH}"
git -C "${TMP_DIR}" add -A

# A fresh temp repo still inherits global Git identity. Fall back to a local
# deploy identity only when the user has not configured one.
if [[ -z "$(git -C "${TMP_DIR}" config user.name || true)" ]]; then
    git -C "${TMP_DIR}" config user.name "Outdraw Deploy"
fi
if [[ -z "$(git -C "${TMP_DIR}" config user.email || true)" ]]; then
    git -C "${TMP_DIR}" config user.email "outdraw-deploy@localhost"
fi

git -C "${TMP_DIR}" commit -q -m "Deploy frontend (${SHORT_SHA})"
git -C "${TMP_DIR}" push --force "${REMOTE_URL}" "${BRANCH}:${BRANCH}"

echo "Done! Frontend deployed to '${BRANCH}' (source commit ${SHORT_SHA})."
echo "Ensure GitHub Pages is set to: Deploy from a branch -> ${BRANCH} -> / (root)."
