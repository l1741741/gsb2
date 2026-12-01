import test from 'node:test';
import assert from 'node:assert/strict';

import {
  ENDS,
  ERROR_CODES,
  applyAction,
  beamCells,
  beamEnds,
  createState,
  gripsOf,
  handleCells,
  isVictory,
  normalizeLevel,
  rotatedBeam,
  sweptBeamCells,
} from '../src/engine.js';
import { replay } from '../src/solver.js';

// A compact board with no obstacles and two bearers holding both ends.
function openBoard(overrides = {}) {
  const raw = {
    id: 'test-board',
    name: '测试台',
    radius: 5,
    blocked: [],
    workers: [
      { name: '甲', cell: [1, 0], grip: 'head' },
      { name: '乙', cell: [-3, 0], grip: 'tail' },
    ],
    beam: { cells: [[0, 0], [-1, 0], [-2, 0]], nose: [0, 0] },
    target: { cells: [[2, 0], [1, 0], [0, 0]], nose: [2, 0] },
    ...overrides,
  };
  return normalizeLevel(raw);
}

function cellOf(q, r) {
  return { q, r };
}

function runAll(level, state, actions) {
  let current = state;
  const results = [];
  for (const action of actions) {
    const result = applyAction(level, current, action);
    results.push(result);
    if (!result.ok) break;
    current = result.state;
  }
  return results;
}

test('a level exposes beam cells, handles and grips from the opening state', () => {
  const level = openBoard();
  const state = createState(level);
  assert.deepEqual(beamCells(state.beam), [cellOf(0, 0), cellOf(-1, 0), cellOf(-2, 0)]);
  assert.deepEqual(beamEnds(state.beam), { head: cellOf(0, 0), tail: cellOf(-2, 0) });
  assert.deepEqual(handleCells(state.beam), { head: cellOf(1, 0), tail: cellOf(-3, 0) });
  assert.deepEqual(gripsOf(state), { head: 0, tail: 1 });
  assert.equal(isVictory(state, level), false);
});

test('carrying moves the beam and both holders together', () => {
  const level = openBoard();
  const state = createState(level);
  const result = applyAction(level, state, { type: 'translate', dir: 0 });
  assert.ok(result.ok);
  assert.deepEqual(beamCells(result.state.beam), [cellOf(1, 0), cellOf(0, 0), cellOf(-1, 0)]);
  assert.deepEqual(result.state.workers.map((worker) => worker.cell), [cellOf(2, 0), cellOf(-2, 0)]);
  assert.deepEqual(gripsOf(result.state), { head: 0, tail: 1 });
});

test('victory requires both footprint and nose orientation', () => {
  const level = openBoard();
  const state = createState(level);
  const [first, second] = runAll(level, state, [
    { type: 'translate', dir: 0 },
    { type: 'translate', dir: 0 },
  ]);
  assert.ok(first.ok && second.ok);
  assert.equal(second.state.won, true);
  assert.equal(isVictory(second.state, level), true);

  // Same footprint, reversed nose is not a win.
  const reversed = normalizeLevel({
    ...{
      id: 'reversed',
      radius: 5,
      blocked: [],
      workers: [
        { name: '甲', cell: [1, 0], grip: 'head' },
        { name: '乙', cell: [-3, 0], grip: 'tail' },
      ],
      beam: { cells: [[0, 0], [-1, 0], [-2, 0]], nose: [0, 0] },
    },
    target: { cells: [[-2, 0], [-1, 0], [0, 0]], nose: [-2, 0] },
  });
  const reversedState = createState(reversed);
  assert.equal(isVictory(reversedState, reversed), false);
  assert.deepEqual(new Set(beamCells(reversedState.beam).map((cell) => `${cell.q},${cell.r}`)),
    new Set(reversed.target.cells.map((cell) => `${cell.q},${cell.r}`)));
});

