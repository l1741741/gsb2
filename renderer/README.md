# Canvas Scene Renderer

A dependency-free JavaScript sample for drawing a small 2D scene graph with the browser's Canvas 2D API. It is intentionally a compact starting codebase, not a full game engine.

On top of the renderer baseline there is a turn-based two-robot drill, **双机协作 · 共用信号线**, in `src/cableGame.js`, `src/levels.js`, and `src/gameView.js`, with the playable page at `demo/game.html`.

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

Open `http://localhost:4173/demo/` to inspect the static scene, or `http://localhost:4173/demo/game.html` for the drill. The server runs from the renderer directory so it can serve both `demo/` and `src/` modules. The demo uses only local JavaScript and Canvas primitives.

## The drill

Two robots, A and B, alternate turns on a grid. Both spools feed one shared signal line, so the deployed cable lengths together may never exceed the level's `maxCableLength`.

Commands (every accepted command costs one turn and passes the turn to the other robot):

- `{ robot, action: 'move', direction: 'up' | 'down' | 'left' | 'right' }`
- `{ robot, action: 'release' }` — uncouple the spool, only on a release pad
- `{ robot, action: 'link' }` — couple the spool, only on a release pad

Rules:

- A coupled cable follows the robot's trail on the grid: orthogonal steps only, turning only at grid corners, never through a pillar or across a wall. Retracing a step reels that length back in, so retreating recovers budget.
- Walls are signal barriers: a robot dragging a coupled cable cannot step across a wall edge, while a released robot may walk across it on foot. Pillars block both robots and cables.
- A rejected command changes nothing: not the map, not the cables, not the turn number. `game.getState()` returns the identical object.
- The drill is won only when both robots stand on their own terminals **and** both spools are coupled with a continuous, wall-legal trail. Parking on both terminals with a detached cable is not a win.
- `describe()` returns the current turn, active robot, positions, linkage, anchors, trails, cable use against the budget, parked flags, and whether the line is currently continuous. The demo shows all of it.

The game is a pure module: no DOM, clock, or randomness. Replaying the same accepted command list on a fresh `createGame(level)` reproduces the identical state, and the demo's "重放操作记录" button does exactly that.

### Levels

- `pillar-weave` — a row of pillars forces both robots around the two remaining gaps; the shared budget is exactly the 20 cells of the reference route, so a wasted step has to be retraced (reeling the cable back in) before anything else fits.
- `reel-and-reconnect` — straight runs exceed the 8-cell budget, so both robots must release at the mid-course pads, reconnect, and finish around the wall; the reference route uses exactly 8.

`SOLUTIONS` in `src/levels.js` holds the reference command lists; the test suite replays them to prove both levels are solvable and that the naive routes fail.

### API summary

`createGame(level)` validates the level once and returns an object with `getState()`, `getHistory()`, `canUndo()`, `act(command)`, `undo()`, `restart()`, and `describe()`. `validateLevel`, `wallBetween`, `isContinuousTrail`, `cableUse`, `trailLength`, and `describeState` are exported for tests and tooling. States are frozen, plain data, so `deepEqual` between two replays is a meaningful check.

`src/gameView.js` builds the board as a pure function of the level and a state description. It uses only rectangles and line segments: grid cells, pillar blocks, release-pad squares, terminal squares, wall line segments, cable lines with square corner nubs, and robot squares with an active-turn ring. `routeText()` renders a robot's trail for the HUD.

## Renderer API

`src/scene.js` exports `group`, `rectangle`, `circle`, `line`, and `sprite` factories. Nodes can have local position, rotation, scale, opacity, visibility, and z-index. Groups draw children in ascending z-index order; equal z-index values retain insertion order.

`src/renderer.js` exports `CanvasRenderer`. A renderer accepts a Canvas 2D context and draws a root node. It clears the canvas by default; `render(root, { clear: false })` draws without clearing. The renderer does not provide a camera, update loop, input system, animation system, tile map, or asset loader.

## Evidence

The unit tests use a recording Canvas 2D context to verify the renderer's command contract. They do not substitute for browser rendering; use the demo to inspect the actual output.

`tests/game.test.js` covers turn order, pillars and walls, corner-only cable routing and reeling back, the shared cable cap (rejected moves leave state identity and turn untouched), release/link pad restrictions, the "positions alone are not a win" rule, both level solutions, undo/restart, and byte-identical replays. `tests/gameView.test.js` covers the new `line` primitive, deterministic scene output, layout math, and that the board draws only squares and line segments.
