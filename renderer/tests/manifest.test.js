import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import { validateImageMetadata, validateManifest } from '../src/manifest.js';
import { computePlacement, unionRect } from '../src/placement.js';
import { blendPremultiplied, blendStraightAlpha, alphaBounds } from '../src/blend.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const assetDir = path.join(here, '..', 'demo', 'assets', 'turntable');
const readJson = (name) => JSON.parse(fs.readFileSync(path.join(assetDir, name), 'utf8'));

const validRow = {
  id: 'ok',
  angle: 10,
  image: 'v010.png',
  frame: { width: 440, height: 440 },
  visible: { x: 103, y: 59, width: 267, height: 322 },
  anchor: { x: 220, y: 380 },
};

test('accepts the generated manifest and keeps views sorted clockwise', () => {
  const result = validateManifest(readJson('manifest.json'));
  assert.deepEqual(result.issues, []);
  assert.equal(result.views.length, 6);
  assert.deepEqual(
    result.views.map((view) => view.angle),
    [10, 72, 118, 196, 250, 305],
  );
  assert.equal(result.views[0].image, 'v010.png');
});

test('reports missing angles, duplicates, bad anchors, and missing images', () => {
  const manifest = readJson('manifest-broken.json');
  const result = validateManifest(manifest);
  const codes = new Set(result.issues.map((entry) => entry.code));

  assert.ok(codes.has('angle-missing'));
  assert.ok(codes.has('angle-duplicate'));
  assert.ok(codes.has('image-missing') || codes.has('anchor-outside-visible'));

  const missing = result.issues.find((entry) => entry.code === 'angle-missing');
  assert.equal(missing.viewId, 'vNoAngle');
  assert.match(missing.message, /angle/i);

  const duplicates = result.issues.filter((entry) => entry.code === 'angle-duplicate');
  assert.equal(duplicates.length, 2);
  assert.deepEqual(duplicates.map((entry) => entry.viewId).sort(), ['v196', 'vDup']);

  // The missing-file row is structurally valid; it survives table validation
  // and is caught by the image-load pass instead.
  assert.equal(result.views.length, 7);
  assert.ok(result.views.some((view) => view.id === 'vMissingImage'));
  assert.ok(!result.views.some((view) => view.id === 'vDup'));
  assert.ok(!result.views.some((view) => view.id === 'vNoAngle'));
  assert.ok(!result.views.some((view) => view.id === 'vBadAnchor'));

  const loadIssues = validateImageMetadata(result.views, new Map(
    result.views.map((view) => [view.id, view.id === 'vMissingImage'
      ? new Error('404')
      : { width: view.frame.width, height: view.frame.height }]),
  ));
  assert.ok(loadIssues.some((entry) => entry.code === 'image-load' && entry.viewId === 'vMissingImage'));
});

test('duplicate detection treats 350 and -10 as the same heading', () => {
  const result = validateManifest({
    views: [
      { ...validRow, id: 'a', angle: 350 },
      { ...validRow, id: 'b', angle: -10 },
      { ...validRow, id: 'c', angle: 340 },
    ],
  });
  assert.equal(result.issues.filter((entry) => entry.code === 'angle-duplicate').length, 2);
  assert.equal(result.views.length, 2);
});

test('normalizes out-of-turn angles with a visible warning', () => {
  const result = validateManifest({
    views: [
      { ...validRow, id: 'a', angle: 375 },
      { ...validRow, id: 'b', angle: 40 },
    ],
  });
  assert.equal(result.views[0].angle, 15);
  const warning = result.issues.find((entry) => entry.code === 'angle-normalized');
  assert.equal(warning.severity, 'warning');
  assert.equal(warning.viewId, 'a');
});

test('flags load failures and frame/visible mismatches against real images', () => {
  const result = validateManifest(readJson('manifest.json'));
  const results = new Map();
  results.set('v010', { width: 440, height: 440 });
  results.set('v072', { width: 440, height: 440 }); // deliberately wrong frame
  results.set('v118', new Error('decode failed'));
  results.set('v196', { width: 200, height: 200 }); // too small for the visible box
  for (const view of result.views.filter((entry) => entry.id !== 'v196')) {
    if (!results.has(view.id)) results.set(view.id, { width: view.frame.width, height: view.frame.height });
  }
  const issues = validateImageMetadata(result.views, results);
  assert.ok(issues.some((entry) => entry.code === 'image-load' && entry.viewId === 'v118'));
  assert.ok(issues.some((entry) => entry.code === 'frame-mismatch' && entry.viewId === 'v072'));
  assert.ok(issues.some((entry) => entry.code === 'visible-out-of-image'));
});

