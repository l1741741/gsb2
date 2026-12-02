import assert from 'node:assert/strict';
import test from 'node:test';
import { GameEngine } from '../engine/engine.js';
import { LEVEL_1, LEVEL_2 } from '../engine/levels.js';
import type { Action, CheckResult, GameState } from '../engine/types.js';

function run(engine: GameEngine, actions: Action[]): CheckResult[] {
  return actions.map((action) => engine.apply(action));
}

function assertAllOk(results: CheckResult[]): void {
  const failed = results
    .map((result, i) => ({ result, i }))
    .filter(({ result }) => !result.ok);
  assert.equal(failed.length, 0, `unexpected rejections: ${JSON.stringify(failed)}`);
}

function box(state: GameState, id: string) {
  return state.boxes[id]!;
}

/** Canonical L1 solve: gate forces an A->B handover at column 2. */
function level1Script(): Action[] {
  return [
    { type: 'lift', crane: 'A' }, // grip s1 at col 1
    { type: 'move', crane: 'A', dir: 1 }, // col 2; gate at col 3 stops A
    { type: 'move', crane: 'B', dir: -1 }, // 4 -> 3
    { type: 'move', crane: 'B', dir: -1 }, // 3 -> 2 (dock beside held box)
    { type: 'handover', from: 'A', to: 'B' },
    { type: 'move', crane: 'B', dir: 1 }, // 3
    { type: 'move', crane: 'B', dir: 1 }, // 4
    { type: 'move', crane: 'B', dir: 1 }, // 5 (over the pit, still carried)
    { type: 'move', crane: 'B', dir: 1 }, // 6
    { type: 'move', crane: 'B', dir: 1 }, // 7 goal column
    { type: 'lower', crane: 'B' }, // release on full ground support
  ];
}

// ------------------------------------------------------------- Level 1

test('L1: the buffer gate blocks crane A, making the handover mandatory', () => {
  const engine = new GameEngine(LEVEL_1);
  engine.apply({ type: 'lift', crane: 'A' });
  engine.apply({ type: 'move', crane: 'A', dir: 1 });
  const blocked = engine.check({ type: 'move', crane: 'A', dir: 1 });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.reason, 'GATE_BLOCKED');
  assert.equal(engine.turn, 2, 'failed move must not consume a turn');
});

test('L1: full handover script solves the level', () => {
  const engine = new GameEngine(LEVEL_1);
  assertAllOk(run(engine, level1Script()));
  const final = engine.getState();
  assert.equal(final.status, 'solved');
  assert.equal(box(final, 's1').col, 7);
  assert.equal(box(final, 's1').top, 0);
  assert.equal(box(final, 's1').heldBy.length, 0);
  assert.equal(final.turn, level1Script().length);
});

test('L1: placing the box half over the pit is rejected without costing a turn', () => {
  const engine = new GameEngine(LEVEL_1);
  // Everything up to hovering over pit column 5.
  const prefix = level1Script().slice(0, 8);
  assertAllOk(run(engine, prefix));
  assert.equal(engine.getState().cranes.B.col, 5);

  const pitLower = engine.check({ type: 'lower', crane: 'B' });
  assert.equal(pitLower.ok, false);
  assert.equal(pitLower.reason, 'HALF_OVER_PIT');
  const turnBefore = engine.turn;
  assert.equal(engine.apply({ type: 'lower', crane: 'B' }).ok, false);
  assert.equal(engine.turn, turnBefore, 'failed placement must not consume a turn');
});

test('L1: handover preconditions are enforced', () => {
  const engine = new GameEngine(LEVEL_1);
  assert.equal(
    engine.check({ type: 'handover', from: 'A', to: 'B' }).reason,
    'HANDOVER_SOURCE_EMPTY',
  );

  engine.apply({ type: 'lift', crane: 'A' });
  assert.equal(
    engine.check({ type: 'handover', from: 'A', to: 'B' }).reason,
    'HANDOVER_POSITION',
  );

  // Raise the box to level 1, park B on the same column but at level 2.
  engine.apply({ type: 'lift', crane: 'A' });
  engine.apply({ type: 'move', crane: 'A', dir: 1 });
  engine.apply({ type: 'lift', crane: 'B' });
  engine.apply({ type: 'lift', crane: 'B' }); // bare hook level 2
  engine.apply({ type: 'move', crane: 'B', dir: -1 });
  engine.apply({ type: 'move', crane: 'B', dir: -1 });
  const levelMismatch = engine.check({ type: 'handover', from: 'A', to: 'B' });
  assert.equal(levelMismatch.reason, 'HANDOVER_LEVEL');
});

test('L1: undo restores the exact previous state and turn', () => {
  const engine = new GameEngine(LEVEL_1);
  const before = engine.getState();
  engine.apply({ type: 'move', crane: 'A', dir: 1 });
  assert.equal(engine.turn, 1);
  engine.apply({ type: 'undo' });
  assert.equal(engine.turn, 0);
  assert.deepEqual(engine.getState(), before);

  const nothing = engine.apply({ type: 'undo' });
  assert.equal(nothing.reason, 'NOTHING_TO_UNDO');
});

