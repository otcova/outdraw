# Outdraw — Local Frontend Build & GitHub Pages (`gh-pages`) Guide

> **Authoring Note & Limitations:** This guide was written without direct access to the live repository, local environment, or GitHub remote. Inspect the existing files (`frontend/package.json`, `frontend/rsbuild.config.ts`, `README.md`, and `.github/workflows/deploy-pages.yml`) before making changes, and verify all scripts and builds locally.

## 1. Goal

Replace the GitHub Actions Pages workflow with a simple, local-build deployment script (`ops/deploy-frontend.sh`) that builds `frontend/dist/` on the developer's machine and force-pushes a clean single-commit snapshot to the `gh-pages` branch.

This keeps GitHub Pages hosting the static frontend reliably (even if the backend server is asleep or rebooting) while removing all GitHub Actions YAML and repository-secret complexity.

## 2. Changes Required

### 2.1 Remove GitHub Actions Pages Workflow

1. Delete `.github/workflows/deploy-pages.yml`.
2. If `.github/workflows/` is now empty, remove the empty directory.

### 2.2 Create `ops/deploy-frontend.sh`

Create an executable (`chmod +x`) Bash script at `ops/deploy-frontend.sh` with the following behavior:

1. **Configuration:**
   * Default `PUBLIC_API_URL` to `https://otcova.duckdns.org` (allow overriding via environment variable, e.g., `PUBLIC_API_URL=https://... ./ops/deploy-frontend.sh`).
   * Target branch: `gh-pages`.
2. **Pre-flight checks:**
   * Verify `git` and `npm` are available.
   * Resolve `REPO_ROOT` (`git rev-parse --show-toplevel`), `REMOTE_URL` (`git -C "$REPO_ROOT" remote get-url origin`), and `SHORT_SHA` (`git -C "$REPO_ROOT" rev-parse --short HEAD`).
3. **Verify & Build (`frontend/`):**
   * Run `npm run typecheck`.
   * Run `npm test`.
   * Run `PUBLIC_API_URL="${API_URL}" npm run build`.
   * Confirm `frontend/dist/index.html` was generated.
4. **Publish to `gh-pages` without touching the working tree:**
   * Create a temporary directory with `mktemp -d` and register `trap 'rm -rf "$TMP_DIR"' EXIT`.
   * Copy `frontend/dist/.` into `$TMP_DIR/`.
   * Create `$TMP_DIR/.nojekyll` so GitHub Pages serves all static files verbatim.
   * Initialize a temporary Git repo in `$TMP_DIR` on branch `gh-pages`, commit all files (`Deploy frontend (${SHORT_SHA})`), and force-push to `"${REMOTE_URL}" "gh-pages:gh-pages"`.
   * *Note:* Because `git commit` inside a fresh temp repo needs a Git author identity, rely on the user's global `git config user.name` / `user.email` (or fall back gracefully if unset).

#### Reference Implementation (`ops/deploy-frontend.sh`)

```bash
#!/usr/bin/env bash
set -euo pipefail

# Override backend URL if needed:
#   PUBLIC_API_URL=https://example.com ./ops/deploy-frontend.sh
API_URL="${PUBLIC_API_URL:-https://otcova.duckdns.org}"
BRANCH="gh-pages"

for cmd in git npm; do
  if ! command -v "${cmd}" >/dev/null 2>&1; then
    echo "Error: '${cmd}' is required but not installed." >&2
    exit 1
  fi
done

REPO_ROOT="$(git rev-parse --show-toplevel)"
REMOTE_URL="$(git -C "${REPO_ROOT}" remote get-url origin)"
SHORT_SHA="$(git -C "${REPO_ROOT}" rev-parse --short HEAD)"

echo "1. Checking and building frontend for ${API_URL}..."
cd "${REPO_ROOT}/frontend"
npm run typecheck
npm test
PUBLIC_API_URL="${API_URL}" npm run build

if [ ! -f dist/index.html ]; then
  echo "Error: frontend/dist/index.html was not generated." >&2
  exit 1
fi

echo "2. Preparing clean publish directory..."
TMP_DIR="$(mktemp -d)"
trap 'rm -rf "${TMP_DIR}"' EXIT

cp -R dist/. "${TMP_DIR}/"
touch "${TMP_DIR}/.nojekyll"

echo "3. Pushing single-commit snapshot to '${BRANCH}' on origin..."
git -C "${TMP_DIR}" init -q -b "${BRANCH}"
git -C "${TMP_DIR}" add -A
git -C "${TMP_DIR}" commit -q -m "Deploy frontend (${SHORT_SHA})"
git -C "${TMP_DIR}" push --force "${REMOTE_URL}" "${BRANCH}:${BRANCH}"

echo "Done! Frontend deployed to '${BRANCH}' (source commit ${SHORT_SHA})."
echo "Ensure GitHub Pages is set to: Deploy from a branch -> ${BRANCH} -> / (root)."
```

### 2.3 Verify `frontend/rsbuild.config.ts`

Inspect `frontend/rsbuild.config.ts` and confirm:
* `output.assetPrefix` is `'./'` (so relative paths work at `https://otcova.github.io/outdraw/`).
* `PUBLIC_API_URL` is properly injected into the client bundle at build time.
* No changes are needed if these are already configured as described in `technical_report.md`.

### 2.4 Update Documentation

Update `README.md` (and `docs/technical_report.md` if present) to:
* Remove references to `.github/workflows/deploy-pages.yml` and GitHub Actions repository variables/secrets.
* Document the new 2-step frontend deployment:
  1. Run `./ops/deploy-frontend.sh` (optionally with `PUBLIC_API_URL=...`).
  2. One-time GitHub setting: **Settings → Pages → Build and deployment → Source: Deploy from a branch → `gh-pages` → `/ (root)`**.

## 3. Verification Checklist (What the Agent Must Run)

1. **Shell syntax check:**
   ```bash
   bash -n ops/deploy-frontend.sh
   shellcheck ops/deploy-frontend.sh   # if shellcheck is installed
   ```
2. **Frontend build & tests:**
   ```bash
   cd frontend
   npm run typecheck
   npm test
   PUBLIC_API_URL="https://otcova.duckdns.org" npm run build
   ```
3. **Inspect build output:**
   * Verify `frontend/dist/index.html` exists and references relative `./` asset paths.
4. **Do NOT force-push to the user's real `origin` remote** unless explicitly asked. Report back that the script is ready for the user to run `./ops/deploy-frontend.sh` and flip the GitHub Pages branch setting.