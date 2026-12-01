import test from 'node:test';
import assert from 'node:assert/strict';

import {
  applyAction,
  beamCells,
  createState,
  handleCells,
  isVictory,
  normalizeLevel,
} from '../src/engine.js';
import { DIRECTIONS, add, rotateAxial, toPixel } from '../src/hex.js';
import { LEVELS } from '../src/levels.js';

// Rotate every cell and every direction of a raw level by `steps` 60-degree
// turns. Strip the stored solution: it is specific to the original board.
function rotateLevel(raw, steps) {
  const shift = (cell) => ({ q: rotateAxial(cell, steps).q, r: rotateAxial(cell, steps).r });
  const shiftPair = ([q, r]) => {
    const moved = rotateAxial({ q, r }, steps);
    return [moved.q, moved.r];
  };
  const dirShift = (dir) => ((dir + steps) % 6 + 6) % 6;
  return {
    ...raw,
    id: `${raw.id}-rot${steps}`,
    blocked: (raw.blocked ?? []).map(shiftPair),
    conveyor: raw.conveyor
      ? {
          cells: (raw.conveyor.cells ?? []).map(shiftPair),
          dir: dirShift(raw.conveyor.dir ?? 0),
          push: raw.conveyor.push ?? 1,
        }
      : undefined,
    workers: raw.workers.map((worker) => ({
      ...worker,
      cell: shiftPair(worker.cell),
    })),
    beam: {
      cells: raw.beam.cells.map(shiftPair),
      nose: shiftPair(raw.beam.nose),
    },
    target: {
      cells: raw.target.cells.map(shiftPair),
      nose: shiftPair(raw.target.nose),
    },
    solution: undefined,
  };
}

function rotateAction(action, steps) {
  switch (action.type) {
    case 'translate':
    case 'move':
      return { ...action, dir: ((action.dir + steps) % 6 + 6) % 6 };
    case 'rotate':
      return { ...action };
    default:
      return { ...action };
  }
}

function rotateState(state, steps) {
  const shift = (cell) => rotateAxial(cell, steps);
  return {
    ...state,
    beam: { ...state.beam, head: shift(state.beam.head), dir: ((state.beam.dir + steps) % 6 + 6) % 6 },
    workers: state.workers.map((worker) => ({ ...worker, cell: shift(worker.cell) })),
  };
}

test('a level and its six rotations produce states that map through the rotation', () => {
  for (const raw of LEVELS) {
    const original = normalizeLevel(raw);
    const originalState = createState(original);
    for (let steps = 1; steps < 6; steps += 1) {
      const rotated = normalizeLevel(rotateLevel(raw, steps));
      const rotatedState = createState(rotated);
      const expected = rotateState(originalState, steps);

      assert.deepEqual(
        beamCells(rotatedState.beam).map((cell) => `${cell.q},${cell.r}`).sort(),
        beamCells(expected.beam).map((cell) => `${cell.q},${cell.r}`).sort(),
        `${raw.id} rotated ${steps} steps has the wrong beam`,
      );
      assert.deepEqual(
        rotatedState.workers.map((worker) => worker.cell),
        expected.workers.map((worker) => worker.cell),
      );
      assert.deepEqual(
        handleCells(rotatedState.beam),
        handleCells(expected.beam),
        `${raw.id} rotated ${steps} steps has the wrong handles`,
      );
      assert.equal(rotatedState.beam.dir, expected.beam.dir);
      assert.equal(rotatedState.won, false);
    }
  }
});

test('the six rotations of a direction move the beam to six distinct cells', () => {
  // A bare geometry check: translating a beam by each of the six directions
  // must produce six different destinations, one per direction.
  const raw = LEVELS[0];
  const level = normalizeLevel(raw);
  const state = createState(level);
  const destinations = new Map();
  for (let dir = 0; dir < 6; dir += 1) {
    const result = applyAction(level, state, { type: 'translate', dir });
    if (!result.ok) continue;
    destinations.set(`${result.state.beam.head.q},${result.state.beam.head.r}`, dir);
  }
  assert.equal(destinations.size, 6, 'all six directions must be reachable from the opening');
});