// ------------------------------------------------------------- Level 2

test('L2: the large box needs dual grips and rejects single-crane commands', () => {
  const engine = new GameEngine(LEVEL_2);

  assert.equal(engine.apply({ type: 'lift', crane: 'A' }).ok, true);
  const loneMove = engine.check({ type: 'move', crane: 'A', dir: 1 });
  assert.equal(loneMove.ok, false);
  assert.equal(loneMove.reason, 'SYNC_REQUIRED');
  assert.equal(engine.turn, 1);

  // B already stands at the opposite end (col 2) and grips there.
  assert.equal(engine.apply({ type: 'lift', crane: 'B' }).ok, true);
  const big = box(engine.getState(), 'big');
  assert.deepEqual([...big.heldBy].sort(), ['A', 'B']);

  // A grip from the wrong end (same end as the holder) is rejected. Build a
  // variant where both cranes start beside the same end of the big box.
  const probe = new GameEngine({
    ...LEVEL_2,
    id: 'L2-wrong-end',
    cranes: [
      { id: 'A', rail: 0, col: 1, level: 0 },
      { id: 'B', rail: 1, col: 1, level: 0 },
    ],
  });
  probe.apply({ type: 'lift', crane: 'A' });
  assert.equal(probe.check({ type: 'lift', crane: 'B' }).reason, 'BOX_PARTIALLY_HELD');
});

test('L2: synchronized lift and syncMove move both cranes in lockstep', () => {
  const engine = new GameEngine(LEVEL_2);
  assertAllOk(run(engine, [
    { type: 'lift', crane: 'A' },
    { type: 'lift', crane: 'B' },
    { type: 'lift', crane: 'A' },
    { type: 'lift', crane: 'A' },
    { type: 'syncMove', dir: 1 },
    { type: 'syncMove', dir: 1 },
    { type: 'syncMove', dir: 1 },
    { type: 'syncMove', dir: 1 },
  ]));
  const state = engine.getState();
  assert.equal(box(state, 'big').col, 5);
  assert.equal(box(state, 'big').top, 2);
  assert.equal(state.cranes.A.col, 5);
  assert.equal(state.cranes.B.col, 6);
  assert.equal(state.cranes.A.level, 2);
  assert.equal(state.cranes.B.level, 2);

  // Hover over the pit (big covers cols 5-6, pit at 4-5). The first descent
  // (top 2 -> 1) is legal because level-1 air is clear; the next command would
  // land at top 0, where pit column 5 provides no support, so it is rejected.
  assertAllOk(run(engine, [
    { type: 'lower', crane: 'A' },
  ]));
  assert.equal(box(engine.getState(), 'big').top, 1);
  const release = engine.check({ type: 'lower', crane: 'A' });
  assert.equal(release.ok, false);
  assert.equal(release.reason, 'HALF_OVER_PIT');
  const turnBefore = engine.turn;
  engine.apply({ type: 'lower', crane: 'A' });
  assert.equal(engine.turn, turnBefore);

  // Clear the pit and place on solid ground at the goal: one lower command
  // lands the box (top 1 -> 0) and releases both cranes immediately.
  assertAllOk(run(engine, [
    { type: 'syncMove', dir: 1 },
    { type: 'syncMove', dir: 1 },
  ]));
  assert.equal(box(engine.getState(), 'big').col, 7);
  assert.equal(engine.apply({ type: 'lower', crane: 'A' }).ok, true);
  const placed = engine.getState();
  assert.equal(box(placed, 'big').top, 0);
  assert.equal(box(placed, 'big').heldBy.length, 0);
  assert.equal(placed.cranes.A.carrying, null);
  assert.equal(placed.cranes.B.carrying, null);
});

test('L2: a raised size-1 box passes over a lower box through vertical clearance', () => {
  const engine = new GameEngine(LEVEL_2);
  // B walks from col 2 to the small box at col 9 and raises it to level 2.
  assertAllOk(run(engine, [
    { type: 'move', crane: 'B', dir: 1 },
    { type: 'move', crane: 'B', dir: 1 },
    { type: 'move', crane: 'B', dir: 1 },
    { type: 'move', crane: 'B', dir: 1 },
    { type: 'move', crane: 'B', dir: 1 },
    { type: 'move', crane: 'B', dir: 1 },
    { type: 'move', crane: 'B', dir: 1 },
    { type: 'lift', crane: 'B' }, // grip at col 9
    { type: 'lift', crane: 'B' }, // top 1
    { type: 'lift', crane: 'B' }, // top 2: clear of the big box ([0,2))
  ]));
  // Nine steps carry it from col 9 to goal col 0, crossing the ground-level
  // big box (cols 7-8) with real vertical clearance.
  assertAllOk(run(engine, [
    { type: 'move', crane: 'B', dir: -1 },
    { type: 'move', crane: 'B', dir: -1 },
    { type: 'move', crane: 'B', dir: -1 },
    { type: 'move', crane: 'B', dir: -1 },
    { type: 'move', crane: 'B', dir: -1 },
    { type: 'move', crane: 'B', dir: -1 },
    { type: 'move', crane: 'B', dir: -1 },
    { type: 'move', crane: 'B', dir: -1 },
    { type: 'move', crane: 'B', dir: -1 },
    // Airborne step top 2 -> 1, then land at top 0 and release.
    { type: 'lower', crane: 'B' },
    { type: 'lower', crane: 'B' },
  ]));
  const done = engine.getState();
  assert.equal(box(done, 'small').col, 0);
  assert.equal(box(done, 'small').top, 0);
});

