import test from 'node:test';
import assert from 'node:assert/strict';
import { crc32 } from '../src/hf/crc32.js';
import { encodeGray16PNG, encodeRGBAPNG, decodePNG, samplesFromDecoded } from '../src/hf/png.js';
import { zipStore } from '../src/hf/zip.js';
import { createField, validateParams, edgeMask, countClasses, zMm } from '../src/hf/field.js';
import { generateDataset, DATASET_SPECS, ZERO_RAW, NODATA_RAW } from '../src/hf/generate.js';
import { computeShadowMap } from '../src/hf/shadow.js';
import { renderFrame } from '../src/hf/raster.js';
import { niceScaleBar, createCamera } from '../src/hf/camera.js';
import { buildReviewBundle } from '../src/hf/review.js';

test('crc32 matches the standard check vector', () => {
  assert.equal(crc32(new TextEncoder().encode('123456789')), 0xcbf43926);
});

test('16-bit grayscale PNG round-trips every sample exactly', async () => {
  const nx = 17;
  const ny = 13;
  const values = new Uint16Array(nx * ny);
  for (let k = 0; k < values.length; k += 1) values[k] = (k * 9973) % 65536;
  const png = await encodeGray16PNG(nx, ny, values);
  assert.equal(png[0], 0x89);
  assert.equal(png[1], 0x50);
  const decoded = await decodePNG(png);
  assert.equal(decoded.bitDepth, 16);
  assert.equal(decoded.colorType, 0);
  const { gray } = samplesFromDecoded(decoded);
  assert.deepEqual(Array.from(gray), Array.from(values));
});

test('8-bit RGBA PNG round-trips', async () => {
  const w = 4;
  const h = 3;
  const rgba = new Uint8ClampedArray(w * h * 4);
  for (let p = 0; p < w * h; p += 1) {
    rgba[p * 4] = p * 20;
    rgba[p * 4 + 1] = 255 - p * 10;
    rgba[p * 4 + 2] = 128;
    rgba[p * 4 + 3] = 255;
  }
  const png = await encodeRGBAPNG(w, h, rgba);
  const decoded = await decodePNG(png);
  assert.equal(decoded.colorType, 6);
  assert.equal(decoded.bitDepth, 8);
  assert.deepEqual(Array.from(decoded.data), Array.from(rgba));
});

test('ZIP store writer emits local headers, central directory and EOCD', () => {
  const zip = zipStore([
    { name: 'params.json', data: new TextEncoder().encode('{"a":1}') },
    { name: 'shade.png', data: new Uint8Array([137, 80, 78, 71, 1, 2, 3]) },
  ]);
  assert.equal(zip[0], 0x50);
  assert.equal(zip[1], 0x4b);
  assert.ok(Buffer.from(zip).includes(Buffer.from('params.json')));
  assert.ok(Buffer.from(zip).includes(Buffer.from('shade.png')));
  // EOCD signature near the end.
  const tail = zip.subarray(zip.length - 22);
  assert.equal(tail[0], 0x50);
  assert.equal(tail[1], 0x4b);
  assert.equal(tail[2], 0x05);
  assert.equal(tail[3], 0x06);
});

test('height mapping is signed and scales with heightScale only on Z', () => {
  const raw = new Uint16Array([0, ZERO_RAW, 65535, 0, ZERO_RAW, 65535]);
  const field = createField({ nx: 3, ny: 2, raw, physicalWidthMm: 30, physicalHeightMm: 10, nodataEnabled: false });
  const p = validateParams({ spanMm: 8, zeroNorm: 0.5, heightScale: 1 });
  assert.ok(zMm(field, 0, p) < 0);
  assert.ok(Math.abs(zMm(field, 1, p)) < 1e-3); // raw 32768 vs exact zero 32767.5
  assert.ok(Math.abs(zMm(field, 2, p) - 4) < 1e-6);
  const p2 = validateParams({ ...p, heightScale: 2 });
  assert.ok(Math.abs(zMm(field, 2, p2) - 8) < 1e-6);
  // Lateral pitch is untouched by height scale.
  assert.equal(field.physicalWidthMm / field.nx, 10);
});

test('edge mask is exactly the perimeter ring and classes are counted', () => {
  const field = generateDataset('steps');
  const edge = edgeMask(field);
  let count = 0;
  for (const v of edge) count += v;
  assert.equal(count, 2 * field.nx + 2 * field.ny - 4);
  const counts = countClasses(field, validateParams(DATASET_SPECS[0].recommended));
  assert.ok(counts.nodata > 0);
  assert.ok(counts.negative > 0);
  assert.equal(counts.edge, count);
});

test('generators are deterministic across calls', () => {
  const a = generateDataset('ridges');
  const b = generateDataset('ridges');
  assert.deepEqual(Array.from(a.raw), Array.from(b.raw));
  assert.equal(a.nx, 320);
  assert.equal(a.ny, 200);
  const label = generateDataset('lowangle');
  assert.ok(label.raw.some((v) => v > ZERO_RAW + 10000));
  assert.ok(label.raw.some((v) => v === NODATA_RAW));
});

function blockField() {
  const nx = 48;
  const ny = 48;
  const raw = new Uint16Array(nx * ny).fill(ZERO_RAW);
  for (let j = 16; j < 32; j += 1) {
    for (let i = 18; i < 26; i += 1) raw[j * nx + i] = 56000;
  }
  return createField({ nx, ny, raw, physicalWidthMm: 96, physicalHeightMm: 96, nodataEnabled: false });
}

