# Clocktower Mechanism Puzzle

An offline, dependency-free demonstration of a clocktower gear-train puzzle.
The player installs cogs of different tooth counts on fixed shaft positions, and
turns one crank; two dials must reach their own targets in the same crank step.
The project builds on the small Canvas scene renderer baseline in `src/`.
Everything runs in the browser with no network access and no third-party
packages.

## Requirements

- Node.js 20 or newer for tests (the test suite uses `node --test`).
- A modern browser for the visual demo.

## Verify

From this directory:

```sh
npm test
npm run demo
```

Open `http://localhost:4173/demo/clockwork.html`. The static server runs from
this directory so it can serve `demo/` and `src/` modules. `renderer/src/` and
`demo/` contain no remote assets.

## Playing

- Pick a cog from **可用齿轮**, then click a free mount (dashed socket) on the
  plate to install it. Clicking a mounted cog picks it back up.
- Turn the crank one detent left or right, or use the three-turn button.
  Keyboard: `←`/`→` turn, `Z` undo, `R` reset, `Space` replay.
- A dial counts only when it is exactly on its target. Both dials must be on
  target after the same number of crank turns.
- Empty branches do not turn. If a closed loop's tooth ratios contradict each
  other, the whole rigid group jams: the crank refuses to move and those dials
  report no reading.
- **保存玩法记录** stores the action log in `localStorage`; **导出 JSON** and
  **导入 JSON** move the same record between browsers. Replay applies the
  recorded actions in order on a fresh game and does not depend on frames.

## How it is modeled

`src/clockwork/` contains the whole puzzle:

- `rational.js` — exact rational arithmetic over BigInt. Rotations are signed
  rational turns, dial readings are exact rational ticks, and floating point is
  used only to draw.
- `level.js` — level schema and validation (shafts, mounts, meshes, cogs,
  crank, dials).
- `mechanism.js` — the solver. Each mount on a shaft turns at the same rate; a
  mesh is active only when both mounts carry cogs. An external mesh reverses
  direction and scales by `teeth_own / teeth_other`. Components joined by
  active meshes are propagated from the crank; a closed loop that disagrees
  with that propagation marks the component `locked`.
- `game.js` — deterministic state machine, undo/reset, and replayable records.
  State is only ever changed by discrete actions (`place`, `remove`, `crank`);
  the win check is recomputed from exact readings every time and is never
  latched.
- `levels.js` — three original levels plus their verified solutions and a
  deliberately contradictory configuration for the loop level.
- `render.js` — Canvas drawing for the plate, gears, dials, direction arcs and
  mesh ratios. It only draws the state it is given.

## The three levels

1. **哨塔的钟** — two independent branches from one crank. Both dials require
   exactly three crank turns; one and two turns miss both targets. One dial can
   be on target while the other is not, and that does not win.
2. **铸钟坊的闭环** — a main chain plus a parallel loop. Leaving the loop empty
   works; mounting both loop gears with matching ratios also works. A
   mismatched loop jams the crank and disables the dials until a cog is removed.
3. **双钟联动** — a crank branch to the west shaft and a two-mesh chain through
   an idler to the east shaft. The east dial advances by `32/3` ticks per crank,
   so it is fractional for two turns and only lands on an integer tick (8) on
   the third. That exercises the exact-period boundary.

## Tests

`tests/clockwork.test.js` covers:

- exact rational arithmetic, including a tenths sum that floats get wrong;
- `wrapTicks` boundaries in both directions, including negative readings;
- disconnected branches staying still and reporting no usable dial;
- direction parity and ratio multiplication across one and two meshes;
- contradictory closed loops jamming, reporting their cycle, and unlocking when
  one loop cog is removed;
- the tutorial needing exactly three turns, and the win not being latched when
  a fourth turn leaves the targets;
- fractional-rate dials being off-target until the exact period boundary;
- undo, reset, and replay reproducing the exact final state;
- shipped levels validating and every shipped solution solving.

The tests are logic-only. Browser checks were also run against the demo with
headless Chrome; the screenshots used for that check are not part of the
repository.

## Baseline

The original `src/scene.js` / `src/renderer.js` small scene-graph sample and its
demo at `demo/index.html` are unchanged. `demo/clockwork.html` is a separate
page for this puzzle.
