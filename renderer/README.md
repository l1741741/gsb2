# Hive Haul — 蜂巢搬运

A dependency-free, two-player cooperative carrying puzzle on a hexagonal grid,
built on top of the small Canvas 2D scene renderer in this directory. Two
bearers hold each end of one long, oriented beam and must set it down on a
matching base. It is not a versus game: the challenge is the carrying
choreography.

The original renderer sample is preserved unchanged under `demo/scene/` and
`src/scene.js` / `src/renderer.js`.

## Run

```sh
npm test
npm run demo
```

Open `http://localhost:4173/demo/` for the game. `http://localhost:4173/demo/scene/`
shows the original static scene preview.

Node.js 20+ for tests. No packages or remote assets.

## Rules

- **Board.** Pointy-top hex cells inside the level radius. `blocked` cells are
  walls; one-way conveyor cells carry an arrow.
- **Beam.** A straight line of cells with a nose cell. The nose makes the beam
  *oriented*: the same three cells facing the other way is a different state.
- **Bearers.** Two, taking turns. Only the active bearer walks, grips or
  releases. Each bearer grips one end from that end's **handle** cell, the cell
  one step beyond the end on the beam's axis.
- **Carrying.** `translate` and `rotate` need *both* ends held. A grip is rigid:
  when the beam moves, both holders move with it.
- **Rotation.** A 60° or 120° turn around the head or the tail. The whole shaft
  is swept continuously, so a cell the beam only grazes still blocks the turn.
  Both bearers must have a free support cell at the rotated handles.
- **Handoff.** The active bearer passes its end to the other bearer, who must
  stand next to that end and its handle. They trade cells.
- **Conveyor.** After a carrying step, a belt cell under the beam pushes the
  *whole* beam one extra cell in the arrow direction. The push is part of the
  same action: if the pushed beam or a holder cannot land, the carrying step is
  rejected as a whole and the reason is reported.
- **Victory.** The beam's footprint **and** nose orientation must match the base.

Illegal actions never mutate state; they return a code and a human-readable
reason (for example, which cell the rotation swept, or that a support is empty).

## Controls (demo)

| Input | Action |
| --- | --- |
| Arrow keys | carry the beam east / south-east / south-west / west / north-west / north-east (`←` `↓` `Q` `→` `↑` `E`) |
| `1` / `2` | turn 60° about the head clockwise / counter-clockwise |
| `4` / `5` | turn 60° about the tail clockwise / counter-clockwise |
| `Shift` + above | make the turn 120° |
| `G` | grip a free handle / release the held end |
| `Space` | hand off the held end to the other bearer |
| `U` | undo |
| `R` | restart |
| Click | select a bearer; click a neighbouring cell to walk |

Two campaign levels are provided, plus a pivot scenario (same footprint,
reversed nose, so translation alone can never win) and a conveyor bench.

## Modules

| File | Purpose |
| --- | --- |
| `src/hex.js` | axial hex math, six directions, pixel layout, rounding, rotation |
| `src/engine.js` | pure rules: level normalization, actions, sweep checks, victory |
| `src/session.js` | undo stack, restart, deterministic replay |
| `src/solver.js` | BFS and A* over game states, used by tests and the replay button |
| `src/levels.js` | campaign and scenario data |
| `demo/game.js` | Canvas painting and input wiring |

## Test coverage

`tests/` has 78 tests:

- `hex.test.js` — six-fold symmetry of the grid, direction rotation, pixel
  round-trips, pointy-top geometry.
- `engine.test.js` — carrying, support rules, grip/release/handoff, translation
  blockers, endpoint pivots, continuous 60°/120° sweeps, victory orientation.
- `conveyor.test.js` — whole-piece belt push, jam rejection with no partial move,
  sideways belts, rotation/grip not triggering belts.
- `session.test.js` — undo, restart, replay, replay error reporting.
- `levels.test.js` — both levels normalize, solve and replay; the second level
  and the pivot scenario provably require rotation.
- `symmetry.test.js` — a level and its six rotations stay consistent across the
  whole action sequence; mirrored geometry.
- `demo.test.js` — the browser controller boots, plays the stored solutions,
  handles undo/restart/scenarios, and reports illegal actions.

The demo controller test runs against a small DOM/Canvas stub because Chrome
cannot start inside this sandbox; it exercises the real module and event
handlers, but not actual GPU rendering.
