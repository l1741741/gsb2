# State effect timeline simulator (TypeScript)

A local, dependency-free command-line tool that replays a character's state effects over
integer milliseconds and prints a reconciliation sheet a combat designer can audit line by
line: what was applied/removed/refreshed, what value each attribute has after each event,
which layers feed that value, and when the next periodic tick will fire.

The motivating question — *"the cloak's move-speed expires, and a potion lands in the same
millisecond: is the potion's value part of the step before or after the expiry?"* — is
answered by the fixed phase order below and demonstrated by hand in
[`docs/hand-timeline.md`](docs/hand-timeline.md).

## Requirements

- Node.js 22.6+ (the tests and CLI run `.ts` files directly through Node's type stripping;
  no build step is needed).
- No runtime dependencies. `typescript` is a dev dependency only, used for `npm run typecheck`.

## Run it

```sh
npm test                       # 53 tests: ordering, groups, stacks, diagnostics, CLI, demo
npm run typecheck              # strict tsc, no emit
npm run demo                   # fixtures/demo.json, both report sheets
npm run timeline               # hard-coded --at times for the hand timeline
node src/cli.ts fixtures/hand-timeline.json --at 0,1499,1500,1501 --events
node src/cli.ts fixtures/hand-timeline.json --at 1500 --export "$TMPDIR/state-effects-out"
node src/cli.ts fixtures/invalid.json      # exits 1 with located diagnostics
```

CLI options:

| Option | Meaning |
| --- | --- |
| `--at <ms[,ms...]>` | Time points to snapshot (repeatable, sorted, deduplicated). The event sheet still runs to the natural end of the scenario. |
| `--events` | Print only the per-event work sheet. |
| `--points` | Print only the per-time-point reconciliation sheet. |
| `--json` | Print one machine-readable JSON document (`diagnostics`, `events`, `timePoints`). |
| `--export <dir>` | Write `events.txt`, `points.txt` and `report.json` into `<dir>`. |

Exit codes: `0` simulated (warnings may still print), `1` validation failed, `2` bad command
line.

## Scenario schema

All times are **integer milliseconds**. See `fixtures/` for complete examples.

```jsonc
{
  "baseAttributes": { "moveSpeed": 100, "attack": 50 },
  "groups": [
    { "id": "speed",  "mode": "independent" },  // every source contributes
    { "id": "attack", "mode": "strongest"  },   // only the best rank contributes
    { "id": "slot",   "mode": "single"     }    // only one layer survives at a time
  ],
  "effects": [
    {
      "id": "cloak",
      "groupId": "speed",
      "source": "cloak",              // who applied it; `apply` may override this
      "durationMs": 1500,
      "maxStacks": 1,                 // per (effect, source); default 1
      "stackCapPolicy": "refresh-oldest", // or replace-oldest / ignore
      "rank": 0,                      // strength for strongest groups; default 0
      "modifiers": [
        { "attribute": "moveSpeed", "op": "add", "value": 10 },
        { "attribute": "moveSpeed", "op": "mul", "value": 1.2 }
      ],
      "tick": {                       // optional periodic trigger
        "intervalMs": 500,
        "modifiers": [{ "attribute": "moveSpeed", "op": "add", "value": 2 }]
      }
    }
  ],
  "events": [
    { "kind": "apply",  "at": 0,    "effectId": "cloak", "source": "cloak" },
    { "kind": "remove", "at": 400,  "effectId": "cloak", "source": "cloak" },
    { "kind": "clear",  "at": 450,  "groupId": "speed" },
    { "kind": "clear",  "at": 900,  "all": true }
  ]
}
```

Notes:

- `attribute` in a modifier must be declared in `baseAttributes`.
- `mul` values must be non-negative. Multipliers are applied as `base + Σadd` first, then
  `× Πmul`, all in layer creation order, so 100 + 10 with ×1.5 is 165, not 156.
- `maxStacks` caps stacks **per (effect, source)**. At the cap, `refresh-oldest` (default)
  resets the oldest layer's expiry and tick schedule, `replace-oldest` drops it and adds a
  fresh layer, `ignore` silently does nothing. `single` groups always hold one layer.
