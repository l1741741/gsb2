import test from 'node:test';
import assert from 'node:assert/strict';
import {
  HeightField,
  createHeightField,
  denormalizeToUint16,
  isNoData,
  normalizeUint16,
} from '../src/heightfield.js';import {
  exportHeightFieldPreviewPng,
  exportHeightFieldRaw,
  loadHeightFieldFromRaw,
} from '../src/loader.js';
import { decodePng } from '../src/png.js';

function makeField({ signed = false, mask } = {}) {
  const width = 4;
  const height = 3;
  const values = new Float32Array(width * height);
  values.fill(signed ? 0.2 : 0.4);
  values[0] = signed ? -0.8 : 0.1;
  return createHeightField({
    width,
    height,
    values,
    mask: mask ?? new Uint8Array(width * height).fill(1),
    signed,
    physicalWidthMm: 80,
    physicalHeightMm: 60,
    amplitudeMm: 5,
  });
}

test('normalized uint16 mapping handles unsigned and signed conventions', () => {
  assert.equal(normalizeUint16(0, false), 0);
  assert.ok(Math.abs(normalizeUint16(65535, false) - 1) < 1e-9);
  assert.equal(normalizeUint16(32768, true), 0);
  assert.equal(normalizeUint16(0, true), -1);
  assert.ok(Math.abs(normalizeUint16(65535, true) - (32767 / 32768)) < 1e-9);
  assert.equal(denormalizeToUint16(0, true), 32768);
  assert.equal(denormalizeToUint16(-1, true), 0);
  assert.equal(denormalizeToUint16(1, false), 65535);
});

test('grid/world coordinate conversion is the inverse mapping', () => {
  const field = makeField();
  const [wx, wy] = field.gridToWorld(0, 0);
  assert.equal(wx, -40);
  assert.equal(wy, 30);
  const [gx, gy] = field.worldToGrid(wx, wy);
  assert.equal(gx, 0);
  assert.equal(gy, 0);
  const [gx2, gy2] = field.worldToGrid(0, 0);
  assert.equal(gx2, 1.5);
  assert.equal(gy2, 1);
});

test('bilinear sampling interpolates and propagates no-data holes', () => {
  const field = makeField();
  // sampleNormalized takes WORLD millimetres; grid point (0,0) is the corner.
  const corner = field.gridToWorld(0, 0);
  assert.ok(Math.abs(field.sampleNormalized(corner[0], corner[1]) - 0.1) < 1e-6);
  const neighbor = field.gridToWorld(1, 0);
  assert.ok(field.sampleNormalized(neighbor[0], neighbor[1]) > 0.1);
  assert.ok(isNoData(field.sampleNormalized(999, 999)));
  // Mask a cell whose bilinear footprint covers the corner sample; the hole
  // must propagate rather than smear valid relief across it.
  const mask = new Uint8Array(field.width * field.height).fill(1);
  mask[1] = 0; // cell (1, 0)
  const holed = makeField({ mask });
  assert.ok(isNoData(holed.sampleNormalized(corner[0], corner[1])));
});

test('surface height scales with exaggeration but lateral size does not', () => {
  const field = makeField();
  const base = field.surfaceHeightMm(0, 0, 1);
  const doubled = field.surfaceHeightMm(0, 0, 2);
  assert.ok(Math.abs(doubled - base * 2) < 1e-9);
  assert.equal(field.physicalWidthMm, 80);
  assert.equal(field.cellWidthMm, 80 / 3);
});

test('rejects out-of-range heights and bad physical dimensions', () => {
  // The factory clamps by contract; the strict HeightField constructor is
  // what rejects out-of-range normalized heights.
  const values = new Float32Array(12);
  values.fill(2);
  assert.throws(
    () => new HeightField({
      width: 4, height: 3, values,
      mask: new Uint8Array(12).fill(1),
      physicalWidthMm: 10, physicalHeightMm: 10, amplitudeMm: 1,
    }),
    /outside/,
  );
  const okValues = new Float32Array(12);
  assert.throws(
    () => createHeightField({
      width: 4, height: 3, values: okValues,
      mask: new Uint8Array(12).fill(1),
      physicalWidthMm: 0, physicalHeightMm: 10, amplitudeMm: 1,
    }),
    /dimensions/,
  );
});

test('factory clamps otherwise-valid inputs into the normalized range', () => {
  const values = new Float32Array(12);
  values.fill(2);
  const field = createHeightField({
    width: 4, height: 3, values,
    mask: new Uint8Array(12).fill(1),
    physicalWidthMm: 10, physicalHeightMm: 10, amplitudeMm: 1,
  });
  assert.ok(field.values.every((value) => value === 1));
});

test('raw export round-trips through the raw loader including the mask', async () => {
  const mask = new Uint8Array(12).fill(1);
  mask[5] = 0;
  const field = makeField({ signed: true, mask });
  const { bytes, header } = exportHeightFieldRaw(field);
  const reloaded = await loadHeightFieldFromRaw(bytes, header);
  assert.equal(reloaded.width, field.width);
  assert.equal(reloaded.height, field.height);
  assert.equal(reloaded.signed, true);
  assert.equal(reloaded.mask[5], 0);
  assert.equal(reloaded.mask[0], 1);
  for (let i = 0; i < field.values.length; i += 1) {
    if (mask[i] === 1) {
      assert.ok(Math.abs(reloaded.values[i] - field.values[i]) <= 1 / 32768 + 1e-6);
    }
  }
  assert.equal(reloaded.physicalWidthMm, 80);
  assert.equal(reloaded.amplitudeMm, 5);
});

test('raw loader rejects payloads whose length disagrees with the header', async () => {
  const header = {
    width: 4, height: 3, physicalWidthMm: 10, physicalHeightMm: 10, amplitudeMm: 1,
  };
  await assert.rejects(() => loadHeightFieldFromRaw(new Uint8Array(10), header), /payload/);
});

test('preview PNG renders no-data as mid-gray and keeps dimensions', async () => {
  const mask = new Uint8Array(12).fill(1);
  mask[2] = 0;
  const field = makeField({ mask });
  const png = await exportHeightFieldPreviewPng(field);
  const decoded = await decodePng(png);
  assert.equal(decoded.width, 4);
  assert.equal(decoded.height, 3);
  assert.equal(decoded.data[2], 128);
  assert.notEqual(decoded.data[0], 128);
});

test('stats separate negative relief from missing cells', () => {
  const field = makeField({ signed: true });
  const stats = field.stats();
  assert.equal(stats.valid, 12);
  assert.equal(stats.missing, 0);
  assert.ok(stats.negatives >= 1);
  assert.ok(stats.min < 0);
});

test('HeightField flags the outer grid ring as image edges', () => {
  const field = makeField();
  assert.equal(field.isEdgeCell(0, 2), true);
  assert.equal(field.isEdgeCell(3, 0), true);
  assert.equal(field.isEdgeCell(1, 1), false);
});
