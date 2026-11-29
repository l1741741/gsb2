# Canvas Scene Renderer

A dependency-free JavaScript sample for drawing a small 2D scene graph with the browser's Canvas 2D API. It is intentionally a compact starting codebase, not a full game engine.

The repository also contains a complete turn-based puzzle built on the renderer: two maintenance robots (`demo/`) share one signal line and must reach both terminals at the same time while the line stays continuous.

## Requirements

- Node.js 20 or newer for tests.
- A modern browser for the visual demo.
- No third-party packages or remote assets.

## Verify

From this directory:

```sh
npm test
npm run demo
```

Open `http://localhost:4173/demo/` to play the puzzle. The server runs from the renderer directory so it can serve both `demo/` and `src/` modules. The demo uses only local JavaScript and Canvas primitives.

## Robot puzzle

- `src/levels.js` — two grid levels, walls, corner posts (the only cells where the signal line may bend), jack points (the only cells where the line can be released or reconnected), terminals and the maximum line length.
- `src/engine.js` — a pure, deterministic state machine. The cable is the full cell-by-cell path from robot A to robot B, so `cable.length - 1` is the used line length. Every illegal action (wall, board edge, bend away from a post, over-length move, release/reconnect outside a jack, non-active robot, post-win move) returns the same state reference, leaving the map, cable and turn number untouched.
- Backtracking along the cable retracts it: moving onto the previous endpoint removes that vertex and frees the line length, including corners previously laid around posts.
- A released robot walks freely without moving the retained cable; it can only reconnect at a jack, along a straight, wall-free line.
- Winning requires both robots on their terminals **and** both ends linked with one continuous valid cable — positions alone never win.
- `src/view.js` — translates engine state into the scene graph using only rectangles, circles and polylines.
- `demo/main.js` — turn counter, used/max line length, live cable path, undo (history stack), restart and a deterministic replay check that re-applies the recorded action string and compares the result field-by-field.
- `tests/solve.mjs` — a BFS oracle used during level design to confirm each level is solvable and to measure the minimum cable length any connected solution needs.

## Current API

`src/scene.js` exports `group`, `rectangle`, `circle`, `polyline`, and `sprite` factories. Nodes can have local position, rotation, scale, opacity, visibility, and z-index. Groups draw children in ascending z-index order; equal z-index values retain insertion order.

`src/renderer.js` exports `CanvasRenderer`. A renderer accepts a Canvas 2D context and draws a root node. It clears the canvas by default; `render(root, { clear: false })` draws without clearing. The renderer does not provide a camera, update loop, input system, animation system, tile map, or asset loader.

## Evidence

The unit tests use a recording Canvas 2D context to verify the renderer's command contract, and the engine tests cover turn alternation, post-restricted bends, wall and edge rejection without advancing the turn, cable retraction, maximum line length, release/reconnect at jacks, win conditions that require a continuous cable, and deterministic replay. They do not substitute for browser rendering; use the demo to inspect the actual output.
