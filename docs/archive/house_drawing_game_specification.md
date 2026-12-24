> **Historical archive:** This document is kept for context only. Current invariants live in `AGENTS.md`, and current architecture/operations live in `docs/technical_report.md`. Some details below are outdated.

# Outdraw Collaborative Drawing Game — Specification

## 1. Concept & Objective
A minimal, asynchronous, turn-based vector drawing game for friends. Players share an infinite canvas and take turns drawing and expanding their own houses. The lighthearted competition revolves around making your house taller (and more ridiculous) than everyone else's—adding floors, treehouses, rockets, digging underneath, burning rivals' houses, and using frames to tell a sequential comic-like story.

* **Time Limit:** None. Players can take their turn at any time, even days apart.
* **Player Count:** Arbitrary number of players per game (painters and spectators).

---

## 2. Core Canvas & Drawing Tools
* **Infinite Canvas:** Minimal vector drawing interface.
* **Tools:**
  * **Pen:** Configurable color, size, and pen types (e.g., a normal uniform pen and a dynamic pen that slightly varies stroke width based on drawing speed).
  * **Eraser:** Removes existing strokes (including strokes drawn by other players).
* **Controls:**
  * **Touch:** 1 finger draws; 2 fingers pan and pinch-zoom.
  * **Desktop:** Left-click draws; `Space` + drag (or middle/right-click) pans; scroll wheel zooms.
* **Recovery ("Lost in the Void"):** Refreshing the page positions the camera at a reasonable location (e.g., the latest frame's saved coordinates or the most recent strokes).
* **Stroke Optimization:** Raw pointer events should be simplified/compressed before storage (similar to Google Keep's stroke model) to avoid data bloat.

---

## 3. Data Model & Action Semantics
Each game stores two primary ordered lists on the server:
1. **Actions List:** An ordered history of drawing actions (`stroke` and `erase`).
   * An `erase` action does not delete the original stroke from history; it is appended with the index of the erased stroke. This preserves history for playback animation.
2. **Frames List:** An ordered list of frame pointers referencing the last action index within each frame, along with:
   * The **camera viewport coordinates** captured when the frame was finalized.
   * The author/owner of the frame.
   * Timestamp of the last update.

### Undo (`Ctrl+Z`), Redo, & Smart Erase
* **Undo (`Ctrl+Z`):** Pops (deletes) the last action from the server's list rather than appending an `undo` event. Undone actions do not appear in the final playback animation.
* **Smart Erase of Most Recent Stroke:** If a player erases the *most recent stroke* in the current frame, it is treated like a `Ctrl+Z` (popped rather than appended), keeping mobile/eraser-heavy workflows fair and clean for animations.
* **Frame Boundary:** `Ctrl+Z` cannot undo past the start of the current frame.
* **Empty Frame Auto-Delete:** If a player undoes everything in an open frame (reaching the end of the previous frame), the open frame is automatically deleted and the turn lock is released.
* **Redo:** Redo history is stored strictly **client-side** in the browser. Redoing after emptying a frame will start a new frame again.

---

## 4. Turn Flow & Frame Lifecycle
Only **one player** can draw at a time.

1. **Starting a Frame:** A frame opens automatically when a player starts drawing. The client immediately contacts the server to claim the lock and verify it is allowed.
2. **Live Visibility:** Other players/spectators can see the open frame being drawn live (no spoiler hiding for now; players can draw at unpredictable hours if they want a surprise). The UI displays the time elapsed since the last update.
3. **Finishing a Frame (Camera Mode — 2-Step Interaction):**
   * **Step 1:** Clicking **"Finish Drawing"** enters **Camera Mode**, changing the UI to signal that the current viewport will be saved as the frame's historical viewpoint.
   * **Step 2:** Clicking **"Take Picture"** finalizes the frame, saves the camera coordinates, and releases the turn lock so any painter (including the same player again) can start the next frame.
4. **Reopening / Deleting a Frame:** The creator of the latest frame—or the game Host—can reopen/undo the finished frame as long as no one else has started a new frame after it. Reopening restores the player as actively drawing.
5. **Host Override (No Auto-Unlock):** There is no automatic timeout unlock for abandoned open frames. However, the **Host** can force-finish an open frame to unblock the game.

---

## 5. Playback & Viewing Modes
* **Frame Stepping:** Users can jump to the previous or next frame at any time. Painter mode is only available when viewing the latest frame. Jumping between frames can animate drawing/undoing strokes to reach the target state.
* **Mural / Comic View:** Displays multiple frames at once so users can browse the story and jump directly to a specific frame.
* **Thumbnails:** No raster thumbnails are stored on the server. Clients can rasterize frames locally on demand (and incrementally) as a future performance optimization for slower devices.

---

## 6. Architecture, Sync & Freshness
* **Frontend:** Static web application hosted on GitHub Pages.
* **Backend:** Minimal server storing games, players, actions, and frames.
* **No Batching / No Offline Storage:** Changes are sent directly without 10-second batching and without `localStorage` offline queuing (avoiding merge conflicts).
* **Error Warning:** A warning appears whenever there is an issue saving or after a reasonable timeout (5–20 seconds) so the player knows their latest strokes may not be stored.
* **Live Updates:** The app automatically detects and fetches server changes (no manual refresh required).

---

## 7. Security, Identity & Permissions
There is no sensitive/personal data—only casual drawings.

### Secret Player IDs (Capability-Based URLs)
* Games **do not** have public URLs. Access is always granted through a **Player ID**.
* **ID Format:** 128-bit random numbers encoded as 22-character Base64URL strings.
* **URL Format:** `otcova.github.io/outdraw/?<PLAYER_ID>` (using query parameters to avoid GitHub Pages 404 routing issues).
* **Swappable IDs:** Secret IDs can be rotated/swapped if leaked, invalidating the old link.
* **Auto-Open UX:** If a Player ID only belongs to **1 game** and has **painter** permissions, opening the link jumps straight into that game canvas (with an escape-hatch button in the corner to access their folder/settings).

### Usernames & Invites
* Each player has a **username** (considered a public identifier that only lets others know the player exists, granting no access permissions).
* **Invite Player Flow:** The game Host enters a username and selects the role (**painter** or **spectator**). If the username does not exist yet, the UI offers to create the new player and invite them in one step.

### Roles & Permissions
* **Spectator:** Can view assigned games (live, frame-by-frame, and mural view). Cannot draw.
* **Painter:** Can view and draw in assigned games, start frames, and reopen their own latest frame.
* **Host (per game):** The creator of the game (transferable). Can invite/remove players, configure roles, force-finish an open frame, transfer host status, or delete the game.
* **Root (global):** Full access to all games, players, and configuration on the server.