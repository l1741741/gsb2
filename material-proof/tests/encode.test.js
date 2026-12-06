import test from 'node:test';
import assert from 'node:assert/strict';
import { decodePng, encodePng } from '../src/png.js';
import {
  QUANT_TOLERANCE_NORMAL,
  QUANT_TOLERANCE_ROUGHNESS,
  encodeNormalPng,
  encodeRoughnessPng,
  exportLevel,
  parseNormalPng,
  parseRoughnessPng,
  reimportLevel,
  surfaceFromPngs,
} from '../src/encode.js';
import { buildAwarePyramid } from '../src/pyramid.js';
import { createTestChart } from '../src/pattern.js';

test('grayscale and RGB PNGs round-trip through the codec', () => {
  const width = 5;
  const height = 3;
  const gray = Uint8ClampedArray.from({ length: width * height }, (_, i) => (i * 37) % 256);
  const rgb = Uint8ClampedArray.from({ length: width * height * 3 }, (_, i) => (i * 13 + 7) % 256);
  for (const [channels, data] of [[1, gray], [3, rgb]]) {
    const decoded = decodePng(encodePng(width, height, channels, data));
    assert.deepEqual([decoded.width, decoded.height, decoded.channels], [width, height, channels]);
    assert.deepEqual(Array.from(decoded.data), Array.from(data));
  }
});

test('PNG decoder rejects non-PNG input', () => {
  assert.throws(() => decodePng(Uint8Array.from([1, 2, 3, 4])), /PNG/);
});

test('surface PNGs encode the documented byte mapping', () => {
  const surface = createTestChart(33, 17);
  const normalBytes = parseNormalPng(decodePng(encodeNormalPng(surface)));
  const roughBytes = parseRoughnessPng(decodePng(encodeRoughnessPng(surface)));
  // Flat texel (0,0) maps to (128,128,255).
  assert.deepEqual(
    [normalBytes.nx[0], normalBytes.ny[0], normalBytes.nz[0]].map((v) => Math.round((v * 0.5 + 0.5) * 255)),
    [128, 128, 255],
  );
  for (let i = 0; i < surface.width * surface.height; i += 1) {
    assert.ok(Math.abs(normalBytes.nx[i] - surface.nx[i]) <= QUANT_TOLERANCE_NORMAL);
    assert.ok(Math.abs(normalBytes.ny[i] - surface.ny[i]) <= QUANT_TOLERANCE_NORMAL);
    assert.ok(Math.abs(normalBytes.nz[i] - surface.nz[i]) <= QUANT_TOLERANCE_NORMAL);
    assert.ok(Math.abs(roughBytes.roughness[i] - surface.roughness[i]) <= QUANT_TOLERANCE_ROUGHNESS);
  }
});

test('exported level re-imports and rebuilds an identical proof', () => {
  const surface = createTestChart(33, 17);
  const pyramid = buildAwarePyramid(surface);
  const exportedLevel = 3;
  const bundle = exportLevel(pyramid, exportedLevel, {
    source: { normalPng: 'testchart_normal.png', roughnessPng: 'testchart_roughness.png', width: 33, height: 17 },
    exportedAt: '2026-12-07T00:00:00Z',
  });
  assert.equal(bundle.manifest.exportedLevel, exportedLevel);
  assert.equal(bundle.manifest.totalLevels, pyramid.levels.length);
  assert.deepEqual(
    bundle.manifest.levelSizes.map(({ width, height }) => [width, height]),
    pyramid.levels.map((level) => [level.width, level.height]),
  );
  assert.equal(bundle.manifest.source.normalPng, 'testchart_normal.png');

  const { surface: rebuilt, pyramid: rebuiltPyramid } = reimportLevel(
    bundle.normalPng,
    bundle.roughnessPng,
    bundle.manifest,
  );
  const original = pyramid.levels[exportedLevel];
  assert.equal(rebuilt.width, original.width);
  assert.equal(rebuilt.height, original.height);
  for (let i = 0; i < rebuilt.width * rebuilt.height; i += 1) {
    for (const component of ['nx', 'ny', 'nz']) {
      assert.ok(
        Math.abs(rebuilt[component][i] - original[component][i]) <= QUANT_TOLERANCE_NORMAL,
        `${component}[${i}] reproduces within normal quantization`,
      );
    }
    assert.ok(
      Math.abs(rebuilt.roughness[i] - original.roughness[i]) <= QUANT_TOLERANCE_ROUGHNESS,
      `roughness[${i}] reproduces within roughness quantization`,
    );
  }

  // Rebuilding from the exported level continues the same chain to 1x1.
  assert.equal(rebuiltPyramid.levels.at(-1).width, 1);
  assert.equal(rebuiltPyramid.levels.at(-1).height, 1);
});

test('mismatched normal and roughness sizes are rejected', () => {
  const normal = encodePng(4, 2, 3, new Uint8Array(24).fill(128));
  const roughness = encodePng(3, 2, 1, new Uint8Array(6));
  assert.throws(
    () => surfaceFromPngs(decodePng(normal), decodePng(roughness)),
    /same size/,
  );
});