function shadowCentroid(shadow, nx, ny) {
  let si = 0; let sj = 0; let c = 0;
  for (let j = 0; j < ny; j += 1) {
    for (let i = 0; i < nx; i += 1) {
      if (shadow.factor[j * nx + i] > 0.5) { si += i; sj += j; c += 1; }
    }
  }
  return { i: si / c, j: sj / c, c };
}

test('cast shadow falls opposite the light horizontal direction', () => {
  const field = blockField();
  const right = computeShadowMap(field, validateParams({ lightAzDeg: 0, lightElDeg: 18 }));
  const cRight = shadowCentroid(right, 48, 48);
  assert.ok(cRight.c > 0, 'right-side light should cast shadow');
  assert.ok(cRight.i < 18, `shadow should be left of block, centroid ${cRight.i}`);

  const left = computeShadowMap(field, validateParams({ lightAzDeg: 180, lightElDeg: 18 }));
  const cLeft = shadowCentroid(left, 48, 48);
  assert.ok(cLeft.c > 0);
  assert.ok(cLeft.i > 26, `shadow should be right of block, centroid ${cLeft.i}`);

  const top = computeShadowMap(field, validateParams({ lightAzDeg: 0, lightElDeg: 89.9 }));
  assert.equal(top.stats.shadowed, 0);
});

test('shadow map is identical on repeated computation and independent of camera params', () => {
  const field = generateDataset('steps');
  const p = validateParams(DATASET_SPECS[0].recommended);
  const a = computeShadowMap(field, p);
  const b = computeShadowMap(field, p);
  assert.deepEqual(Array.from(a.factor), Array.from(b.factor));
  // The shadow module does not even receive camera parameters.
  const pCam = validateParams({ ...p, camAzDeg: 999, camElDeg: 10 });
  const c = computeShadowMap(field, pCam);
  assert.deepEqual(Array.from(c.factor), Array.from(a.factor));
});

test('rendering is deterministic and produces synchronized buffers', () => {
  const field = generateDataset('steps');
  const p = validateParams(DATASET_SPECS[0].recommended);
  const shadow = computeShadowMap(field, p);
  const a = renderFrame(field, p, { width: 320, height: 200, shadow });
  const b = renderFrame(field, p, { width: 320, height: 200, shadow });
  assert.deepEqual(Array.from(a.shade.data), Array.from(b.shade.data));
  assert.deepEqual(Array.from(a.maskGray), Array.from(b.maskGray));
  assert.equal(a.shade.data.length, 320 * 200 * 4);
  assert.equal(a.maskGray.length, 320 * 200);
  // Every pixel has a category color (opaque).
  for (let pxl = 3; pxl < a.category.data.length; pxl += 4) {
    assert.equal(a.category.data[pxl], 255);
  }
});

test('camera rotation changes the view but the scale bar stays calibrated', () => {
  const field = generateDataset('ridges');
  const p0 = validateParams({ ...DATASET_SPECS[1].recommended, camAzDeg: 0, camElDeg: 90 });
  const camFront = createCamera({ width: 800, height: 500, field, params: p0, zMin: -2, zMax: 3 });
  const bar = niceScaleBar(camFront.ppm, 120);
  assert.ok(Math.abs(bar.px - bar.mm * camFront.ppm) < 1e-9);
  assert.ok(bar.px > 60 && bar.px < 260);

  const pOblique = validateParams({ ...p0, camAzDeg: -40, camElDeg: 40, heightScale: 4 });
  const camOblique = createCamera({ width: 800, height: 500, field, params: pOblique, zMin: -8, zMax: 12 });
  const bar2 = niceScaleBar(camOblique.ppm, 120);
  assert.ok(Math.abs(bar2.px - bar2.mm * camOblique.ppm) < 1e-9);
  // Front view at el 90 maps the top image row to the top of the screen.
  const topCenter = camFront.project(0, field.physicalHeightMm / 2 - 0.5 * (field.physicalHeightMm / field.nx), 0);
  const bottomCenter = camFront.project(0, -field.physicalHeightMm / 2 + 0.5 * (field.physicalHeightMm / field.ny), 0);
  assert.ok(topCenter.sy < bottomCenter.sy);
});

test('review bundle contains the same-view image set and standalone HTML', async () => {
  const field = generateDataset('lowangle');
  const p = validateParams(DATASET_SPECS[2].recommended);
  const bundle = await buildReviewBundle(field, p, { width: 640, height: 400, generatedAt: '2026-01-01T00:00:00.000Z' });
  const names = bundle.files.map((f) => f.name);
  for (const expected of ['shade.png', 'shadow-mask.png', 'front-shade.png', 'front-shadow-mask.png', 'category.png', 'shadow-object.png', 'params.json', 'comparison.html']) {
    assert.ok(names.includes(expected), `missing ${expected}`);
  }
  for (const file of bundle.files) {
    assert.ok(file.bytes.length > 100);
    if (file.name.endsWith('.png')) assert.equal(file.bytes[0], 0x89);
  }
  assert.ok(bundle.html.includes('data:image/png;base64,'));
  assert.equal(bundle.paramsJson.camera.viewportWidth, 640);
  assert.ok(bundle.paramsJson.light.elevationDeg === 9);
});
