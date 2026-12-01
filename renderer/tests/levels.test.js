import test from 'node:test';
import assert from 'node:assert/strict';

import {
  applyAction,
  beamCells,
  createState,
  isVictory,
  normalizeLevel,
} from '../src/engine.js';
import { CAMPAIGN, LEVELS, PIVOT_SCENARIO } from '../src/levels.js';
import { astar, replay, solve } from '../src/solver.js';

const CARRY_ONLY = ['move', 'grip', 'handoff', 'translate', 'rotate'];

function normalizedAll() {
  return CAMPAIGN.map((raw) => ({ raw, level: normalizeLevel(raw) }));
}

test('the campaign provides exactly two playable levels', () => {
  assert.equal(CAMPAIGN.length, 2);
  assert.equal(LEVELS.length, 2);
  assert.equal(new Set(CAMPAIGN.map((level) => level.id)).size, 2);
});

test('every campaign level normalizes, starts unsolved and has a distinct target', () => {
  for (const { raw, level } of normalizedAll()) {
    const state = createState(level);
    assert.equal(isVictory(state, level), false, `${raw.id} must not start solved`);
    assert.notDeepEqual(
      new Set(beamCells(state.beam).map((cell) => `${cell.q},${cell.r}`)),
      new Set(level.target.cells.map((cell) => `${cell.q},${cell.r}`)),
      `${raw.id} target must differ from the start pose`,
    );
    assert.equal(level.beam.length, level.target.length);
    assert.ok(level.target.cells.every((cell) => level.inBounds(cell) && !level.isBlocked(cell)));
  }
});

test('both stored campaign solutions replay to victory', () => {
  for (const { raw, level } of normalizedAll()) {
    assert.ok(Array.isArray(level.solution) && level.solution.length > 0, `${raw.id} needs a stored solution`);
    const result = replay(level, level.solution, createState(level));
    assert.equal(result.ok, true, `${raw.id} solution failed at step ${result.index}`);
    assert.equal(result.state.won, true);
  }
});

test('both campaign levels are solvable by search within a small budget', () => {
  for (const { raw, level } of normalizedAll()) {
    const found = astar(level, createState(level), { maxNodes: 60000, allowedTypes: CARRY_ONLY });
    assert.equal(found.ok, true, `${raw.id} was not solvable: ${found.reason}`);
    const verified = replay(level, found.actions, createState(level));
    assert.equal(verified.ok, true);
  }
});

test('the first level is a short carry that needs no rotation at the start pose', () => {
  const level = normalizeLevel(LEVELS[0]);
  const state = createState(level);
  // The level is meant to teach grip/carry: the stored solution is all carries.
  assert.ok(level.solution.every((action) => action.type === 'translate'));
  // Translating the beam onto the target row is enough.
  for (const action of level.solution) {
    const result = applyAction(level, state, action);
    assert.ok(result.ok);
  }
});

test('the second level requires at least one endpoint rotation', () => {
  const level = normalizeLevel(LEVELS[1]);
  const solution = level.solution ?? [];
  assert.ok(solution.some((action) => action.type === 'rotate'), 'second level must teach rotation');

  // Prove rotation is mandatory: translation-only search up to 4 steps fails.
  const start = createState(level);
  function translationOnly(state, depth) {
    if (isVictory(state, level)) return true;
    if (depth === 0) return false;
    for (let dir = 0; dir < 6; dir += 1) {
      const result = applyAction(level, state, { type: 'translate', dir });
      if (result.ok && translationOnly(result.state, depth - 1)) return true;
    }
    return false;
  }
  assert.equal(translationOnly(start, 4), false);
});

test('the pivot scenario needs a rotation because the nose must reverse', () => {
  const level = normalizeLevel(PIVOT_SCENARIO);
  const start = createState(level);
  const startCells = new Set(beamCells(start.beam).map((cell) => `${cell.q},${cell.r}`));
  const targetCells = new Set(level.target.cells.map((cell) => `${cell.q},${cell.r}`));
  assert.deepEqual(startCells, targetCells, 'footprints match exactly');
  assert.notEqual(start.beam.dir, level.target.dir, 'but orientations differ');

  const found = astar(level, start, { maxNodes: 60000, allowedTypes: CARRY_ONLY });
  assert.equal(found.ok, true);
  assert.ok(found.actions.some((action) => action.type === 'rotate'));
  const verified = replay(level, found.actions, start);
  assert.equal(verified.ok, true);
});

test('the solver agrees with the stored first-level solution length', () => {
  const level = normalizeLevel(LEVELS[0]);
  const bfs = solve(level, createState(level), {
    maxNodes: 20000,
    allowedTypes: CARRY_ONLY,
  });
  assert.equal(bfs.ok, true);
  assert.ok(bfs.actions.length <= level.solution.length);
});

test('normalization rejects malformed levels', () => {
  const base = {
    id: 'bad',
    radius: 3,
    blocked: [],
    workers: [
      { name: '甲', cell: [1, 0], grip: 'head' },
      { name: '乙', cell: [-3, 0], grip: 'tail' },
    ],
    beam: { cells: [[0, 0], [-1, 0], [-2, 0]], nose: [0, 0] },
    target: { cells: [[2, 0], [1, 0], [0, 0]], nose: [2, 0] },
  };
  assert.throws(() => normalizeLevel(null), /object/);
  assert.throws(() => normalizeLevel({ ...base, workers: [base.workers[0]] }), /two bearers/);
  assert.throws(() => normalizeLevel({ ...base, beam: { cells: [[0, 0], [1, 1], [2, 2]], nose: [0, 0] } }), /straight/);
  assert.throws(() => normalizeLevel({ ...base, beam: { cells: [[0, 0], [-1, 0], [-2, 0]], nose: [4, 4] } }), /nose/);
  assert.throws(() => normalizeLevel({ ...base, target: { cells: [[2, 0]], nose: [2, 0] } }), /two cells/);
  assert.throws(
    () => normalizeLevel({ ...base, workers: [{ name: '甲', cell: [0, 0] }, base.workers[1]] }),
    /beam/,
  );
  assert.throws(
    () => normalizeLevel({
      ...base,
      workers: [{ name: '甲', cell: [1, 0], grip: 'head' }, { name: '乙', cell: [-3, 1], grip: 'tail' }],
    }),
    /tail handle/,
  );
  // A target made of blocked cells is refused.
  assert.throws(
    () => normalizeLevel({ ...base, blocked: [[2, 0]], target: { cells: [[2, 0], [1, 0], [0, 0]], nose: [2, 0] } }),
    /target cell/,
  );
});

test('normalization rejects out-of-bounds and overlapping starts', () => {
  const base = {
    id: 'bad',
    radius: 2,
    blocked: [],
    workers: [
      { name: '甲', cell: [1, 0], grip: 'head' },
      { name: '乙', cell: [-3, 0], grip: 'tail' },
    ],
    beam: { cells: [[0, 0], [-1, 0], [-2, 0]], nose: [0, 0] },
    target: { cells: [[2, 0], [1, 0], [0, 0]], nose: [2, 0] },
  };
  // The tail handle (-3,0) is off a radius-2 board; the bearer is refused
  // first because its start cell is outside the board too.
  assert.throws(() => normalizeLevel(base), /open floor/);
  assert.throws(
    () => normalizeLevel({ ...base, radius: 5, workers: [{ name: '甲', cell: [1, 0] }, { name: '乙', cell: [1, 0] }] }),
    /same cell/,
  );
});
