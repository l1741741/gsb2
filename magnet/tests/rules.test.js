import test from 'node:test';
import assert from 'node:assert/strict';
import { parseLevel } from '../src/model.js';
import { resolveMagnetism, REASONS } from '../src/rules.js';

function game(level, cart, parts) {
  return {
    cart: { x: cart[0], y: cart[1], pole: cart[2] },
    parts: parts.map((p, i) => ({ id: `p${i}`, x: p[0], y: p[1], pole: p[2] })),
  };
}

test('opposite poles attract one step toward the cart', () => {
  const level = parseLevel('t', ['######', '#@.S.#', '######']);
  const state = game(level, [1, 1, 'N'], [[3, 1, 'S']]);
  const report = resolveMagnetism(level, state);
  assert.equal(report.moved.length, 1);
  assert.deepEqual(report.moved[0].to, { x: 2, y: 1 });
  assert.equal(report.moved[0].force, 'attract');
});

test('equal poles repel one step away from the cart', () => {
  const level = parseLevel('t', ['######', '#@.S.#', '######']);
  const state = game(level, [1, 1, 'S'], [[3, 1, 'S']]);
  const report = resolveMagnetism(level, state);
  assert.deepEqual(report.moved[0].to, { x: 4, y: 1 });
  assert.equal(report.moved[0].force, 'repel');
});

test('parts sharing neither row nor column, or blocked by a wall, feel no force', () => {
  const level = parseLevel('t', [
    '#######',
    '#@..#S#',
    '#.....#',
    '#######',
  ]);
  const state = game(level, [1, 1, 'N'], [[5, 1, 'S'], [5, 2, 'S']]);
  const report = resolveMagnetism(level, state);
  assert.equal(report.moved.length, 0);
  assert.deepEqual(report.results.map((r) => r.reason), [null, null]);
  assert.deepEqual(report.results.map((r) => r.force), [null, null]);
});

test('a part repelled into a wall reports the wall reason and stays', () => {
  const level = parseLevel('t', ['#####', '#S.@#', '#####']);
  const state = game(level, [3, 1, 'S'], [[1, 1, 'S']]);
  const report = resolveMagnetism(level, state);
  assert.equal(report.blocked.length, 1);
  assert.equal(report.blocked[0].reason, REASONS.wall);
  assert.deepEqual(report.blocked[0].to, { x: 1, y: 1 });
});

test('a part cannot enter the cart cell and reports the cart reason', () => {
  const level = parseLevel('t', ['#####', '#S@##', '#####']);
  const state = game(level, [2, 1, 'N'], [[1, 1, 'S']]);
  const report = resolveMagnetism(level, state);
  assert.equal(report.blocked[0].reason, REASONS.cart);
});

test('two parts attracting into the cart from both sides are both blocked', () => {
  // Documents a geometric consequence of the single-cart field: two parts
  // symmetric about the cart both aim at its cell and stop together.
  const level = parseLevel('t', [
    '#######',
    '#.....#',
    '#S@S..#',
    '#######',
  ]);
  const state = game(level, [2, 2, 'N'], [
    [1, 2, 'S'],
    [3, 2, 'S'],
  ]);
  const report = resolveMagnetism(level, state);
  assert.equal(report.moved.length, 0);
  assert.equal(report.blocked.length, 2);
  assert.ok(report.blocked.every((b) => b.reason === REASONS.cart));
});

test('adjacent parts attempting a swap are swap-locked (cycle)', () => {
  // Cart pole N at (1,3) shares column 1 with two adjacent parts:
  // N at (1,2) is repelled upward into (1,1), while S at (1,1) is
  // attracted downward into (1,2) — a genuine two-part swap.
  const level = parseLevel('t', [
    '#####',
    '#S..#',
    '#N..#',
    '#@..#',
    '#####',
  ]);
  const state = game(level, [1, 3, 'N'], [
    [1, 1, 'S'],
    [1, 2, 'N'],
  ]);
  const report = resolveMagnetism(level, state);
  assert.equal(report.moved.length, 0);
  assert.deepEqual(
    [...new Set(report.blocked.map((b) => b.reason))],
    [REASONS.cycle],
  );
});

