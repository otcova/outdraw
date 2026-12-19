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
- No offline queueing (`localStorage`/`IndexedDB`), no server thumbnails. Save failures/timeouts show the persistent warning banner.
- Frontend poll interval is 4s while visible; polling pauses during active strokes, pending writes, and animations.
- Canvas strokes use smooth Catmull-Rom/Bezier curves (not raw polylines). The dynamic pen's `widthScale` rises with speed (slow ~64, fast ~220) and is interpolated along the curve.

## Frontend Structure

- `src/main.ts` — token routing, auto-open single painter game, folder/canvas switching.
- `src/api.ts` — fetch wrapper with 10s abort timeouts and typed API methods.
- `src/binary.ts` — stroke/action encoder/decoder, bounding boxes, `i16` overflow subdivision.
- `src/canvas/engine.ts` — DPR canvas, camera transforms, dot-grid background, viewport culling, rendering.
- `src/canvas/input.ts` — Pointer Events: 1-finger draw/erase, 2-finger pinch/pan, mouse/Space/middle/right pan, wheel zoom.
- `src/canvas/simplify.ts` — Ramer-Douglas-Peucker + speed-to-width mapping.
- `src/canvas/hitTest.ts` — bbox + point-to-segment eraser hit testing.
- `src/ui/game.ts` — game controller: optimistic outbox, sync/poll, undo/redo, frame stepping (buttons + arrow keys), camera mode, mural/settings hooks. No auto-play loop.
- `src/ui/icons.ts` — inline SVG icon bodies + `makeIconButton`/`makeLabeledButton`/`setIcon` helpers.
- `src/ui/toolbar.ts` — floating drawing toolbar (icon tools, swatch/custom color popover, preset stroke-size popover with visual gauge, labeled Finish drawing / Edit last picture actions), camera-mode toolbar (labeled Back / Take picture), viewfinder overlay, warning banner.
- `src/ui/playback.ts` — bottom frame stepper with arrow-only prev/next; hidden during Camera Mode.
- `src/ui/mural.ts` — client-side incremental rasterization; thumbnail transform fits a reference viewport so saved camera compositions are not clipped.
- `src/ui/folder.ts` — player games list + self new-link button + Root panel.
- `src/ui/settings.ts` — Settings modal.
- `src/style.css` — all styling; responsive breakpoints at `1120px` (toolbar drops below top row) and `760px` (mobile single scrollable toolbar row).

## Visual Layout / Z-Index Notes

- `.draw-canvas` sits at the base; `.viewfinder` is a child of `.game-view` (`z-index: 25`), below top controls (`40–45`) and below `.overlay-root` (`z-index: 50`).
- `.overlay-root` holds toolbar (`z-index: 36` inside its stacking context), warning banner, mural overlay, and modals. Because `.overlay-root` is a stacking context at `50`, modal/mural layers cover external top/playback controls.
- Playback bar hides in Camera Mode via `PlaybackController.setVisible`; the mural button lives in the top-right game title pill, not playback.
- Top-left pill holds the grid home button with the player's username; top-right pill holds the game title + settings/mural buttons. Presence sits beside the top-left pill.
- Toolbar sits at top-center on wide screens (`top: 12px`) and drops below the top row at `<= 1120px`; on mobile (`<= 760px`) it is a single horizontally scrollable row (`overflow-x: auto`). The viewfinder starts below the toolbar.
- There is no elapsed-time/status chip; a compact presence chip appears beside the top-left user/home pill only when another player owns the open frame.
- The labeled Finish drawing button is shown only when the current user owns the open latest frame; Edit last picture appears when editing the last finished frame is allowed. The trailing toolbar separator/group is hidden when neither action is shown.
- Stroke size uses fixed presets (3, 5, 8, 12, 18, 24) in a gauge popover; the toolbar gauge dot reflects the selected size without changing button width.

## Visual QA Workflow (optional)

The repo was visually verified using Firefox headless + geckodriver WebDriver:

1. Start backend on `:8080` with a temp DB and seeded demo data, serve `frontend/dist` on `:3000` (`python3 -m http.server 3000 --directory dist`), start `geckodriver --port 4444`.
2. Create W3C WebDriver session (`browserName: firefox`, `-headless`), navigate to `/?<token>`, set window rect for desktop/mobile, capture `/screenshot` PNGs, and inspect folder, canvas, camera mode, mural, settings, and mobile layouts.
3. Geckodriver allows one active session at a time; delete the session before creating another.

## Docs

- `docs/house_drawing_game_specification.md` — product/UX rules.
- `docs/implementation_plan.md` — architecture and endpoint plan.
- `docs/agent_implementation_guide.md` — exact contracts, schemas, pitfalls.
