// Symmetry-scenario tests. The physics must respect the board's geometric
// symmetries: mirroring a layout mirrors every resulting move, flipping all
// poles inverts attract/repel while keeping trajectories, and rotating the
// whole scene rotates outcomes. These are strong order-independence checks
// because each symmetric pair is computed through independent code paths.

import test from 'node:test';
import assert from 'node:assert/strict';
import { parseLevel, key } from '../src/model.js';
import { resolveMagnetism } from '../src/rules.js';

// A fixed open room reused by every symmetry case. The '@' is only a parse
// placeholder; each build() overrides the cart position and pole.
const ROOM = [
  '#########',
  '#.......#',
  '#.......#',
  '#.......#',
  '#...@...#',
  '#.......#',
  '#.......#',
  '#########',
];

function build(cart, parts) {
  const level = parseLevel('sym', ROOM);
  const state = {
    cart: { x: cart[0], y: cart[1], pole: cart[2] },
    parts: parts.map((p, i) => ({ id: `p${i}`, x: p[0], y: p[1], pole: p[2] })),
  };
  return { level, state };
}

function resultMap(report) {
  return new Map(report.results.map((r) => [r.partId, r]));
}

test('horizontal mirror: mirrored intents produce mirrored destinations', () => {
  const { level, state } = build(
    [6, 3, 'N'],
    [
      [2, 1, 'S'],
      [4, 3, 'S'],
      [2, 5, 'N'],
    ],
  );
  const mirrorX = (x) => level.width - 1 - x;
  const mirrored = build(
    [mirrorX(6), 3, 'N'],
    [
      [mirrorX(2), 1, 'S'],
      [mirrorX(4), 3, 'S'],
      [mirrorX(2), 5, 'N'],
    ],
  );

  const a = resultMap(resolveMagnetism(level, state));
  const b = resultMap(resolveMagnetism(mirrored.level, mirrored.state));
  for (let i = 0; i < state.parts.length; i += 1) {
    const id = `p${i}`;
    assert.equal(b.get(id).to.x, mirrorX(a.get(id).to.x));
    assert.equal(b.get(id).to.y, a.get(id).to.y);
    assert.equal(b.get(id).moves, a.get(id).moves);
    assert.equal(b.get(id).reason, a.get(id).reason);
  }
});

test('vertical mirror across the room midline behaves identically', () => {
  const { level, state } = build(
    [4, 5, 'S'],
    [
      [4, 1, 'S'],
      [2, 3, 'N'],
      [6, 2, 'N'],
    ],
  );
  const mirrorY = (y) => level.height - 1 - y;
  const mirrored = build(
    [4, mirrorY(5), 'S'],
    [
      [4, mirrorY(1), 'S'],
      [2, mirrorY(3), 'N'],
      [6, mirrorY(2), 'N'],
    ],
  );
  const a = resultMap(resolveMagnetism(level, state));
  const b = resultMap(resolveMagnetism(mirrored.level, mirrored.state));
  for (let i = 0; i < state.parts.length; i += 1) {
    const id = `p${i}`;
    assert.equal(b.get(id).to.x, a.get(id).to.x);
    assert.equal(b.get(id).to.y, mirrorY(a.get(id).to.y));
    assert.equal(b.get(id).reason, a.get(id).reason);
  }
});

test('flipping every pole together is an exact symmetry of the dynamics', () => {
  // Flipping BOTH the cart and every part pole leaves every relative
  // polarity unchanged, so the full resolution must be identical: same
  // force labels, same destinations, same blocking reasons.
  const { level, state } = build(
    [4, 3, 'N'],
    [
      [2, 3, 'S'],
      [4, 1, 'N'],
      [6, 3, 'S'],
    ],
  );
  const flipped = build(
    [4, 3, 'S'],
    [
      [2, 3, 'N'],
      [4, 1, 'S'],
      [6, 3, 'N'],
    ],
  );
  const a = resultMap(resolveMagnetism(level, state));
  const b = resultMap(resolveMagnetism(flipped.level, flipped.state));
  for (let i = 0; i < state.parts.length; i += 1) {
    const id = `p${i}`;
    assert.deepEqual(b.get(id), a.get(id));
  }
});