test('placement keeps every anchor on the same foot despite different crops', () => {
  const foot = { x: 480, y: 470 };
  const height = 260;
  const views = [
    { id: 'wide', angle: 10, image: 'a.png', note: null, crop: null,
      visible: { x: 103, y: 59, width: 267, height: 322 }, anchor: { x: 220, y: 380 },
      frame: { width: 440, height: 440 } },
    { id: 'tight', angle: 125, image: 'b.png', note: null, crop: null,
      visible: { x: 96, y: 59, width: 192, height: 322 }, anchor: { x: 198, y: 380 },
      frame: { width: 396, height: 440 } },
    { id: 'offset', angle: 60, image: 'c.png', note: null, crop: null,
      visible: { x: 163, y: 93, width: 180, height: 322 }, anchor: { x: 246, y: 414 },
      frame: { width: 458, height: 472 } },
  ];

  const layers = computePlacement(
    views.map((view) => ({ view, weight: 1 / views.length })),
    { footX: foot.x, footY: foot.y, objectHeight: height },
  );

  assert.equal(layers.length, 3);
  for (const layer of layers) {
    // Scaling is driven by the visible box only.
    assert.ok(Math.abs(layer.drawRect.height - height) < 1e-9);
    assert.ok(Math.abs(layer.drawRect.width / layer.drawRect.height
      - layer.sourceRect.width / layer.sourceRect.height) < 1e-9);
    // Anchor fraction inside the visible box maps onto the same screen point.
    const fractionX = (layer.anchorSource.x - layer.sourceRect.x) / layer.sourceRect.width;
    const fractionY = (layer.anchorSource.y - layer.sourceRect.y) / layer.sourceRect.height;
    assert.ok(Math.abs(layer.drawRect.x + fractionX * layer.drawRect.width - foot.x) < 1e-6);
    assert.ok(Math.abs(layer.drawRect.y + fractionY * layer.drawRect.height - foot.y) < 1e-6);
    assert.deepEqual(layer.anchorScreen, foot);
  }

  const wide = layers[0];
  const offset = layers[2];
  assert.ok(Math.abs(wide.scale - offset.scale) < 1e-9, 'same visible height gives same scale');
  assert.notEqual(wide.drawRect.width, offset.drawRect.width, 'mismatched crops still differ in width');
});

test('placement scales each layer by its own visible height and still shares the foot', () => {
  const tail = { image: 'b.png', note: null, crop: null, frame: { width: 200, height: 200 } };
  const tall = {
    id: 'tall', angle: 10, ...tail,
    visible: { x: 40, y: 30, width: 120, height: 160 },
    anchor: { x: 100, y: 170 },
  };
  const short = {
    id: 'short', angle: 200, ...tail,
    visible: { x: 20, y: 60, width: 90, height: 100 },
    anchor: { x: 60, y: 150 },
  };
  const footPoint = { x: 300, y: 400 };
  const layers = computePlacement(
    [{ view: tall, weight: 0.5 }, { view: short, weight: 0.5 }],
    { footX: footPoint.x, footY: footPoint.y, objectHeight: 160 },
  );

  assert.ok(Math.abs(layers[0].scale - 1) < 1e-9, '160/160');
  assert.ok(Math.abs(layers[1].scale - 1.6) < 1e-9, '160/100');
  assert.ok(Math.abs(layers[1].drawRect.height - 160) < 1e-9);
  assert.ok(Math.abs(layers[1].drawRect.width - 144) < 1e-9);
  for (const layer of layers) {
    assert.deepEqual(layer.anchorScreen, footPoint);
  }
});

test('placement rejects zero-height visible boxes', () => {
  assert.throws(() => computePlacement(
    [{ view: { id: 'x', visible: { x: 0, y: 0, width: 10, height: 0 }, anchor: { x: 5, y: 0 } }, weight: 1 }],
    { footX: 0, footY: 0, objectHeight: 100 },
  ), /visible rectangle is invalid/);
});