test('a single bearer cannot lift the beam: support is checked per end', () => {
  const level = openBoard({
    workers: [
      { name: '甲', cell: [1, 0], grip: 'head' },
      { name: '乙', cell: [-1, 2] },
    ],
  });
  const state = createState(level);
  const translate = applyAction(level, state, { type: 'translate', dir: 0 });
  assert.equal(translate.ok, false);
  assert.equal(translate.code, ERROR_CODES.SUPPORT_REQUIRED);
  assert.match(translate.message, /两位搬运者/);
  const rotate = applyAction(level, state, { type: 'rotate', end: 'head', turns: 1 });
  assert.equal(rotate.ok, false);
  assert.equal(rotate.code, ERROR_CODES.SUPPORT_REQUIRED);
});

test('releasing and regripping must happen at the handle cell', () => {
  const level = openBoard();
  let state = createState(level);

  // Both bearers let go, then walk away from the beam.
  const releaseHead = applyAction(level, state, { type: 'release', worker: 0, end: 'head' });
  assert.ok(releaseHead.ok);
  assert.equal(gripsOf(releaseHead.state).head, null);

  const releaseTail = applyAction(level, releaseHead.state, { type: 'release', worker: 1, end: 'tail' });
  assert.ok(releaseTail.ok);

  const stepHead = applyAction(level, releaseTail.state, { type: 'move', worker: 0, dir: 1 });
  assert.ok(stepHead.ok);
  const stepTail = applyAction(level, stepHead.state, { type: 'move', worker: 1, dir: 3 });
  assert.ok(stepTail.ok);
  state = stepTail.state;

  // 甲 is at (1,1), not the head handle (1,0), so gripping is refused.
  const regrip = applyAction(level, state, { type: 'grip', worker: 0, end: 'head' });
  assert.equal(regrip.ok, false);
  assert.equal(regrip.code, ERROR_CODES.NOT_ON_HANDLE);
  // With nobody holding either end, carrying is refused.
  const carry = applyAction(level, state, { type: 'translate', dir: 0 });
  assert.equal(carry.ok, false);
  assert.equal(carry.code, ERROR_CODES.SUPPORT_REQUIRED);
});

test('translate stops on the beam destination and on the far handle', () => {
  // Target sits along the northeast row so blockers can be placed freely.
  const away = { cells: [[3, -3], [2, -2], [1, -1]], nose: [3, -3] };

  // Moving north-west puts the beam on (0,-1),(-1,-1),(-2,-1). Blocking
  // (-2,-1) catches the far tail cell, not the holders.
  const beamBlocked = openBoard({ blocked: [[-2, -1]], target: away });
  const northWest = applyAction(beamBlocked, createState(beamBlocked), { type: 'translate', dir: 4 });
  assert.equal(northWest.ok, false);
  assert.equal(northWest.code, ERROR_CODES.BLOCKED);
  assert.match(northWest.detail, /-2,-1/);

  // Moving north-east puts the beam on (1,-1),(0,-1),(-1,-1); its far tail
  // handle is (-2,-1), which is not a beam cell. The same blocked cell now
  // fails as a handle, showing the handle check is separate.
  const handleBlocked = openBoard({ blocked: [[-2, -1]], target: away });
  const northEast = applyAction(handleBlocked, createState(handleBlocked), { type: 'translate', dir: 5 });
  assert.equal(northEast.ok, false);
  assert.equal(northEast.code, ERROR_CODES.BLOCKED);
  assert.match(northEast.detail, /-2,-1/);

  // A clear direction still works.
  const open = openBoard({ target: away });
  const fine = applyAction(open, createState(open), { type: 'translate', dir: 0 });
  assert.ok(fine.ok);
});

test('translation past the board edge is rejected with the exact cell', () => {
  const level = openBoard({ radius: 3 });
  const state = createState(level);
  // Moving west would put the tail handle at (-4,0), beyond the radius-3 board.
  const over = applyAction(level, state, { type: 'translate', dir: 3 });
  assert.equal(over.ok, false);
  assert.equal(over.code, ERROR_CODES.OUT_OF_BOUNDS);
  assert.match(over.detail, /-4,0/);
});

test('rotation pivots on the head and replaces the tail cell', () => {
  const level = openBoard();
  const state = createState(level);
  const result = applyAction(level, state, { type: 'rotate', end: 'head', turns: 1 });
  assert.ok(result.ok);
  assert.deepEqual(beamCells(result.state.beam), [cellOf(0, 0), cellOf(0, -1), cellOf(0, -2)]);
  assert.deepEqual(handleCells(result.state.beam), { head: cellOf(0, 1), tail: cellOf(0, -3) });
  assert.deepEqual(result.state.workers.map((worker) => worker.cell), [cellOf(0, 1), cellOf(0, -3)]);
});

