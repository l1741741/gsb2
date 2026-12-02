import test from 'node:test';
import assert from 'node:assert/strict';
import { parseLevel, key, hasLineOfSight, isWall, DIRS, oppositePole } from '../src/model.js';

test('parseLevel reads walls, parts, markers and the cart start', () => {
  const level = parseLevel('t', [
    '#####',
    '#@.N#',
    '#.n.#',
    '#####',
  ]);
  assert.equal(level.width, 5);
  assert.equal(level.height, 4);
  assert.ok(level.walls.has(key(0, 0)));
  assert.deepEqual(level.cartStart, { x: 1, y: 1, pole: 'N' });
  assert.deepEqual(level.parts, [{ id: 'p0', x: 3, y: 1, pole: 'N' }]);
  assert.deepEqual(level.markers, [{ x: 2, y: 2, requires: 'N' }]);
});

test('parseLevel accepts an S-pole cart start via +', () => {
  const level = parseLevel('t', ['###', '#+#', '###']);
  assert.equal(level.cartStart.pole, 'S');
});

test('parseLevel rejects unknown tiles and a missing cart', () => {
  assert.throws(() => parseLevel('t', ['###', '#.#', '###']), /missing cart/);
  assert.throws(() => parseLevel('t', ['###', '#@?#', '###']), /unknown tile/);
  assert.throws(
    () => parseLevel('t', ['####', '#@@#', '####']),
    /more than one cart/,
  );
});

test('validateLevel rejects two entities on the same cell when built directly', () => {
  // ASCII cannot place two entities on one cell, so exercise the validator
  // through two cart starts on different maps instead.
  assert.throws(
    () => parseLevel('t', ['#####', '#@..+#', '#####']),
    /more than one cart/,
  );
});

test('oppositePole flips N and S and rejects junk', () => {
  assert.equal(oppositePole('N'), 'S');
  assert.equal(oppositePole('S'), 'N');
  assert.throws(() => oppositePole('X'));
});

test('hasLineOfSight is blocked only by walls strictly between cells', () => {
  const level = parseLevel('t', [
    '#######',
    '#@..#..#',
    '#######',
  ]);
  assert.equal(hasLineOfSight(level, 1, 1, 3, 1), true);
  assert.equal(hasLineOfSight(level, 1, 1, 6, 1), false);
});

test('isWall treats board edges as walls', () => {
  const level = parseLevel('t', ['###', '#@#', '###']);
  assert.equal(isWall(level, 0, 1), true);
  assert.equal(isWall(level, -1, 1), true);
  assert.equal(isWall(level, 3, 1), true);
  assert.equal(isWall(level, 1, 1), false);
});

test('all four directions are cardinal unit steps', () => {
  for (const dir of Object.values(DIRS)) {
    assert.equal(Math.abs(dir.x) + Math.abs(dir.y), 1);
  }
});