test('flipping only the cart pole inverts attract and repel', () => {
  const { level, state } = build(
    [4, 3, 'N'],
    [
      [2, 3, 'S'],
      [6, 3, 'S'],
    ],
  );
  const repelling = build(
    [4, 3, 'S'],
    [
      [2, 3, 'S'],
      [6, 3, 'S'],
    ],
  );
  const a = resultMap(resolveMagnetism(level, state));
  const b = resultMap(resolveMagnetism(repelling.level, repelling.state));
  for (let i = 0; i < state.parts.length; i += 1) {
    const id = `p${i}`;
    assert.equal(a.get(id).force, 'attract');
    assert.equal(b.get(id).force, 'repel');
    assert.equal(a.get(id).moves, b.get(id).moves);
    // Displacements are opposite along the shared row.
    const da = a.get(id);
    const db = b.get(id);
    assert.equal(
      Math.sign(db.to.x - state.parts[i].x),
      -Math.sign(da.to.x - state.parts[i].x),
    );
  }
});

test('a perfectly symmetric layout yields symmetric paired outcomes', () => {
  // Cart on the central column with two identical S parts equidistant on
  // either side: both must report the identical force, move flag and reason.
  const { level, state } = build(
    [4, 3, 'N'],
    [
      [2, 3, 'S'],
      [6, 3, 'S'],
    ],
  );
  const report = resolveMagnetism(level, state);
  const [left, right] = report.results;
  assert.equal(left.force, right.force);
  assert.equal(left.moves, right.moves);
  assert.equal(left.reason, right.reason);
  // Destinations are mirror images about column 4.
  assert.equal(left.to.x + right.to.x, 8);
  assert.equal(left.to.y, right.to.y);
});

test('shuffling part order never changes the symmetric result', () => {
  const { level, state } = build(
    [4, 3, 'S'],
    [
      [2, 1, 'N'],
      [2, 3, 'S'],
      [6, 3, 'N'],
      [4, 5, 'S'],
      [6, 1, 'N'],
    ],
  );
  const baseline = resolveMagnetism(level, state);
  const orders = [
    [0, 1, 2, 3, 4],
    [4, 3, 2, 1, 0],
    [2, 0, 4, 1, 3],
    [3, 1, 4, 0, 2],
  ];
  const signature = (report) =>
    report.results
      .map((r) => `${r.partId}:${key(r.to.x, r.to.y)}:${r.moves}:${r.reason}:${r.force}`)
      .sort()
      .join('|');
  const base = signature(baseline);
  for (const order of orders) {
    const shuffled = { ...state, parts: order.map((i) => state.parts[i]) };
    assert.equal(signature(resolveMagnetism(level, shuffled)), base);
  }
});

test('90-degree rotation rotates every destination and preserves reasons', () => {
  // Square 7x7 interior (walls on the border), so a 90-degree turn about the
  // centre maps floor cells to floor cells.
  const square = [
    '#########',
    '#.......#',
    '#.......#',
    '#.......#',
    '#...@...#',
    '#.......#',
    '#.......#',
    '#.......#',
    '#########',
  ];
  const level = parseLevel('rot', square);
  const cx = (level.width - 1) / 2;
  const cy = (level.height - 1) / 2;
  const rotate = (x, y) => ({ x: cx - (y - cy), y: cy + (x - cx) });

  const state = {
    cart: { x: 6, y: 4, pole: 'N' },
    parts: [
      { id: 'p0', x: 2, y: 4, pole: 'S' },
      { id: 'p1', x: 4, y: 2, pole: 'N' },
    ],
  };
  const rotatedState = {
    cart: { ...rotate(state.cart.x, state.cart.y), pole: 'N' },
    parts: state.parts.map((p) => ({ ...p, ...rotate(p.x, p.y) })),
  };
  const a = resultMap(resolveMagnetism(level, state));
  const b = resultMap(resolveMagnetism(level, rotatedState));
  for (const part of state.parts) {
    const expected = rotate(a.get(part.id).to.x, a.get(part.id).to.y);
    assert.deepEqual(b.get(part.id).to, expected);
    assert.equal(b.get(part.id).reason, a.get(part.id).reason);
  }
});
