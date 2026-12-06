import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildAwarePyramid,
  buildNaivePyramid,
  edgeParticipation,
} from '../src/pyramid.js';
import {
  createFlatSurface,
  createInterleavedSurface,
  createTestChart,
} from '../src/pattern.js';
import { levelDimensions } from '../src/mipmath.js';

function assertUnitNormals(level, label) {
  for (let i = 0; i < level.width * level.height; i += 1) {
    const length = Math.hypot(level.nx[i], level.ny[i], level.nz[i]);
    assert.ok(Math.abs(length - 1) < 1e-5, `${label} texel ${i} is unit length (got ${length})`);
    assert.ok(
      level.roughness[i] >= 0 && level.roughness[i] <= 1,
      `${label} roughness in range at texel ${i}`,
    );
  }
}

test('flat surface keeps input normals and roughness through every level', () => {
  const surface = createFlatSurface(33, 17, 0.35);
  const pyramid = buildAwarePyramid(surface);
  for (const level of pyramid.levels) {
    assert.deepEqual(
      { width: level.width, height: level.height },
      levelDimensions(33, 17, level.level),
    );
    assertUnitNormals(level, `flat level ${level.level}`);
    for (let i = 0; i < level.width * level.height; i += 1) {
      assert.ok(Math.abs(level.nx[i]) < 1e-6);
      assert.ok(Math.abs(level.ny[i]) < 1e-6);
      assert.ok(Math.abs(level.nz[i] - 1) < 1e-6);
      assert.ok(Math.abs(level.roughness[i] - 0.35) < 1e-6);
      assert.equal(level.meanLength[i], 1);
    }
  }
});

test('interleaved slopes cancel into flat normals with a wider highlight', () => {
  const roughness = 0.3;
  const surface = createInterleavedSurface(32, 8, roughness);
  const aware = buildAwarePyramid(surface);
  const naive = buildNaivePyramid(surface);

  assert.equal(aware.levels.length, naive.levels.length);
  for (const level of aware.levels) assertUnitNormals(level, `aware level ${level.level}`);

  // Two columns fit inside every level-1 block, so x cancels exactly.
  const first = aware.levels[1];
  for (let i = 0; i < first.width * first.height; i += 1) {
    assert.ok(Math.abs(first.nx[i]) < 1e-5);
    assert.ok(first.roughness[i] > roughness + 0.05, 'highlight widens where ridges cancel');
  }

  // Roughness only grows across levels and the last level is still <= 1.
  let maxPrevious = roughness;
  for (const level of aware.levels.slice(1)) {
    const maxRoughness = Math.max(...level.roughness);
    assert.ok(maxRoughness >= maxPrevious - 1e-9);
    maxPrevious = maxRoughness;
  }

  // Naive chain stores shrinking vectors and never widens roughness: the
  // sparkle signature the proof page is meant to expose.
  const naiveFirst = naive.levels[1];
  const naiveLength = Math.hypot(naiveFirst.nx[0], naiveFirst.ny[0], naiveFirst.nz[0]);
  assert.ok(naiveLength < 0.95, `naive normal loses length (got ${naiveLength})`);
  assert.ok(Math.max(...naiveFirst.roughness) <= roughness + 1e-6);
  assert.ok(Math.max(...first.roughness) > Math.max(...naiveFirst.roughness) + 0.05);

  // Both chains share dimensions and texel coordinates level for level.
  aware.levels.forEach((level, index) => {
    assert.equal(level.width, naive.levels[index].width);
    assert.equal(level.height, naive.levels[index].height);
  });
});

test('odd elongated strips down-sample to 1x1 with valid data', () => {
  for (const [width, height] of [[9, 1], [1, 9], [17, 1], [1, 17], [1, 1]]) {
    const surface = createInterleavedSurface(width, height, 0.4);
    const pyramid = buildAwarePyramid(surface);
    for (const level of pyramid.levels) assertUnitNormals(level, `strip ${width}x${height} L${level.level}`);
    const last = pyramid.levels.at(-1);
    assert.deepEqual([last.width, last.height], [1, 1]);
    assert.ok(last.roughness[0] >= 0.4 && last.roughness[0] <= 1);
    // Every source texel, including single-row/column borders, is covered.
    for (const level of pyramid.levels) {
      for (let i = 0; i < level.width * level.height; i += 1) {
        assert.ok(level.coverage[i] > 0, `level ${level.level} texel ${i} has coverage`);
      }
    }
  }
});

test('edge participation records partial-coverage border texels', () => {
  const surface = createTestChart(33, 17);
  const pyramid = buildAwarePyramid(surface);
  const report = edgeParticipation(pyramid);
  assert.equal(report[0].partialCoverageTexels, 0);
  // Every non-square reduction of an odd axis leaves partial border blocks.
  for (const entry of report.slice(1, -1)) {
    assert.ok(entry.partialCoverageTexels > 0, `level ${entry.level} border participates`);
    assert.ok(entry.minCoverage > 0 && entry.minCoverage < 1);
  }
  assert.equal(report.at(-1).width, 1);
  assert.equal(report.at(-1).height, 1);
});

test('test chart edge column carries the only y tilt and distinct roughness', () => {
  const surface = createTestChart(33, 17);
  for (let y = 0; y < 17; y += 1) {
    for (let x = 0; x < 32; x += 1) {
      assert.equal(surface.ny[y * 33 + x], 0, `interior texel (${x},${y}) has no y tilt`);
    }
    assert.notEqual(surface.ny[y * 33 + 32], 0);
  }
  // The y-tilted column survives into level 1's last-column texels.
  const pyramid = buildAwarePyramid(surface);
  const level1 = pyramid.levels[1];
  let edgeTiltSeen = false;
  for (let y = 0; y < level1.height; y += 1) {
    const index = y * level1.width + (level1.width - 1);
    if (Math.abs(level1.ny[index]) > 0.01) edgeTiltSeen = true;
  }
  assert.ok(edgeTiltSeen, 'edge column direction is visible in reduced level');
});

test('test chart rejects even widths', () => {
  assert.throws(() => createTestChart(32, 17), /odd/);
});