test('spaced parts follow each other freely when every target is empty', () => {
  // Parts two cells apart (1,3,5): each target (0,2,4) is empty in the
  // snapshot. Even though the leader then fails into the wall, nobody
  // targets its cell, so the followers move and stop one cell behind.
  const level = parseLevel('t', [
    '#########',
    '#S.S.S.@#',
    '#########',
  ]);
  const state = game(level, [7, 1, 'S'], [
    [1, 1, 'S'],
    [3, 1, 'S'],
    [5, 1, 'S'],
  ]);
  const report = resolveMagnetism(level, state);
  assert.deepEqual(
    report.results.map((r) => [r.partId, r.moves, r.reason]),
    [
      ['p0', false, REASONS.wall],
      ['p1', true, null],
      ['p2', true, null],
    ],
  );
});

test('adjacent repelled convoy chain-blocks backward from the wall', () => {
  // Adjacent parts at (2,3,4) all repelled left: p0 targets the wall, and
  // p1/p2 target the snapshot cell of the part directly ahead, which cannot
  // vacate. The block propagates backward and the whole convoy stops.
  const level = parseLevel('t', [
    '#########',
    '#SSS...@#',
    '#########',
  ]);
  const state = game(level, [7, 1, 'S'], [
    [1, 1, 'S'],
    [2, 1, 'S'],
    [3, 1, 'S'],
  ]);
  const report = resolveMagnetism(level, state);
  assert.equal(report.moved.length, 0);
  const reasons = new Map(report.blocked.map((b) => [b.partId, b.reason]));
  assert.equal(reasons.get('p0'), REASONS.wall);
  assert.ok([REASONS.chain, REASONS.cycle].includes(reasons.get('p1')));
  assert.ok([REASONS.chain, REASONS.cycle].includes(reasons.get('p2')));
});

test('chain push succeeds when every convoy member has a free cell ahead', () => {
  // Gaps of one cell between parts: each target is empty in the snapshot,
  // so the whole convoy shifts one step, except the part next to the cart
  // whose target is the cart cell.
  const level = parseLevel('t', [
    '##########',
    '#.S.S.S@##',
    '##########',
  ]);
  const state = game(level, [7, 1, 'N'], [
    [2, 1, 'S'],
    [4, 1, 'S'],
    [6, 1, 'S'],
  ]);
  const report = resolveMagnetism(level, state);
  assert.deepEqual(
    report.results.map((r) => [r.partId, r.moves, r.reason]),
    [
      ['p0', true, null],
      ['p1', true, null],
      ['p2', false, REASONS.cart],
    ],
  );
  assert.deepEqual(report.moved.map((m) => m.to), [
    { x: 3, y: 1 },
    { x: 5, y: 1 },
  ]);
});

test('corner geometry: parts on different rows never collide diagonally', () => {
  const level = parseLevel('t', [
    '#####',
    '#S@.#',
    '#..S#',
    '#####',
  ]);
  // Cart N at (2,1): S at (1,1) attracts right into the cart; S at (3,2)
  // shares no row/column and feels no force.
  const state = game(level, [2, 1, 'N'], [
    [1, 1, 'S'],
    [3, 2, 'S'],
  ]);
  const report = resolveMagnetism(level, state);
  assert.equal(report.moved.length, 0);
  assert.equal(report.blocked[0].reason, REASONS.cart);
  assert.equal(report.results.find((r) => r.partId === 'p1').force, null);
});

test('resolution is identical regardless of part iteration order', () => {
  // A dense scenario exercising chain + wall + unaffected parts at once.
  const level = parseLevel('t', [
    '###########',
    '#S.S.S...@#',
    '#.........#',
    '#S.......S#',
    '###########',
  ]);
  const state = game(level, [9, 1, 'S'], [
    [1, 1, 'S'],
    [3, 1, 'S'],
    [5, 1, 'S'],
    [1, 3, 'S'],
    [9, 3, 'S'],
  ]);
  const baseline = resolveMagnetism(level, state);
  // Re-run after every permutation of the part array; outcomes must match.
  const perms = permutations(state.parts.map((_, i) => i));
  for (const order of perms) {
    const shuffled = { ...state, parts: order.map((i) => state.parts[i]) };
    const report = resolveMagnetism(level, shuffled);
    assert.deepEqual(
      normalize(report),
      normalize(baseline),
      `order ${order.join(',')} changed the result`,
    );
  }
});

function normalize(report) {
  return report.results
    .map((r) => `${r.partId}:${r.to.x},${r.to.y}:${r.moves}:${r.reason}`)
    .sort();
}

function permutations(items) {
  if (items.length <= 1) return [items];
  const out = [];
  for (let i = 0; i < items.length; i += 1) {
    const rest = [...items.slice(0, i), ...items.slice(i + 1)];
    for (const tail of permutations(rest)) out.push([items[i], ...tail]);
  }
  return out;
}
