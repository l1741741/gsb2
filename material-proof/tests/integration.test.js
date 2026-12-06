// End-to-end proof checks against exported PNG bytes: the same artifacts the
// browser page downloads, decoded again with the Node codec.

import test from 'node:test';
import assert from 'node:assert/strict';
import { buildAwarePyramid } from '../src/pyramid.js';
import {
  createFlatSurface,
  createInterleavedSurface,
  createTestChart,
} from '../src/pattern.js';
import { decodePng } from '../src/png.js';
import {
  encodeNormalPng,
  encodeRoughnessPng,
  parseNormalPng,
  parseRoughnessPng,
} from '../src/encode.js';

function decodeLevel(level) {
  const normal = parseNormalPng(decodePng(encodeNormalPng(level)));
  const roughness = parseRoughnessPng(decodePng(encodeRoughnessPng(level)));
  return { normal, roughness: roughness.roughness };
}

test('exported test chart level proves the odd edge column participated', () => {
  const surface = createTestChart(33, 17);
  const pyramid = buildAwarePyramid(surface);
  // Level 2 is 9x5: the 33rd column has already been folded into border texels.
  const level = pyramid.levels[2];
  assert.equal(level.width, 9);
  const { normal, roughness } = decodeLevel(level);

  let edgeTiltTexels = 0;
  for (let y = 0; y < level.height; y += 1) {
    const index = y * level.width + (level.width - 1);
    // Only the edge column carried a y tilt in the source; its survival in
    // exported bytes proves the border column entered the down-sampling.
    if (Math.abs(normal.ny[index]) > 0.01) edgeTiltTexels += 1;
  }
  assert.ok(edgeTiltTexels > 0, 'edge-column y tilt visible in exported level');

  // The flat half of the chart keeps its input roughness (0.35) at every
  // exported texel whose source block stayed inside the flat region.
  const flatSourceWidth = 16; // columns 0..15 of the 33-wide chart
  const flatLevelWidth = Math.ceil(flatSourceWidth / 4);
  let flatTexelsChecked = 0;
  for (let y = 0; y < level.height; y += 1) {
    for (let x = 0; x < flatLevelWidth; x += 1) {
      const index = y * level.width + x;
      assert.ok(Math.abs(roughness[index] - 0.35) < 0.02, `flat texel (${x},${y}) keeps roughness`);
      flatTexelsChecked += 1;
    }
  }
  assert.ok(flatTexelsChecked > 0);

  // Interleaved region exported texels must be rougher than the flat ones.
  const interleavedRoughness = [];
  for (let y = 0; y < level.height; y += 1) {
    for (let x = flatLevelWidth; x < level.width - 1; x += 1) {
      interleavedRoughness.push(roughness[y * level.width + x]);
    }
  }
  assert.ok(Math.max(...interleavedRoughness) > 0.45, 'cancelling ridges widen the highlight');
});

test('flat versus interleaved exports show the distant-highlight contrast', () => {
  const flat = buildAwarePyramid(createFlatSurface(33, 17)).levels[3];
  const interleaved = buildAwarePyramid(createInterleavedSurface(33, 17)).levels[3];
  const flatExport = decodeLevel(flat);
  const mixedExport = decodeLevel(interleaved);

  assert.deepEqual([flat.width, flat.height], [interleaved.width, interleaved.height]);
  const flatMax = Math.max(...flatExport.roughness);
  const mixedMax = Math.max(...mixedExport.roughness);
  const mixedMin = Math.min(...mixedExport.roughness);
  assert.ok(flatMax < mixedMax, 'flat chart stays smooth while interleaved chart gets rough');
  assert.ok(mixedMin >= 0.35 - 0.5 / 255, 'roughness never drops below the input value beyond 8-bit quantization');
  // Flat normals remain +z after a full export round trip.
  for (let i = 0; i < flat.width * flat.height; i += 1) {
    assert.ok(Math.abs(flatExport.normal.nz[i] - 1) < 0.01);
    assert.ok(Math.abs(flatExport.normal.nx[i]) < 0.01);
  }
});
