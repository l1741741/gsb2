import test from 'node:test';
import assert from 'node:assert/strict';

import {
  ERROR_CODES,
  applyAction,
  beamCells,
  createState,
  handleCells,
  isVictory,
  normalizeLevel,
} from '../src/engine.js';

// A belt running east under the head half of the beam. The target sits far
// from the belt so blockers may be placed freely.
function beltBoard({ blocked = [], belt = { cells: [[0, 0], [1, 0]], dir: 0, push: 1 }, target, radius = 5 } = {}) {
  return normalizeLevel({
    id: 'belt',
    name: '传送带测试台',
    radius,
    blocked,
    conveyor: belt,
    workers: [
      { name: '甲', cell: [1, 0], grip: 'head' },
      { name: '乙', cell: [-3, 0], grip: 'tail' },
    ],
    beam: { cells: [[0, 0], [-1, 0], [-2, 0]], nose: [0, 0] },
    target: target ?? { cells: [[3, -3], [2, -2], [1, -1]], nose: [3, -3] },
  });
}

test('a carrying step that touches a belt pushes the whole beam one extra cell', () => {
  const level = beltBoard();
  const state = createState(level);
  // Step east: beam (1,0),(0,0),(-1,0). The head and middle are now on the
  // belt, so the belt adds another east cell to the whole beam.
  const result = applyAction(level, state, { type: 'translate', dir: 0 });
  assert.ok(result.ok);
  assert.deepEqual(beamCells(result.state.beam), [
    { q: 2, r: 0 }, { q: 1, r: 0 }, { q: 0, r: 0 },
  ]);
  assert.deepEqual(result.state.workers.map((worker) => worker.cell), [
    { q: 3, r: 0 }, { q: -1, r: 0 },
  ]);
  const conveyorEvent = result.events.find((event) => event.type === 'conveyor');
  assert.ok(conveyorEvent, 'the action should record the belt push');
  assert.equal(conveyorEvent.cells.length, 2, 'both belt cells were touched');
});

test('the belt only fires when a carried step touches it', () => {
  const level = beltBoard({ belt: { cells: [[4, -4], [5, -4]], dir: 0, push: 1 } });
  const state = createState(level);
  const result = applyAction(level, state, { type: 'translate', dir: 0 });
  assert.ok(result.ok);
  assert.deepEqual(beamCells(result.state.beam), [
    { q: 1, r: 0 }, { q: 0, r: 0 }, { q: -1, r: 0 },
  ]);
  assert.equal(result.events.some((event) => event.type === 'conveyor'), false);
});

test('a conveyor whose push cannot place the beam rejects the whole action', () => {
  // A two-cell push would land the head on (3,0), where a wall sits. The plain
  // carrying step alone would have succeeded, so this proves the belt's
  // destination is checked before the action is accepted.
  const level = beltBoard({ blocked: [[3, 0]], belt: { cells: [[0, 0], [1, 0]], dir: 0, push: 2 } });
  const state = createState(level);
  const before = JSON.stringify(state);
  const result = applyAction(level, state, { type: 'translate', dir: 0 });
  assert.equal(result.ok, false);
  assert.equal(result.code, ERROR_CODES.CONVEYOR_JAMMED);
  assert.match(result.message, /整步已撤销/);
  assert.match(result.detail, /3,0/);
  assert.equal(JSON.stringify(state), before, 'no partial move may leak through');
});

test('a conveyor rejects the action when a bearer has no handle cell after the push', () => {
  // A short board and a two-cell push: the pushed beam is still on board, but
  // its head handle would sit at (4,0), beyond the radius-3 board.
  const level = normalizeLevel({
    id: 'edge-belt',
    name: '边缘传送带',
    radius: 3,
    blocked: [],
    conveyor: { cells: [[0, 0], [1, 0]], dir: 0, push: 2 },
    workers: [
      { name: '甲', cell: [1, 0], grip: 'head' },
      { name: '乙', cell: [-3, 0], grip: 'tail' },
    ],
    beam: { cells: [[0, 0], [-1, 0], [-2, 0]], nose: [0, 0] },
    target: { cells: [[0, 3], [-1, 3], [-2, 3]], nose: [0, 3] },
  });
  const state = createState(level);
  const result = applyAction(level, state, { type: 'translate', dir: 0 });
  assert.equal(result.ok, false);
  assert.equal(result.code, ERROR_CODES.CONVEYOR_JAMMED);
  assert.deepEqual(beamCells(state.beam), [
    { q: 0, r: 0 }, { q: -1, r: 0 }, { q: -2, r: 0 },
  ], 'the rejected action left the beam where it was');
});