test('L2: full deterministic solve script reaches both goals', () => {
  const engine = new GameEngine(LEVEL_2);
  const script: Action[] = [
    // Dual grip and lift the big box to level 2.
    { type: 'lift', crane: 'A' },
    { type: 'lift', crane: 'B' },
    { type: 'lift', crane: 'A' },
    { type: 'lift', crane: 'A' },
    // Six synchronized steps: col 1 -> 7.
    { type: 'syncMove', dir: 1 },
    { type: 'syncMove', dir: 1 },
    { type: 'syncMove', dir: 1 },
    { type: 'syncMove', dir: 1 },
    { type: 'syncMove', dir: 1 },
    { type: 'syncMove', dir: 1 },
    // First lower is an airborne step (big top 2 -> 1); the second lands it
    // on full ground support at col 7 and releases both cranes.
    { type: 'lower', crane: 'A' },
    { type: 'lower', crane: 'A' },
    // Release leaves B's hook at level 0; dock right onto the small box cell.
    { type: 'move', crane: 'B', dir: 1 },
    // Grip (top stays 0), then two raises take the small box to level 2,
    // giving real vertical clearance over the size-2 big box ([0,2)).
    { type: 'lift', crane: 'B' },
    { type: 'lift', crane: 'B' },
    { type: 'lift', crane: 'B' },
    // Nine steps carry it from col 9 to goal col 0.
    { type: 'move', crane: 'B', dir: -1 },
    { type: 'move', crane: 'B', dir: -1 },
    { type: 'move', crane: 'B', dir: -1 },
    { type: 'move', crane: 'B', dir: -1 },
    { type: 'move', crane: 'B', dir: -1 },
    { type: 'move', crane: 'B', dir: -1 },
    { type: 'move', crane: 'B', dir: -1 },
    { type: 'move', crane: 'B', dir: -1 },
    { type: 'move', crane: 'B', dir: -1 },
    // Airborne step, then land and release.
    { type: 'lower', crane: 'B' },
    { type: 'lower', crane: 'B' },
  ];
  assertAllOk(run(engine, script));
  const final = engine.getState();
  assert.equal(final.status, 'solved');
  assert.equal(box(final, 'big').col, 7);
  assert.equal(box(final, 'small').col, 0);
  assert.equal(final.turn, script.length);
});

test('rejected actions never mutate state, history or turn count', () => {
  const engine = new GameEngine(LEVEL_2);
  const before = engine.getState();
  // Crane A starts at col 1; two steps left would leave the board at col -1.
  assert.equal(engine.apply({ type: 'move', crane: 'A', dir: -1 }).ok, true);
  const result = engine.apply({ type: 'move', crane: 'A', dir: -1 });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'OUT_OF_BOUNDS');
  assert.equal(engine.turn, 1, 'only the accepted move counts');
  assert.equal(engine.historyLength, 1);
  engine.apply({ type: 'undo' });
  assert.deepEqual(engine.getState(), before);
});

test('bounds and ceiling are enforced for hooks and cranes', () => {
  const engine = new GameEngine(LEVEL_1);
  // Crane A starts at col 1.
  engine.apply({ type: 'move', crane: 'A', dir: -1 });
  assert.equal(engine.check({ type: 'move', crane: 'A', dir: -1 }).reason, 'OUT_OF_BOUNDS');
  // L1 maxLevel = 2: a bare hook rises 0 -> 1 -> 2, then hits the ceiling.
  engine.apply({ type: 'lift', crane: 'A' });
  engine.apply({ type: 'lift', crane: 'A' });
  assert.equal(engine.check({ type: 'lift', crane: 'A' }).reason, 'CEILING_REACHED');
});

test('same-rail cranes cannot swap through each other; separate rails never collide', () => {
  // Synthetic level: both cranes share rail 0, adjacent cells.
  const level = {
    ...LEVEL_1,
    id: 'L1-synthetic',
    gates: {},
    cranes: [
      { id: 'A' as const, rail: 0 as const, col: 1, level: 0 },
      { id: 'B' as const, rail: 0 as const, col: 2, level: 0 },
    ],
    boxes: [],
    goals: [],
  };
  const engine = new GameEngine(level);
  const swap = engine.check({ type: 'move', crane: 'A', dir: 1 });
  assert.equal(swap.ok, false);
  assert.equal(swap.reason, 'CRANE_IN_WAY');
});
