# AGENTS.md — Notes for Future Agents

## Project

House Draw is a standalone collaborative turn-based vector drawing game:

- `backend/` — Rust (`axum`, `tokio`, `rusqlite` bundled, `tower-http`), SQLite WAL, compact binary actions.
- `frontend/` — Vanilla TypeScript + HTML5 Canvas 2D bundled with `rsbuild`. No UI framework or canvas library.
- `docs/` — Product specification, implementation plan, and original agent implementation guide.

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

- Secret access is always a 22-char Base64URL player token; URL format is `/?<token>`. There are no public game URLs.
- Auth is `Authorization: Bearer <token>`. Frame/action writes use `BEGIN IMMEDIATE` SQLite transactions. Players can rotate their own token via `/api/players/{id}/rotate-token`; root can rotate any player's token.
- Actions are stored as compact binary `BLOB`s. Do not store geometry as JSON or per-point rows.
- Stroke payload layout: `u8[4] color, u8 penType, u16 baseWidthX10, u16 pointCount, f32 x0, f32 y0, u8 w0, (i16 dx, i16 dy, u8 widthScale) * (N-1)`. Erase payload is `u32 targetSeq`.
- `/actions` response header: `[revision u32][truncate_to u32]` little-endian, followed by `[seq u32][kind u8][payload_len u32][payload]`.
- Undo pops server-side; redo is client-side only. Undoing an empty open frame deletes it and releases the lock. Smart erase of the latest action in the open frame behaves like undo.
- No offline drawing queueing (`localStorage`/`IndexedDB`), no server thumbnails. `localStorage` stores only UI preferences: custom colors (`house-draw.custom-colors`) and per-player keyboard shortcuts (`house-draw.shortcuts.<playerId>`). Save failures/timeouts show the persistent warning banner.
- Frontend poll interval is 4s while visible; polling pauses during active strokes, selection drags, pending writes, and animations.
- Canvas strokes use corner-aware smooth Catmull-Rom/Bezier curves (sharp turns stay crisp; smooth runs are rounded). Legacy variable-width strokes (`penType=1`) still decode/render as densely sampled round-capped capsule segments, but the dynamic-pen UI was removed; new strokes are static width.
- Custom colors are the non-palette colors that have been used or explicitly added, including canvas-picked colors and colors with alpha/opacity (`#rrggbbaa`, with checkerboard swatches). Max 14 entries (two full 7-column rows), matching the 14-color palette.
- Stroke sizes accept numeric input `0.1–6553.5` (wire format stores tenths in `u16`; no preset-size cap), with presets `3, 5, 8, 12, 18, 24`. Camera zoom range is broad (`1e-4–1e4`) and the dot grid computes a dynamic power-of-ten step to stay performant at extreme zoom.
- `frames.started_at` tracks when the current drawing began (migrated/backfilled from `updated_at` on older DBs). Active-drawing start/last-update details and host force-finish live in the clickable presence chip popover, not Game Settings. There is no drawing-number label.
- Animation playback only shows final strokes (strokes created and erased in the same frame are suppressed during the transition) unless the host enables `games.show_erased_strokes`, which reveals erased-in-frame strokes mid-animation. The setting is exposed in Game Settings and via `PATCH /api/games/{id}`.
- Host role is independent from painter/spectator membership: a host may set themselves to spectator and still manage/force-finish/transfer the game. Host badge is blue; there is no "You" badge.

## Frontend Structure