- Tick pulse modifiers are siteless: they appear in the report as computed values but never
  persist. They are shown against the persisted value *before* the tick.

## Ordering contract

At one millisecond `T`, the simulator always runs:

1. **expire** — layers whose `expiresAt === T`
2. **remove / clear** — explicit events at `T`, interleaved in input order
3. **apply** — events at `T`, in input order
4. **tick** — periodic ticks scheduled at `T`, in layer creation order

Same-kind events at the same millisecond keep their input order. A tick exactly on the expiry
boundary is never fired because the layer is already gone in phase 1. The first tick of a new
or refreshed layer is `appliedAt + intervalMs`, and a refresh resets that schedule.

The queue is drained strictly by timestamp rather than batched, so `advanceTo(3000)`, or
`advanceTo(0)…advanceTo(3000)` one millisecond at a time, produce identical records in
identical order (covered by tests). Snapshots are taken from per-timestamp checkpoints, so
asking for a time point does not change the simulation.

## Reports

`events.txt` is ordered by processing, one block per record:

```
[ 12]   1500ms expire  -  expired cloak[L1] from "cloak"
  removed   L1 cloak "披风" group=speed source=cloak rank=0
  before    moveSpeed=100 attack=61 armor=0
  after     moveSpeed=100 attack=61 armor=0
  selected  L2, L4
  contributions:
  moveSpeed: no selected layer contributes; value is the base (or 0)
  ...
```

Each record lists `removed`/`added`/`refreshed` layers, the tick's layer and selected flag,
`before`/`after` attribute values, and for every attribute the exact selected layers and
`+`/`×` terms that produced the value. `points.txt` gives the same audit at each requested
`--at` time, plus remaining duration, tick count and last/next tick for every layer.

## Diagnostics

Validation returns findings with a severity, a stable code and a JSON path, and refuses to
simulate when any error exists. Examples:

```
[error] EVENT_EFFECT_UNKNOWN at events[0].effectId: apply references unknown effect "ghost"
[error] EFFECT_DURATION_NEGATIVE at effects[0].durationMs: durationMs must not be negative
[error] EVENT_CLEAR_TARGET_INVALID at events[1]: clear must name effectId, groupId or all:true; a source alone is not a target
[warning] WARN_TICK_SHORTER_THAN_EFFECT at effects[0].tick: first tick (200ms after apply) would land on or after expiry (100ms), so no tick fires
```

All codes are listed in `src/diagnostic-codes.ts` (e.g. `EFFECT_GROUP_UNKNOWN`,
`MODIFIER_ATTRIBUTE_UNKNOWN`, `EVENT_TARGET_AMBIGUOUS`, `EFFECT_STACKS_INVALID`,
`EFFECT_DURATION_NON_POSITIVE`). Warnings never block a run.

## API

```ts
import { validateScenario } from './src/validation.ts';
import { runScenario, Simulation } from './src/engine.ts';

const { scenario, diagnostics } = validateScenario(JSON.parse(source));
if (scenario) {
  const result = runScenario(scenario, { timePoints: [1499, 1500] });
  // or step by hand:
  const sim = new Simulation(scenario);
  sim.advanceTo(1500);
  sim.snapshot(1500);        // attributes, groups, nextTick, audit
  sim.eventRecords;          // everything processed so far
}
```

## Source layout

- `src/types.ts` — schema and report shapes.
- `src/validation.ts` — validation + normalization and all diagnostics.
- `src/engine.ts` — `Simulation`, ordering, stacking, resolution, `runScenario`.
- `src/report.ts` — text and JSON rendering.
- `src/cli.ts` — command-line wrapper.
- `fixtures/` — `hand-timeline.json` (hand-checked cases), `demo.json` (shipped sample),
  `invalid.json` (diagnostics demo).
- `docs/hand-timeline.md` — the hand calculation and reconciliation table.
- `tests/` — `node:test` suites for engine, hand timeline, CLI and report format.

## Scope / non-goals

This is a planning tool, not a combat engine: no damage, no target selection, no resource
costs, no floating point time. It models effect stacking, timing and attribute resolution
deterministically to answer bookkeeping questions. It does not render anything.
