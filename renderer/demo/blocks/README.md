# Block loading lifecycle

This page demonstrates streaming a small room grid into a scene. It is
deliberately local: text block configs, a manual clock, and a Canvas 2D view.
No network requests, assets, or third-party runtimes are involved.

## Run

From `renderer/`:

```sh
npm run build          # tsc emits dist/ (the demo page imports dist/)
npm run demo           # build + serve http://localhost:4173/demo/blocks/
```

Open `http://localhost:4173/demo/blocks/`. Serve from the renderer directory
so the page can reach both `dist/` and `src/`.

Headless checks need no browser:

```sh
npm test               # node --test, includes the replay and stale-read tests
npm run typecheck      # tsc --noEmit
npm run check:blocks   # prints every replay checkpoint and fails on a mismatch
```

`npm run check:blocks` prints, per checkpoint, the simulated time, resident
set, per-block status, visible entity counts, shared ids, edited state, and the
number of reads started / applied / discarded.

## What is on the page

The scene is three rooms side by side (`room-west`, `room-mid`, `room-east`).
The block under the party is resident together with its configured neighbours.
Crossing a boundary swaps the resident set as a whole — entering a room is not
a per-room toggle.

The preview shows:

- a band per block: grey `已卸载`, amber `加载中…`, green `已在场景`, red
  `读取失败` with its request number;
- the party marker and every visible entity exactly once;
- a HUD with per-block request number and reference count, entity count /
  reference count, shared entity ids, current edited state, failures, and the
  number of discarded stale callbacks.

Controls:

| Control | Effect |
| --- | --- |
| room select | Move the party to a room centre. Residency changes immediately. |
| `推进时间` | Advance the manual clock by the delay slider. Only reads whose due time arrived settle. |
| `跑完在途读盘` | Advance to every pending read's due time, in due order. |
| `重读当前区块` | Start a new read for the selected room (optionally flagged to fail). |
| `重试失败区块` | Re-read every failed room; other rooms keep their state. |
| delay slider | Base read delay; mid uses 60%, east 35% of it. |
| click an entity | Toggle its state (chest open, door lock, torch, coin). The edit survives unload/reload. |

## Lifecycle rules

`src/blocks/scene.ts` (`BlockScene`) owns the rules; `src/blocks/clock.ts`
(`ManualClock`) owns the timers.

1. **Residency**: `setFocus({x, y})` picks the block under the point and adds
   its `neighbours`. Newly resident blocks that are unloaded or failed start a
   read; blocks that left stop contributing at once and their in-flight read is
   invalidated.
2. **Stable ids**: an entity keeps one id across blocks. Every ready block
   contributes a *reference*, but the scene exposes at most one visible
   instance per id. `snapshot().referenceCount` counts references (so a shared
   entity can push it above `placedCount`), and `sharedIds` lists ids with
   more than one ready reference.
3. **Stale settling**: each block has a monotonic request token, bumped on
   read start and on unload. A read only applies if its token still matches and
   the block is resident. Late callbacks are counted in
   `stats.settlementsIgnored` and never enter the scene. Re-entering starts
   request #2, which settles against the current round.
4. **Persistent state**: entity state lives in a separate map keyed by stable
   id. A read only seeds state the first time an id is seen, so edits made
   before unload survive reload. Unloading one block of a shared entity does
   not remove the instance: the other ready block keeps it, and the display
   owner stays stable while it remains ready.
5. **Failures**: a failed read places nothing and does not disturb other
   blocks. `failureOf` carries the request number and reason. Retrying re-reads
   only that block; the other blocks' entities and states stay as they were.

## Files

```
src/blocks/types.ts     config, snapshot, clock and adapter types
src/blocks/clock.ts     ManualClock (deterministic timer queue) and timingFor
src/blocks/scene.ts     BlockScene: residency, ids, stale settling, state
demo/scenes/three-rooms.ts   three-room config + harness/checkpoint helpers
demo/blocks/index.html  preview page
demo/blocks/preview.ts  Canvas drawing and controls
demo/blocks/replay.ts   replay script and expectation comparison
scripts/check-blocks.ts CLI replay report
tests/blocks.test.ts    loader unit tests
tests/blocks-replay.test.ts  replay script as tests
```

## Replay script

`demo/blocks/replay.ts` is a data-driven script. Each step has an absolute
simulated time, an optional action (`focus`, `edit`, `reload`), a label, and
expected statuses, visible ids, per-id counts, edited state, shared ids,
reference count, and failure. `runReplay` drives a harness through it and
returns a checkpoint per step.

The script covers:

- `t=0` enter mid: all three blocks read.
- `t=20` back to west: east leaves residency; its read is still in flight.
- `t=40` east's read returns after unload → discarded (`settlementsIgnored` 1).
- `t=120` mid ready: shared `chest-01` appears once.
- `t=150` edit `chest-01.open`, then `door-m2.locked`.
- `t=200` back to mid: east starts a fast read, west's slow read is still out.
- `t=225` east (started later) finishes first; west still loading.
- `t=600` west finishes last: shared chest still one instance.
- `t=620` move to east: west unloads, chest stays via mid.
- `t=700`/`t=790` back to mid: west reloads, edits still apply.
- `t=790`/`t=850` retry mid read fails: failure shown on mid only.
- `t=900` retry mid; `t=1160` all three ready again, no duplicates, edits kept.

Timings in `scriptTiming` are per request: west 600 then 90, mid 120 then a
60ms failure then 260, east 40 (discarded) then 25. The late east read starts
at t=200 and settles at 225, before west's t=0 read settles at 600.