- `src/main.ts` — token routing, auto-open single painter game, folder/canvas switching.
- `src/api.ts` — fetch wrapper with 10s abort timeouts and typed API methods.
- `src/binary.ts` — stroke/action encoder/decoder, bounding boxes, `i16` overflow subdivision.
- `src/canvas/engine.ts` — DPR canvas, camera transforms, dot-grid background, viewport culling, rendering.
- `src/canvas/input.ts` — Pointer Events: 1-finger draw/erase/select, 2-finger pinch/pan, mouse Space/right-click pan (middle-click picks color), non-ctrl wheel/trackpad-scroll pans, ctrl+wheel/pinch zooms.
- `src/canvas/simplify.ts` — Ramer-Douglas-Peucker + speed-to-width mapping.
- `src/canvas/hitTest.ts` — bbox + point-to-segment eraser hit testing.
- `src/ui/game.ts` — game controller: optimistic outbox, sync/poll, undo/redo, frame stepping, configurable keyboard shortcuts, camera mode, select-tool transform commits (new strokes then erases), presence popover / force finish, animation suppression, mural/settings hooks. No auto-play loop.
- `src/ui/icons.ts` — inline SVG icon bodies + `makeIconButton`/`makeLabeledButton`/`setIcon` helpers.
- `src/ui/toolbar.ts` — bottom drawing toolbar (select, pen, eraser, canvas eyedropper, 14-color palette + custom section with plus and custom HSV/opacity picker, inline numeric stroke-size popover, labeled Finish drawing / Edit last drawing actions), camera-mode toolbar (icon-only Back, labeled Save drawing), viewfinder overlay, warning banner.
- `src/ui/playback.ts` — bottom frame stepper with arrow-only prev/next; hidden during Camera Mode.
- `src/ui/mural.ts` — client-side incremental rasterization; thumbnail transform fits a reference viewport so saved camera compositions are not clipped.
- `src/ui/folder.ts` — player games list, New Game title modal, secret-link popover (risks, view/copy, regenerate), keyboard-shortcuts modal button, RootAdmin panel (no "You" badge).
- `src/ui/settings.ts` — Game Settings modal available to all players: host-editable title (Enter saves), members with invite form last, role selectors including host (host can make self spectator), host controls (show-erased-in-animations toggle, transfer-host modal overlay with warning/options/confirm, delete), and per-player keyboard-shortcut editor.
- `src/ui/shortcuts.ts` — default keybindings, normalized capture/display/matching, per-player localStorage persistence, shared shortcut editor + folder modal.
- `src/style.css` — all styling; responsive breakpoints at `1120px` and `760px` (drawing toolbar moves to the bottom; mobile single horizontally scrollable row).

## Visual Layout / Z-Index Notes

- `.draw-canvas` sits at the base; `.viewfinder` is a child of `.game-view` (`z-index: 25`), below top controls (`40–45`) and below `.overlay-root` (`z-index: 50`).
- `.overlay-root` holds toolbar (`z-index: 36` inside its stacking context), warning banner, mural overlay, and modals. Because `.overlay-root` is a stacking context at `50`, modal/mural layers cover external top/playback controls.
- Playback bar hides in Camera Mode via `PlaybackController.setVisible`; the mural button lives in the left game title pill, not playback.
- Left pill order is: settings/config icon, separator, combined mural-icon + game-name button (clicking either opens mural), then clickable presence chip. Right pill is the whole-pill-hover user/home button. Folder header has shortcuts + secret-link buttons; header key opens the secret-link popover.
- Presence chip appears when someone else owns the open drawing (also for a spectator-host's own open drawing); clicking it opens a popover with started/last-update times and, for host/root, a Force Finish button. No current-drawing section exists in Game Settings.
- Drawing toolbar sits at bottom-center above the playback bar (`bottom: 72px`) on all widths; on mobile it is a single horizontally scrollable row and keeps an 8px gap above playback. Its popovers open above the toolbar. The camera toolbar remains top-center with the viewfinder starting below it.
- The drawing toolbar is hidden whenever drawing is unavailable (wrong turn, historical view, spectator, mural open) rather than showing disabled tools; camera mode swaps in the camera toolbar with an icon-only Back button. The labeled Finish drawing button is shown only when the current user owns the open latest drawing; Edit last drawing appears when editing the last finished drawing is allowed. The trailing toolbar separator/group is hidden when neither action is shown.
- Undo/redo/finish button visual enabled state uses stable UI capability flags (ignoring transient pending-write/blocking state) to prevent rapid blinking; action handlers still guard against concurrent writes.
- Select tool draws a blue dashed selection box with four corner scale handles and a rotation handle; transforms are previewed live and committed as new strokes followed by erases of the originals. Selection is limited to visible strokes in the current open frame.
- Middle-click anywhere on canvas picks a color. Two-finger trackpad scroll pans; ctrl+wheel/pinch zooms around cursor. Default shortcuts: V select, B pen, E eraser, I eyedropper, C color, S size, Ctrl/Cmd+Z undo, Ctrl/Cmd+Shift+Z redo, Enter finish, arrows prev/next, M mural, Ctrl/Cmd+, settings (all configurable per player).

## Visual QA Workflow (optional)

The repo was visually verified using Firefox headless + geckodriver WebDriver:

1. Start backend on `:8080` with a temp DB and seeded demo data, serve `frontend/dist` on `:3000` (`python3 -m http.server 3000 --directory dist`), start `geckodriver --port 4444`.
2. Create W3C WebDriver session (`browserName: firefox`, `-headless`), navigate to `/?<token>`, set window rect for desktop/mobile, capture `/screenshot` PNGs, and inspect folder, canvas, camera mode, mural, settings, and mobile layouts.
3. Geckodriver allows one active session at a time; delete the session before creating another.

## Docs

- `docs/house_drawing_game_specification.md` — product/UX rules.
- `docs/implementation_plan.md` — architecture and endpoint plan.
- `docs/agent_implementation_guide.md` — exact contracts, schemas, pitfalls.