test('unionRect encloses every layer rectangle', () => {
  assert.deepEqual(unionRect([
    { x: 10, y: 20, width: 100, height: 50 },
    { x: 40, y: 5, width: 30, height: 120 },
  ]), { x: 10, y: 5, width: 100, height: 120 });
});

test('premultiplied blending ignores black padding instead of darkening', () => {
  const width = 4;
  const height = 1;
  // Frame A: red opaque on the left, fully transparent black on the right.
  const a = {
    data: Uint8ClampedArray.from([
      200, 20, 20, 255, 0, 0, 0, 0,
      200, 20, 20, 255, 0, 0, 0, 0,
    ]),
    width, height,
  };
  // Frame B: fully transparent black on the left, blue opaque on the right.
  const b = {
    data: Uint8ClampedArray.from([
      0, 0, 0, 0, 30, 40, 210, 255,
      0, 0, 0, 0, 30, 40, 210, 255,
    ]),
    width, height,
  };

  const frames = [
    { ...a, weight: 0.5 },
    { ...b, weight: 0.5 },
  ];

  const premultiplied = blendPremultiplied(frames);
  const straight = blendStraightAlpha(frames);

  // Padding contributes nothing: the opaque pixels keep their full colour.
  assert.deepEqual([...premultiplied.data.slice(0, 4)], [200, 20, 20, 128]);
  assert.deepEqual([...premultiplied.data.slice(4, 8)], [30, 40, 210, 128]);

  // The naive straight average visibly drags the colour toward black.
  assert.deepEqual([...straight.data.slice(0, 4)], [100, 10, 10, 128]);
  assert.deepEqual([...straight.data.slice(4, 8)], [15, 20, 105, 128]);
});

test('premultiplied blending rejects mismatched sizes and bad weights', () => {
  const a = { data: Uint8ClampedArray.from([0, 0, 0, 0]), width: 1, height: 1, weight: 1 };
  assert.throws(() => blendPremultiplied([a, { ...a, width: 2, height: 2, data: Uint8ClampedArray.from([0, 0, 0, 0]) }]), /dimensions/);
  assert.throws(() => blendPremultiplied([{ ...a, weight: 0.5 }]), /sum to 1/);
  assert.throws(() => blendPremultiplied([{ ...a, weight: -1 }]), /non-negative/);
  assert.throws(() => blendPremultiplied([]), /at least one/);
});

test('alpha bounds of the fixture frames are tight around the prop', () => {
  const manifest = readJson('manifest.json');
  for (const view of manifest.views) {
    const file = fs.readFileSync(path.join(assetDir, view.image));
    const decoded = decodePng(file);
    const bounds = alphaBounds(decoded.data, decoded.width, decoded.height);
    assert.deepEqual(bounds, view.visible, `${view.id} visible box`);
    assert.equal(decoded.width, view.frame.width);
    assert.equal(decoded.height, view.frame.height);
    // The anchor must sit inside the alpha-tight box.
    assert.ok(view.anchor.x >= bounds.x && view.anchor.x <= bounds.x + bounds.width);
    assert.ok(view.anchor.y >= bounds.y && view.anchor.y <= bounds.y + bounds.height);
  }
});

/** Minimal PNG decoder for the fixtures: 8-bit RGBA, filter 0, single IDAT. */
function decodePng(buffer) {
  const signature = buffer.subarray(0, 8).toString('hex');
  assert.equal(signature, '89504e470d0a1a0a');
  let offset = 8;
  let width = 0;
  let height = 0;
  const idatChunks = [];
  while (offset < buffer.length) {
    const length = buffer.readUInt32BE(offset);
    const type = buffer.subarray(offset + 4, offset + 8).toString('ascii');
    const payload = buffer.subarray(offset + 8, offset + 8 + length);
    if (type === 'IHDR') {
      width = payload.readUInt32BE(0);
      height = payload.readUInt32BE(4);
      assert.equal(payload[8], 8);
      assert.equal(payload[9], 6);
    } else if (type === 'IDAT') {
      idatChunks.push(payload);
    }
    offset += 12 + length;
  }
  const raw = zlib.inflateSync(Buffer.concat(idatChunks));
  const data = new Uint8ClampedArray(width * height * 4);
  const stride = width * 4;
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * (stride + 1);
    assert.equal(raw[rowStart], 0, 'fixture PNGs use filter 0');
    data.set(raw.subarray(rowStart + 1, rowStart + 1 + stride), y * stride);
  }
  return { data, width, height };
}
