import test from 'node:test';
import assert from 'node:assert/strict';
import {
  averageNormals,
  averageRoughness,
  blockCoverage,
  combineRoughness,
  levelCount,
  levelDimensions,
  sourceBlock,
} from '../src/mipmath.js';

test('level dimensions halve with ceil and end at exactly 1x1', () => {
  const expected = [
    [33, 17], [17, 9], [9, 5], [5, 3], [3, 2], [2, 1], [1, 1],
  ];
  assert.equal(levelCount(33, 17), expected.length);
  expected.forEach(([width, height], level) => {
    assert.deepEqual(levelDimensions(33, 17, level), { width, height });
  });
  // Elongated strip: the long axis keeps shrinking after the short one hits 1.
  assert.deepEqual(
    [0, 1, 2, 3].map((level) => levelDimensions(8, 2, level)),
    [{ width: 8, height: 2 }, { width: 4, height: 1 }, { width: 2, height: 1 }, { width: 1, height: 1 }],
  );
  assert.deepEqual(levelDimensions(1, 1, 4), { width: 1, height: 1 });
});

test('source blocks partition every source texel, including odd borders', () => {
  for (const [srcWidth, srcHeight] of [[4, 4], [5, 3], [33, 17], [7, 1], [1, 9]]) {
    const dst = levelDimensions(srcWidth, srcHeight, 1);
    const seenX = new Set();
    const seenY = new Set();
    for (let y = 0; y < dst.height; y += 1) {
      for (let x = 0; x < dst.width; x += 1) {
        const block = sourceBlock(srcWidth, srcHeight, x, y);
        assert.ok(block.x1 > block.x0 && block.y1 > block.y0, 'block is non-empty');
        for (let sx = block.x0; sx < block.x1; sx += 1) seenX.add(sx);
        for (let sy = block.y0; sy < block.y1; sy += 1) seenY.add(sy);
      }
    }
    assert.equal(seenX.size, srcWidth, `every x texel used for width ${srcWidth}`);
    assert.equal(seenY.size, srcHeight, `every y texel used for height ${srcHeight}`);
  }
});

test('odd width shares the last source column between the last two blocks', () => {
  // 5 source columns -> 3 destination columns.
  assert.deepEqual(sourceBlock(5, 2, 0, 0), { x0: 0, x1: 1, y0: 0, y1: 2 });
  assert.deepEqual(sourceBlock(5, 2, 1, 0), { x0: 1, x1: 3, y0: 0, y1: 2 });
  assert.deepEqual(sourceBlock(5, 2, 2, 0), { x0: 3, x1: 5, y0: 0, y1: 2 });
  // Even widths split cleanly into 2-wide blocks.
  assert.deepEqual(sourceBlock(4, 4, 1, 1), { x0: 2, x1: 4, y0: 2, y1: 4 });
  assert.equal(blockCoverage({ x0: 0, x1: 1, y0: 0, y1: 2 }), 0.5);
  assert.equal(blockCoverage({ x0: 1, x1: 3, y0: 0, y1: 2 }), 1);
});

function makeSurface(normals, roughness) {
  const width = normals.length;
  return {
    width,
    height: 1,
    nx: Float32Array.from(normals.map(([x]) => x)),
    ny: new Float32Array(width),
    nz: Float32Array.from(normals.map(([, z]) => z)),
    roughness: Float32Array.from(roughness),
  };
}

test('averageNormals reports q=1 for agreement and q~0 for cancellation', () => {
  const agreeing = makeSurface(
    [[0.6, 0.8], [0.6, 0.8], [0.6, 0.8], [0.6, 0.8]],
    [0.2, 0.2, 0.2, 0.2],
  );
  const meanAgree = averageNormals(agreeing, { x0: 0, x1: 4, y0: 0, y1: 1 });
  assert.ok(Math.abs(meanAgree.q - 1) < 1e-6);
  assert.ok(Math.abs(meanAgree.nx - 0.6) < 1e-6);

  const opposing = makeSurface(
    [[0.6, 0.8], [-0.6, 0.8], [0.6, 0.8], [-0.6, 0.8]],
    [0.2, 0.2, 0.2, 0.2],
  );
  const meanOppose = averageNormals(opposing, { x0: 0, x1: 4, y0: 0, y1: 1 });
  assert.ok(Math.abs(meanOppose.nx) < 1e-6);
  assert.ok(meanOppose.q < 1, 'opposing normals shrink the mean length');
  assert.equal(meanOppose.nz, 1, 'unit-length renormalised result');

  const degenerate = makeSurface([[0, 0], [0, 0]], [0.2, 0.2]);
  degenerate.nz.fill(0);
  const fallback = averageNormals(degenerate, { x0: 0, x1: 2, y0: 0, y1: 1 });
  assert.deepEqual([fallback.nx, fallback.ny, fallback.nz, fallback.q], [0, 0, 1, 0]);
});

test('combineRoughness keeps flat regions flat and widens cancelling regions', () => {
  assert.ok(Math.abs(combineRoughness(0.35, 1) - 0.35) < 1e-9);
  assert.equal(combineRoughness(0.9, 0), 1);
  let previous = Infinity;
  for (const q of [0.01, 0.25, 0.5, 0.75, 0.999, 1]) {
    const value = combineRoughness(0.35, q);
    assert.ok(value >= 0.35 - 1e-9 && value <= 1, `roughness stays usable at q=${q}`);
    assert.ok(value <= previous + 1e-12, 'roughness grows as normals disagree more');
    previous = value;
  }
  const surface = makeSurface([[0, 1]], [0.4]);
  assert.ok(Math.abs(averageRoughness(surface, { x0: 0, x1: 1, y0: 0, y1: 1 }) - 0.4) < 1e-6);
});
