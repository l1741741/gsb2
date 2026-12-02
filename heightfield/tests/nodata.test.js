import test from 'node:test';
import assert from 'node:assert/strict';
import { createHeightField } from '../src/heightfield.js';
import { createCamera, fitViewport } from '../src/camera.js';
import { CLASS, renderHeightField } from '../src/render.js';

// Field with a hole well inside the border, plus a tall block whose shadow
// must never be recolored as nodata.
function holedField() {
  const width = 64;
  const height = 48;
  const values = new Float32Array(width * height).fill(0.1);
  const mask = new Uint8Array(width * height).fill(1);
  for (let y = 28; y < 36; y += 1) {
    for (let x = 28; x < 38; x += 1) mask[y * width + x] = 0;
  }
  for (let y = 8; y < 16; y += 1) {
    for (let x = 8; x < 16; x += 1) values[y * width + x] = 0.9;
  }
  return createHeightField({
    width, height, values, mask, signed: true,
    physicalWidthMm: 128, physicalHeightMm: 96, amplitudeMm: 8,
  });
}

test('no-data hole renders as a compact surface patch from an oblique view', () => {
  const field = holedField();
  const camera = createCamera({ azimuthDegrees: 35, elevationDegrees: 50, pixelsPerMm: 3 });
  const result = renderHeightField(field, camera, fitViewport(field, camera), {
    lightAzimuthDegrees: 270, lightElevationDegrees: 20, shadowBiasMm: 0.03,
  });
  const nodataIndices = [];
  for (let i = 0; i < result.classification.length; i += 1) {
    if (result.classification[i] === CLASS.NODATA) nodataIndices.push(i);
  }
  assert.ok(nodataIndices.length > 0, 'the hole must be visible');
  // Every nodata hit point must sit near the local surface height, never at
  // a deep well position far below the field's valid z range.
  const validZs = [];
  for (let i = 0; i < field.values.length; i += 1) {
    if (field.mask[i] === 1) validZs.push(field.values[i] * field.amplitudeMm);
  }
  const minZ = Math.min(...validZs);
  const maxZ = Math.max(...validZs);
  for (const index of nodataIndices) {
    const z = result.hitPoints[index * 3 + 2];
    assert.ok(Number.isFinite(z));
    assert.ok(z >= minZ - field.amplitudeMm && z <= maxZ + field.amplitudeMm,
      `nodata marker z ${z} escaped the surface height band [${minZ}, ${maxZ}]`);
  }
});

test('no-data count is stable in magnitude across camera azimuths', () => {
  const field = holedField();
  const counts = [0, 90, 180, 270].map((azimuth) => {
    const camera = createCamera({ azimuthDegrees: azimuth, elevationDegrees: 55, pixelsPerMm: 3 });
    const result = renderHeightField(field, camera, fitViewport(field, camera), {
      lightAzimuthDegrees: 300, lightElevationDegrees: 25, shadowBiasMm: 0.03,
    });
    return result.classification.reduce((sum, value) => sum + (value === CLASS.NODATA ? 1 : 0), 0);
  });
  for (const count of counts) assert.ok(count > 0, 'hole visible from every azimuth at 55deg');
  const spread = Math.max(...counts) / Math.min(...counts);
  assert.ok(spread < 2.5, `nodata area swung too much across views: ${counts.join(', ')}`);
});

test('nodata markers never carry shadow and are never written on background', () => {
  const field = holedField();
  const camera = createCamera({ azimuthDegrees: 35, elevationDegrees: 45, pixelsPerMm: 3 });
  const result = renderHeightField(field, camera, fitViewport(field, camera), {
    lightAzimuthDegrees: 270, lightElevationDegrees: 10, shadowBiasMm: 0.03,
  });
  for (let i = 0; i < result.classification.length; i += 1) {
    if (result.classification[i] === CLASS.NODATA) {
      assert.equal(result.shadowMask[i], 0);
      assert.ok(Number.isFinite(result.hitPoints[i * 3]));
    }
  }
});