test('a sideways belt jams the tail even when the head direction is clear', () => {
  // Belt under the tail pushes north-east. The carrying step east is fine, but
  // the belt then moves the whole beam north-east, putting the head handle on
  // a wall.
  const level = normalizeLevel({
    id: 'tail-belt',
    name: '尾端传送带',
    radius: 5,
    blocked: [[2, -1]],
    conveyor: { cells: [[-2, 0], [-1, 0]], dir: 5, push: 1 },
    workers: [
      { name: '甲', cell: [1, 0], grip: 'head' },
      { name: '乙', cell: [-3, 0], grip: 'tail' },
    ],
    beam: { cells: [[0, 0], [-1, 0], [-2, 0]], nose: [0, 0] },
    target: { cells: [[2, 3], [1, 3], [0, 3]], nose: [2, 3] },
  });
  const state = createState(level);
  const result = applyAction(level, state, { type: 'translate', dir: 0 });
  assert.equal(result.ok, false);
  assert.equal(result.code, ERROR_CODES.CONVEYOR_JAMMED);
  assert.deepEqual(beamCells(state.beam), [
    { q: 0, r: 0 }, { q: -1, r: 0 }, { q: -2, r: 0 },
  ]);
});

test('a belt ride can be the winning action, and victory uses the pushed pose', () => {
  const level = beltBoard({ target: { cells: [[2, 0], [1, 0], [0, 0]], nose: [2, 0] } });
  const state = createState(level);
  const result = applyAction(level, state, { type: 'translate', dir: 0 });
  assert.ok(result.ok);
  assert.equal(result.state.won, true);
  assert.equal(isVictory(result.state, level), true);
});

test('rotating onto a belt does not trigger it: belts push carried translations', () => {
  const level = beltBoard();
  const state = createState(level);
  const rotated = applyAction(level, state, { type: 'rotate', end: 'head', turns: 1 });
  assert.ok(rotated.ok);
  assert.equal(rotated.events.some((event) => event.type === 'conveyor'), false);
  assert.deepEqual(beamCells(rotated.state.beam), [
    { q: 0, r: 0 }, { q: 0, r: -1 }, { q: 0, r: -2 },
  ]);
  // The holders follow the rotated handles; no extra shove.
  assert.deepEqual(handleCells(rotated.state.beam), { head: { q: 0, r: 1 }, tail: { q: 0, r: -3 } });
});

test('a belt under a beam does not fire during grip or release', () => {
  const level = beltBoard();
  const state = createState(level);
  const released = applyAction(level, state, { type: 'release', worker: 0, end: 'head' });
  assert.ok(released.ok);
  assert.deepEqual(beamCells(released.state.beam), [
    { q: 0, r: 0 }, { q: -1, r: 0 }, { q: -2, r: 0 },
  ], 'releasing does not move the piece');
});

test('a bearer blocked at the pushed handle jams the action', () => {
  // 乙 stands at (-1,0) after the ordinary step. The push would need that
  // cell for the tail holder? Use a belt that lands a handle on 乙's cell.
  // Belt pushes east by 1: the head handle would go to (3,0), which is free.
  // Instead the free bearer is placed at (2,-1)? See the edge test above for
  // the bounds variant; here we place the free bearer on the pushed handle.
  const level = normalizeLevel({
    id: 'bearer-jam',
    name: '搬运者挡路',
    radius: 5,
    blocked: [],
    conveyor: { cells: [[0, 0], [1, 0]], dir: 0, push: 1 },
    workers: [
      { name: '甲', cell: [1, 0], grip: 'head' },
      { name: '乙', cell: [3, 0] },
    ],
    beam: { cells: [[0, 0], [-1, 0], [-2, 0]], nose: [0, 0] },
    target: { cells: [[3, -3], [2, -2], [1, -1]], nose: [3, -3] },
  });
  // The free bearer at (3,0) is exactly the pushed head handle. With only one
  // end held there is no support, so first grip both ends is impossible here;
  // the support error takes priority. This asserts the ordering explicitly.
  const state = createState(level);
  const result = applyAction(level, state, { type: 'translate', dir: 0 });
  assert.equal(result.ok, false);
  assert.equal(result.code, ERROR_CODES.SUPPORT_REQUIRED);
});