test('rotation pivots on the tail when the tail is chosen', () => {
  const level = openBoard();
  const state = createState(level);
  const result = applyAction(level, state, { type: 'rotate', end: 'tail', turns: -1 });
  assert.ok(result.ok);
  assert.deepEqual(beamCells(result.state.beam), [cellOf(0, -2), cellOf(-1, -1), cellOf(-2, 0)]);
  assert.deepEqual(handleCells(result.state.beam), { head: cellOf(1, -3), tail: cellOf(-3, 1) });
});

test('rotation rejects an obstacle in the swept area even when the endpoint footprint is clear', () => {
  // Rotating the head 60° about the head sweeps through (-1,-1) on the way.
  // Blocking that mid-sweep cell must fail although the final cells are free.
  const level = openBoard({ blocked: [[-1, -1]] });
  const state = createState(level);
  const finalBeam = rotatedBeam(state.beam, 'head', 1);
  const finalKeys = new Set(beamCells(finalBeam).map((cellValue) => `${cellValue.q},${cellValue.r}`));
  assert.ok(!finalKeys.has('-1,-1'), 'test setup: blocked cell must not be in the final pose');
  const result = applyAction(level, state, { type: 'rotate', end: 'head', turns: 1 });
  assert.equal(result.ok, false);
  assert.equal(result.code, ERROR_CODES.SWEPT_BLOCKED);
  assert.match(result.detail, /-1,-1/);
  // The state must not change on a rejected sweep.
  assert.deepEqual(beamCells(state.beam), [cellOf(0, 0), cellOf(-1, 0), cellOf(-2, 0)]);
});

test('the full 60° sweep includes intermediate cells that neither pose occupies', () => {
  const level = openBoard();
  const state = createState(level);
  const swept = sweptBeamCells(level, state.beam, 'head', 1).map((cellValue) => `${cellValue.q},${cellValue.r}`);
  assert.ok(swept.includes('-1,-1'), 'sweep must include the mid-turn cell');
  assert.ok(swept.includes('0,-2'), 'sweep must include the final tail');
});

test('a 120° turn sweeps the 60° midpoint pose, not just the two endpoints', () => {
  const level = openBoard();
  const state = createState(level);
  const oneStep = sweptBeamCells(level, state.beam, 'head', 1)
    .map((cellValue) => `${cellValue.q},${cellValue.r}`);
  const twoSteps = sweptBeamCells(level, state.beam, 'head', 2)
    .map((cellValue) => `${cellValue.q},${cellValue.r}`);
  // Every cell of the first 60° sweep lies on the 120° path.
  for (const cellValue of oneStep) assert.ok(twoSteps.includes(cellValue));
  // The 120° final pose (0,0),(1,-1),(2,-2) is not part of the 60° sweep.
  assert.ok(!oneStep.includes('1,-1'));
  assert.ok(twoSteps.includes('1,-1'));
});

test('a 120° turn stops on a cell that only the second 60° sweeps over', () => {
  // The open 60° turn is clear, but extending to 120° sweeps (2,-2)? No: the
  // head-pivoted 120° path covers (1,-2),(1,-1),(2,-2). Block (2,-2), which is
  // the final tail pose; block (1,-2), which only appears beyond the first 60°.
  const blocked = openBoard({
    blocked: [[1, -2]],
    target: { cells: [[2, 3], [1, 3], [0, 3]], nose: [2, 3] },
  });
  const state = createState(blocked);
  const sixty = applyAction(blocked, state, { type: 'rotate', end: 'head', turns: 1 });
  assert.ok(sixty.ok, 'the 60° turn must still be possible');
  const oneTwenty = applyAction(blocked, state, { type: 'rotate', end: 'head', turns: 2 });
  assert.equal(oneTwenty.ok, false);
  assert.equal(oneTwenty.code, ERROR_CODES.SWEPT_BLOCKED);
  assert.match(oneTwenty.detail, /1,-2/);
});

