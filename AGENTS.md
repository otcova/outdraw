# AGENTS.md — Notes for Future Agents

## Project

Outdraw (formerly House Draw) is a standalone collaborative turn-based vector drawing game:

- `backend/` — Rust (`axum` with WebSockets, `tokio`, `rusqlite` bundled, `tower-http`), SQLite WAL, compact binary actions.
- `frontend/` — Vanilla TypeScript + HTML5 Canvas 2D bundled with `rsbuild`. No UI framework or canvas library.
- `docs/` — Original product specification, implementation plan, and agent implementation guide (some historical naming remains).

## Commands

```bash
# Backend
cd backend
cargo test
cargo build --release
cargo run -- --db draw.db --init-root admin   # prints root token, exits
cargo run -- --db draw.db --port 8080

# Frontend
cd frontend
npm install
npm run dev        # http://localhost:3000
npm run typecheck
npm test           # Node test runner on binary/codec/canvas helpers
npm run build      # writes frontend/dist with relative assetPrefix
```

Frontend API base is set at build/dev time via `PUBLIC_API_URL`, defaulting to `http://localhost:8080`.

## Key Invariants (do not regress)

- Secret player access is a 22-char Base64URL player token; URL format is `/?<token>`. Player tokens remain private and are never exposed to spectators.
- Each game also has a generic 22-char `share_token` for a read-only spectator link (`/?<share_token>`). Share links can only read game meta/actions and connect to realtime updates; they cannot write, open settings, access the folder, or mutate anything. Host/root can rotate a game's share link from Game Settings; the old link stops working.
- Auth is `Authorization: Bearer <token>`. Frame/action writes use `BEGIN IMMEDIATE` SQLite transactions. Players can rotate their own token via `/api/players/{id}/rotate-token`; root can rotate any player's token. Players can rename themselves via `PATCH /api/players/{id}` (root can rename any player; duplicate usernames conflict).
- Actions are stored as compact binary `BLOB`s. Do not store geometry as JSON or per-point rows.
- Stroke payload layout: `u8[4] color, u8 penType, u16 baseWidthX10, u16 pointCount, f32 x0, f32 y0, u8 w0, (i16 dx, i16 dy, u8 widthScale) * (N-1)`. Erase payload is `u32 targetSeq`.
- `/actions` response header: `[revision u32][truncate_to u32]` little-endian, followed by `[seq u32][kind u8][payload_len u32][payload]`.
- Undo pops server-side; redo is client-side only. Undoing an empty open frame deletes it and releases the lock. Smart erase of the latest action in the open frame behaves like undo. A two-finger gesture must not leave an empty open frame (frame start is deferred until stroke movement; canceled empty frames are abandoned).
- No offline drawing queueing (`localStorage`/`IndexedDB`), no server thumbnails. `localStorage` stores only UI preferences: custom colors (`outdraw.custom-colors`) and per-player keyboard shortcuts (`outdraw.shortcuts.<playerId>`), with read fallback to the legacy `house-draw.*` keys. Save failures/timeouts show the persistent warning banner.
- Realtime updates use one WebSocket per tab (`GET /api/ws?token=<player-or-share-token>`), broadcasting change notifications for games, players, and invitations. Do not reintroduce polling. Reconnect automatically with backoff; retry queued sync after active strokes/drags/writes/animations settle.
- Inviting an existing player creates a pending `invited` membership displayed in their folder for accept/decline. Newly created invited players, hosts, and transfer targets are `accepted`. Pending invitees cannot enter the game. Removing a player created by a game deletes that player only if they never drew, belong only to that game, and are not host/root, freeing the username.
- Canvas strokes use corner-aware smooth Catmull-Rom/Bezier curves (sharp turns stay crisp; smooth runs are rounded). Legacy variable-width strokes (`penType=1`) still decode/render as densely sampled round-capped capsule segments, but the dynamic-pen UI was removed; new strokes are static width.
- Custom colors are the non-palette colors that have been used or explicitly added, including canvas-picked colors and colors with alpha/opacity (`#rrggbbaa`, with checkerboard swatches). Max 14 entries (two full 7-column rows), matching the 14-color palette.
- Stroke sizes accept numeric input `0.1–6553.5` (wire format stores tenths in `u16`; no preset-size cap), with presets `3, 5, 8, 12, 18, 24`. Opening the size panel must not focus the input (avoids opening mobile keyboards); while open, keyboard digits replace the value and Enter applies it without focusing the input. Clicking/tapping the input explicitly focuses it for direct editing. Camera zoom range is broad (`1e-4–1e4`) and the dot grid computes a dynamic power-of-ten step to stay performant at extreme zoom.
- Backend crate and frontend package use the `outdraw-*` names. GameView calls the mural controller `mural` and the camera confirmation path `finishCameraFrame`/`onCameraFinish`.
- `frames.started_at` tracks when the current drawing began (migrated/backfilled from `updated_at` on older DBs). Frames also store the exact saved camera crop (`cam_w`, `cam_h`) alongside `cam_x/cam_y/cam_zoom`. Camera Mode saves the world center of the viewfinder rectangle (not the canvas center) so mural cards match the framed region exactly. Restoring a finished frame fits its saved crop fully inside the current viewport (contain fit), adapting between desktop and portrait devices without cropping. Legacy frames without crop data use the old 3:2 reference crop.
- Animation playback only shows final strokes (strokes created and erased in the same frame are suppressed during the transition) unless the host enables `games.show_erased_strokes`, which reveals erased-in-frame strokes mid-animation. The setting is exposed in Game Settings and via `PATCH /api/games/{id}`.
- Host role is independent from painter/spectator membership: a host may set themselves to spectator and still manage/force-finish/transfer the game. Host badge is blue; there is no "You" badge. Host/root force-finish opens Camera Mode for the other player's open frame and saves the chosen crop. Reopening another player's latest finished drawing as host/root claims authorship so the host can draw and finish it. Press-and-hold undo/redo buttons repeat the action.
- UI copy rules: brand is "Outdraw", root label is "Root Admin" (with space), and avoid em dashes in user-facing text. Avoid explanatory helper copy, success confirmation notices, and native browser `alert`/`confirm` dialogs. Use `confirmDialog` (`src/ui/confirm.ts`) for destructive confirmations. Error messages should be friendly (network failures say to check the server/connection, never raw "Failed to fetch").
- Buttons use `user-select: none`. Popovers/panels (color palette, custom color picker, stroke size) close with Escape. The custom color picker adds on Enter even after mouse/SV selection. Avoid disabling navigation/edit buttons during animations; jumpToFrame cancels an in-progress animation and restarts immediately.
- Escape inside an editable text input interacts with that input first: it reverts to the value captured on focus and blurs without closing the parent modal; a subsequent Escape closes the modal. Game Settings saves the game title automatically after ~700ms idle, on Enter, or on blur (no Save Title button).