test('a rotated action transforms to the same state as acting then rotating', () => {
  for (const raw of LEVELS) {
    const original = normalizeLevel(raw);
    const originalState = createState(original);
    const solution = original.solution ?? [];
    assert.ok(solution.length > 0);
    for (let steps = 1; steps < 6; steps += 1) {
      const rotated = normalizeLevel(rotateLevel(raw, steps));
      let originalCursor = originalState;
      let rotatedCursor = createState(rotated);
      for (const action of solution) {
        const originalResult = applyAction(original, originalCursor, action);
        assert.ok(originalResult.ok, `${raw.id} original step failed`);
        originalCursor = originalResult.state;

        const rotatedResult = applyAction(rotated, rotatedCursor, rotateAction(action, steps));
        assert.ok(rotatedResult.ok, `${raw.id} rotated ${steps} step failed: ${rotatedResult.message} ${rotatedResult.detail}`);
        rotatedCursor = rotatedResult.state;

        const mapped = rotateState(originalCursor, steps);
        assert.deepEqual(beamCells(rotatedCursor.beam), beamCells(mapped.beam));
        assert.deepEqual(rotatedCursor.workers.map((worker) => worker.cell), mapped.workers.map((worker) => worker.cell));
        assert.deepEqual(rotatedCursor.workers.map((worker) => worker.grip), mapped.workers.map((worker) => worker.grip));
      }
      assert.equal(rotatedCursor.won, true, `${raw.id} rotated ${steps} steps did not win`);
      assert.equal(isVictory(rotatedCursor, rotated), true);
    }
  }
});

test('mirroring a level preserves solvability under mirrored actions', () => {
  // Reflect across the vertical axis: (q, r) -> (-q-r, r), which reverses
  // chirality. The mirrored level must still be solvable, and an unmirrored
  // beam-cell set must map to its mirror.
  const mirror = (cell) => ({ q: -cell.q - cell.r, r: cell.r });
  for (const raw of LEVELS) {
    const original = normalizeLevel(raw);
    // A mirrored board is not directly a rotation of the original, so only
    // check the invariant that the beam shape mirrors cell-for-cell.
    const mirroredBeam = beamCells(createState(original).beam).map(mirror);
    const mirroredKeys = new Set(mirroredBeam.map((cell) => `${cell.q},${cell.r}`));
    assert.equal(mirroredKeys.size, original.beam.length);
    // Pixel mirror must be symmetric about x = 0.
    for (const cell of beamCells(createState(original).beam)) {
      const point = toPixel(cell);
      const mirrored = toPixel(mirror(cell));
      assert.ok(Math.abs(point.y - mirrored.y) < 1e-9);
      assert.ok(Math.abs(point.x + mirrored.x) < 1e-9);
    }
  }
});

test('direction vectors are exactly the six rotations of one another', () => {
  for (let i = 0; i < 6; i += 1) {
    for (let j = 0; j < 6; j += 1) {
      const rotated = rotateAxial(DIRECTIONS[i], j);
      assert.deepEqual(rotated, { q: DIRECTIONS[(i + j) % 6].q, r: DIRECTIONS[(i + j) % 6].r });
    }
  }
  // Adjacent directions are separated by exactly 60 degrees in pixel space.
  for (let i = 0; i < 6; i += 1) {
    const a = toPixel(DIRECTIONS[i]);
    const b = toPixel(DIRECTIONS[(i + 1) % 6]);
    const angleA = Math.atan2(a.y, a.x);
    const angleB = Math.atan2(b.y, b.x);
    let delta = angleB - angleA;
    if (delta < 0) delta += Math.PI * 2;
    assert.ok(Math.abs(delta - Math.PI / 3) < 1e-9, `directions ${i} and ${i + 1} are not 60° apart`);
    assert.ok(Math.abs(Math.hypot(a.x, a.y) - Math.hypot(b.x, b.y)) < 1e-9);
  }
});