test('rotation stops when the sweeping shaft would pass through a non-holder', () => {
  const level = openBoard();
  const state = createState(level);
  // Both ends are held in a real two-bearer state. Simulate a third bystander
  // in the sweep corridor; the guard is part of the rule set even though the
  // campaign only ever has two bearers.
  const withBystander = {
    ...state,
    workers: [...state.workers.map((worker) => ({ ...worker })),
      { id: 2, name: '丙', cell: cellOf(-1, -1), grip: null }],
  };
  const result = applyAction(level, withBystander, { type: 'rotate', end: 'head', turns: 1 });
  assert.equal(result.ok, false);
  assert.equal(result.code, ERROR_CODES.SWEPT_WORKER);
  assert.match(result.detail, /丙/);
});

test('rotation support failure reports the missing end instead of moving', () => {
  const level = openBoard({
    workers: [
      { name: '甲', cell: [1, 0], grip: 'head' },
      { name: '乙', cell: [-1, 2] },
    ],
  });
  const state = createState(level);
  const result = applyAction(level, state, { type: 'rotate', end: 'tail', turns: 1 });
  assert.equal(result.ok, false);
  assert.equal(result.code, ERROR_CODES.SUPPORT_REQUIRED);
  assert.match(result.detail, /后/);
});

test('rotation rejects a swing that leaves the board', () => {
  const level = openBoard({ radius: 3 });
  const state = createState(level);
  // A 120-degree turn around the tail sweeps the head through cells beyond
  // the radius-3 board and must be refused.
  const result = applyAction(level, state, { type: 'rotate', end: 'tail', turns: 2 });
  assert.equal(result.ok, false);
  assert.ok([ERROR_CODES.SWEPT_OUT_OF_BOUNDS, ERROR_CODES.OUT_OF_BOUNDS].includes(result.code));
});

test('rotation stops when a bearer has no support cell after the turn', () => {
  // Rotating the head 60 degrees moves the tail handle to (0,-3). Block it so
  // the far bearer has nowhere to stand: the turn must not happen.
  const level = openBoard({ blocked: [[0, -3]] });
  const state = createState(level);
  const result = applyAction(level, state, { type: 'rotate', end: 'head', turns: 1 });
  assert.equal(result.ok, false);
  assert.equal(result.code, ERROR_CODES.BLOCKED);
  assert.match(result.detail, /0,-3/);
});

test('handoff passes an end to a bearer beside the end and swaps their cells', () => {
  // Receiver 乙 stands at (0,1): adjacent to the head (0,0) and its handle (1,0).
  const level = openBoard({
    workers: [
      { name: '甲', cell: [1, 0], grip: 'head' },
      { name: '乙', cell: [0, 1] },
    ],
  });
  const state = createState(level);
  const result = applyAction(level, state, { type: 'handoff', from: 0, to: 1, end: 'head' });
  assert.ok(result.ok);
  assert.equal(result.state.workers[1].grip, 'head');
  assert.equal(result.state.workers[0].grip, null);
  assert.deepEqual(result.state.workers[1].cell, cellOf(1, 0));
  assert.deepEqual(result.state.workers[0].cell, cellOf(0, 1));
  assert.equal(result.state.handoffs, 1);
});

test('handoff requires adjacency, a held end and a free receiver', () => {
  const far = openBoard({
    workers: [
      { name: '甲', cell: [1, 0], grip: 'head' },
      { name: '乙', cell: [-1, -2] },
    ],
  });
  const farState = createState(far);
  const notAdjacent = applyAction(far, farState, { type: 'handoff', from: 0, to: 1, end: 'head' });
  assert.equal(notAdjacent.ok, false);
  assert.equal(notAdjacent.code, ERROR_CODES.NOT_ADJACENT);

  // 乙 already holds the tail, so it cannot also receive the head.
  const busy = openBoard();
  const busyState = createState(busy);
  const receiverHolding = applyAction(busy, busyState, { type: 'handoff', from: 0, to: 1, end: 'head' });
  assert.equal(receiverHolding.ok, false);
  assert.equal(receiverHolding.code, ERROR_CODES.WORKER_HOLDING);

  // A giver with no grip cannot pass an end.
  const noGrip = openBoard();
  const noGripState = {
    ...createState(noGrip),
    workers: createState(noGrip).workers.map((worker, index) => (
      index === 0 ? { ...worker, grip: null } : worker
    )),
  };
  const released = applyAction(noGrip, noGripState, { type: 'handoff', from: 0, to: 1, end: 'head' });
  assert.equal(released.ok, false);
  assert.equal(released.code, ERROR_CODES.WORKER_FREE);
});