## Frontend Structure

- `src/main.ts` — token routing, share-link fallback resolution, auto-open single painter game, folder/canvas switching.
- `src/api.ts` — fetch wrapper with 10s abort timeouts, friendly errors, typed API methods, share-mode read endpoints, and WebSocket URL helper.
- `src/realtime.ts` — reconnecting WebSocket notification client used by folder and game views.
- `src/binary.ts` — stroke/action encoder/decoder, bounding boxes, `i16` overflow subdivision.
- `src/canvas/engine.ts` — DPR canvas, camera transforms, dot-grid background, viewport culling, rendering, marquee preview.
- `src/canvas/camera.ts` — pure saved-crop contain-fit helper used when restoring/jumping to finished frames across viewport aspect ratios.
- `src/canvas/input.ts` — Pointer Events: 1-finger draw/erase/select, 2-finger pinch/pan, mouse Space/right-click pan (middle-click picks color), non-ctrl wheel/trackpad-scroll pans, ctrl+wheel/pinch zooms. Stroke frame creation is deferred until movement.
- `src/canvas/simplify.ts` — Ramer-Douglas-Peucker + speed-to-width mapping.
- `src/canvas/hitTest.ts` — stroke/eraser hit testing and precise `strokeIntersectsRect` geometry (centerline segments plus single-dot width; not just AABB overlap).
- `src/ui/game.ts` — game controller: optimistic outbox, realtime sync, undo/redo, frame stepping, configurable keyboard shortcuts, camera mode (author framing and host/root force-finish framing), saved-crop contain-fit restore, select-tool marquee across all visible frames and transform commits (new strokes then erases), top-right author/finish presence, author popover / force finish / edit last drawing, animation suppression, mural/settings hooks. No auto-play loop. Share viewers get a read-only spectator view.
- `src/ui/icons.ts` — inline SVG icon bodies (including `user`, `link`, `drawing`) + `brandMarkup` colored crossed-pens logo (same geometry as the supplied pens design) + `makeIconButton`/`makeLabeledButton`/`setIcon` helpers. `frontend/public/favicon.svg` uses the same pens SVG at favicon size.
- `src/ui/toolbar.ts` — bottom drawing dock controls (select, pen, eraser, canvas eyedropper, 14-color palette + custom section with plus and custom HSV/opacity picker, numeric stroke-size popover, undo/redo), camera-mode toolbar (icon-only Back, labeled Finish drawing), 3:2 viewfinder overlay, warning banner. No Finish/Edit action buttons in the drawing toolbar.
- `src/ui/playback.ts` — bottom frame stepper; compact mode hides numbers/next while drawing controls are visible, full mode shows prev/current-next when viewing finished drawings; hidden during Camera Mode. Arrow buttons are not disabled for animations.
- `src/ui/mural.ts` — client-side rasterization using each frame's saved crop; sticky white header with back arrow, centered `<Game Title> Mural`, and spectator-link copy button plus "Link copied" feedback. Shows finished drawings and an in-progress drawing card.
- `src/ui/folder.ts` — player games list, pending invitations accept/decline, New Game title modal, Player Settings (self + root per-player), header settings gear, Root Admin panel, realtime refresh. No separate secret-link popover or standalone shortcuts modal.
- `src/ui/playerSettings.ts` — shared Player Settings modal: username rename, secret link copy/regenerate with confirmation, keyboard shortcuts editor.
- `src/ui/confirm.ts` — reusable styled in-app confirmation modal (replaces `window.confirm`).
- `src/ui/settings.ts` — Game Settings modal available to all players: host-editable title (auto-saves after idle, Enter, or blur), members with invite form last, pending-invite badges, role selectors including host (host can make self spectator), Sharing section with spectator link copy + host regenerate, host controls (show-erased-in-animations toggle, transfer-host modal overlay with warning/options/confirm, delete), and per-player keyboard-shortcut editor. Created player links persist in session memory and are retrievable via member copy icons + latest link box.
- `src/ui/shortcuts.ts` — default keybindings, normalized capture/display/matching, per-player localStorage persistence (`outdraw.shortcuts.<id>`, legacy fallback), shared shortcut editor. Reset icon appears only for modified bindings; modified rows are visibly marked.
- `src/ui/utils.ts` — formatting, color, copy, URL, element helpers, and `bindTextInputEscape` for Escape-first text editing.
- `src/style.css` — all styling; responsive breakpoints at `1120px`, `760px`, `480px`, `400px`, `350px`; uses `100dvh`/safe-area handling for mobile browser chrome. Mobile drawing buttons are 32px (30px at 350px and below). The bottom dock floats centered by default; at 400px and below, only when drawing controls are visible, it expands into a full-width edge-to-edge bar with the controls centered. Playback-only bars stay small and centered. Sharing link inputs use a 150px flex basis so link rows fit one line on narrow screens.

## Visual Layout / Z-Index Notes

- `.draw-canvas` sits at the base; `.viewfinder` is a child of `.game-view` (`z-index: 25`), below top controls (`40–45`) and below `.overlay-root` (`z-index: 50`).
- `.overlay-root` holds the unified bottom dock, warning banner, mural overlay, and modals. Because `.overlay-root` is a stacking context at `50`, modal/mural layers cover external top/playback controls. Confirm dialogs are above modals.
- Playback bar hides in Camera Mode via `PlaybackController.setVisible`.
- Top-left pill order is: user/player icon (exit to folder; hidden for share viewers), settings cog, mural squares icon, plain non-button game title (no separator). The title is capped at `50dvw` on normal displays and 120px on mobile (90px at 350px and below). Top-right is reserved for: Finish drawing button while the current player owns the open drawing (hidden for share viewers), or the presence/author chip. No username is shown while drawing; the old top-right user/home pill was removed.
- Presence/author chip states: `<player> is drawing` only on the latest drawing when someone else owns the open drawing (also for a spectator-host's own open drawing), or `Drawn by <player>` for a finished/historical viewed frame (historical frames keep their author wording even while a newer drawing is in progress). Under 400px the finished chip drops the `Drawn by ` prefix and keeps the drawing icon plus author name. The finished chip uses a drawing icon and no user icon. Clicking opens a popover with Started/Drawn times; host/root get "Frame and finish" for open drawings (enters Camera Mode); the latest finisher (when allowed) gets a pen-icon "Edit last drawing" button inside the popover. No current-drawing section exists in Game Settings.
- Bottom dock (`.bottom-dock > .bottom-bar`) contains playback controls on the left and drawing tools on the right; it floats centered by default, and on narrow screens (<=400px) expands edge-to-edge only while drawing controls are present. Playback-only uses a small centered panel. Camera mode swaps in the top-center camera toolbar (Back + Finish drawing). There is no separate playback row and no scrollable mobile toolbar row.
- The drawing toolbar is hidden whenever drawing is unavailable (wrong turn, historical view, spectator, mural open, share viewer) rather than showing disabled tools. Camera mode swaps in the camera toolbar with an icon-only Back button. The camera Finish button is labeled "Finish drawing"; its tooltip clarifies it lets others see the drawing.
- Viewfinder is a centered 3:2 rectangle sized in JS to fit available viewport space; saved crop (`cam_w/cam_h`) is the viewfinder's world size (`css px / zoom`) and its world center comes from the viewfinder center, so mural cards show exactly the framed region without vertical miscentering. Legacy frames without crop data fall back to a 3:2 reference crop. Finished frames restore with contain-fit across viewport aspect ratios.
- Mural overlay uses a sticky white header (`grid 1fr auto 1fr`): back arrow left, centered title, copy-link button right with brief inline "Link copied" note. Cards show drawing number, author, and an "In progress" badge for the open frame.
- Undo/redo visual enabled state uses stable UI capability flags (ignoring transient pending-write/blocking state) to prevent rapid blinking; action handlers still guard against concurrent writes.
- Select tool draws a translucent blue marquee and selects visible strokes from all frames intersecting the rectangle using exact segment/rectangle geometry. Transform previews live and commits as new strokes followed by erases of the originals. Selection handles include four corner scale handles and a rotation handle.
- Middle-click anywhere on canvas picks a color. Two-finger trackpad scroll pans; ctrl+wheel/pinch zooms around cursor. Default shortcuts: V select, B pen, E eraser, I eyedropper, C color, S size, Ctrl/Cmd+Z undo, Ctrl/Cmd+Shift+Z redo, Enter finish, arrows prev/next, M mural, Ctrl/Cmd+, settings (all configurable per player; settings shortcut opens Player Settings in folder, Game Settings in a game, and is ignored for share viewers).

## Visual QA Workflow (optional)

The repo was visually verified using Firefox headless + geckodriver WebDriver:

1. Start backend on `:8080` with a temp DB and seeded demo data, serve `frontend/dist` on `:3000` (`python3 -m http.server 3000 --directory dist`), start `geckodriver --port 4444`.
2. Create W3C WebDriver session (`browserName: firefox`, `-headless`), navigate to `/?<token>` (or `/?<share_token>`), set window rect for desktop/mobile, capture `/screenshot` PNGs, and inspect folder, canvas, camera mode, mural, settings, share view, and mobile layouts.
3. Geckodriver allows one active session at a time; delete the session before creating another. Headless Firefox may enforce a ~500px minimum window width; check narrow layouts via computed geometry/screenshots where possible.

## Deployment & Backups

- GitHub Pages deployment is handled by `ops/deploy-frontend.sh`, which builds locally, runs frontend typecheck/tests, defaults `PUBLIC_API_URL` to `https://otcova.duckdns.org`, and force-pushes a clean single-commit snapshot of `frontend/dist` plus `.nojekyll` to the `gh-pages` branch of `origin`. GitHub Pages uses **Deploy from a branch -> `gh-pages` -> `/ (root)`**; there is no Actions workflow or repository variable/secret. The project path is `/outdraw/`, and relative assets also work locally or on a custom domain.
- Self-hosting files live in `ops/`: `setup.sh` bootstraps a Debian/Ubuntu host (Caddy, systemd, service user, sudoers, optional DuckDNS cron); `deploy.sh` auto-detects the remote arch, cross-compiles a musl binary with `cargo-zigbuild`, uploads, swaps atomically, restarts, and health-checks with rollback guidance.
- The backend supports `--bind`/`BIND_ADDR` (default `0.0.0.0`; production loopback) and `--backup-dir`/`BACKUP_DIR` (disabled by default). Backups use a dedicated SQLite connection and `VACUUM INTO`; keep daily snapshots for 14 days, one earliest-per-month snapshot for ages 15-90 days, delete older than 90 days, always keep the newest overall, and only prune strict `outdraw-YYYY-MM-DD.db` files.

## Docs

- `docs/house_drawing_game_specification.md` — product/UX rules (historical product framing).
- `docs/implementation_plan.md` — architecture and endpoint plan (historical; realtime now uses WebSockets).
- `docs/agent_implementation_guide.md` — exact contracts, schemas, pitfalls (historical; see this file for current invariants).
- `docs/technical_report.md` — self-contained technical architecture, protocol, operations, and testing report.
- `docs/deployment_backup_implementation_guide.md` — server deployment and backup implementation guide.
- `docs/frontend_github_pages_deployment_guide.md` — local frontend build and gh-pages deployment guide.