test('handoff respects the level handoff limit', () => {
  const level = openBoard({
    handoffLimit: 1,
    workers: [
      { name: '甲', cell: [1, 0], grip: 'head' },
      { name: '乙', cell: [0, 1] },
    ],
  });
  const state = createState(level);
  const first = applyAction(level, state, { type: 'handoff', from: 0, to: 1, end: 'head' });
  assert.ok(first.ok);
  // Now 乙 holds the head at (1,0), 甲 stands at (0,1). Hand it back.
  const second = applyAction(level, first.state, { type: 'handoff', from: 1, to: 0, end: 'head' });
  assert.equal(second.ok, false);
  assert.equal(second.code, ERROR_CODES.HANDOFF_LIMIT);
});

test('only the active bearer acts, and accepted actions pass the turn', () => {
  const level = openBoard({
    workers: [
      { name: '甲', cell: [1, 0], grip: 'head' },
      { name: '乙', cell: [-3, 0], grip: 'tail' },
    ],
  });
  const state = createState(level);
  assert.equal(state.active, 0);
  const wrongTurn = applyAction(level, state, { type: 'release', worker: 1, end: 'tail' });
  assert.equal(wrongTurn.ok, false);
  assert.equal(wrongTurn.code, ERROR_CODES.NOT_YOUR_TURN);
  const correct = applyAction(level, state, { type: 'release', worker: 0, end: 'head' });
  assert.ok(correct.ok);
  assert.equal(correct.state.active, 1);
});

test('a completed level rejects further actions until undo or restart', () => {
  const level = openBoard();
  const state = createState(level);
  const results = runAll(level, state, [
    { type: 'translate', dir: 0 },
    { type: 'translate', dir: 0 },
  ]);
  assert.ok(results[1].ok);
  const done = results[1].state;
  assert.equal(done.won, true);
  const extra = applyAction(level, done, { type: 'translate', dir: 0 });
  assert.equal(extra.ok, false);
  assert.equal(extra.code, ERROR_CODES.COMPLETED);
});

test('invalid action shapes are rejected before touching state', () => {
  const level = openBoard();
  const state = createState(level);
  for (const action of [
    null,
    {},
    { type: 'teleport' },
    { type: 'translate', dir: 6 },
    { type: 'translate', dir: 1.5 },
    { type: 'rotate', end: 'side', turns: 1 },
    { type: 'rotate', end: 'head', turns: 3 },
    { type: 'rotate', end: 'head', turns: 0 },
    { type: 'move', worker: 9, dir: 0 },
  ]) {
    const result = applyAction(level, state, action);
    assert.equal(result.ok, false, JSON.stringify(action));
  }
  // Every rejection left the original state untouched.
  assert.deepEqual(beamCells(state.beam), [cellOf(0, 0), cellOf(-1, 0), cellOf(-2, 0)]);
});

test('stored solutions replay step by step and reach victory', () => {
  const raw = {
    id: 'two-move',
    radius: 4,
    blocked: [],
    workers: [
      { name: '甲', cell: [1, 0], grip: 'head' },
      { name: '乙', cell: [-3, 0], grip: 'tail' },
    ],
    beam: { cells: [[0, 0], [-1, 0], [-2, 0]], nose: [0, 0] },
    target: { cells: [[2, 0], [1, 0], [0, 0]], nose: [2, 0] },
  };
  const level = normalizeLevel(raw);
  const state = createState(level);
  const result = replay(level, [{ type: 'translate', dir: 0 }, { type: 'translate', dir: 0 }], state);
  assert.equal(result.ok, true);
  assert.equal(result.state.won, true);
});
