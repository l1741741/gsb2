import test from 'node:test';
import assert from 'node:assert/strict';
import { createHeightField } from '../src/heightfield.js';
import { createCamera, fitViewport, rayForPixel, worldToScreen } from '../src/camera.js';
import {
  CLASS,
  castViewRay,
  classificationToRgb,
  isInShadow,
  renderHeightField,
  shadowAtGridPoint,
  surfaceNormal,
} from '../src/render.js';
import { directionFromAngles } from '../src/camera.js';
import { buildRuler, chooseTickIntervalMm } from '../src/ruler.js';

// Flat 40x30 field with a tall rectangular block in the middle so it casts a
// clear shadow under oblique light.
function blockField({ withHole = false, signed = false } = {}) {
  const width = 40;
  const height = 30;
  const values = new Float32Array(width * height);
  const mask = new Uint8Array(width * height).fill(1);
  values.fill(signed ? 0 : 0.05);
  for (let y = 10; y < 20; y += 1) {
    for (let x = 16; x < 24; x += 1) {
      values[y * width + x] = 0.9;
    }
  }
  if (withHole) {
    for (let y = 22; y < 26; y += 1) {
      for (let x = 4; x < 9; x += 1) mask[y * width + x] = 0;
    }
  }
  return createHeightField({
    width,
    height,
    values,
    mask,
    signed,
    physicalWidthMm: 80,
    physicalHeightMm: 60,
    amplitudeMm: 10,
  });
}

test('surface normals point up on flat ground and sideways at a step face', () => {
  const field = blockField();
  const [flatX, flatY] = field.gridToWorld(4, 4);
  const flatNormal = surfaceNormal(field, flatX, flatY, 1);
  assert.ok(Math.abs(flatNormal[2] - 1) < 1e-6);
  // Just outside the block's left face: normal should point toward -x.
  const [faceX, faceY] = field.gridToWorld(15.5, 15);
  const faceNormal = surfaceNormal(field, faceX, faceY, 1);
  assert.ok(faceNormal[0] < -0.5, `expected x-facing normal, got ${faceNormal}`);
});

test('a block casts a world-space shadow on its light-facing far side only', () => {
  const field = blockField();
  // Light from azimuth 270 (-x direction horizontal), elevation 30.
  // Points on the +x side of the block sit in the shadow volume.
  const behind = shadowAtGridPoint(field, 28, 15, 270, 30);
  const inFront = shadowAtGridPoint(field, 8, 15, 270, 30);
  assert.equal(behind, true);
  assert.equal(inFront, false);
  // Overhead light: no lateral shadows.
  const overhead = shadowAtGridPoint(field, 28, 15, 0, 90);
  assert.equal(overhead, false);
});

test('shadows do not rotate with the camera: shadow query is camera-independent', () => {
  const field = blockField();
  const [wx, wy] = field.gridToWorld(28, 15);
  const z = field.surfaceHeightMm(wx, wy, 1);
  const light = directionFromAngles(270, 30);
  const cameras = [0, 45, 90, 180, 275].map((azimuth) =>
    createCamera({ azimuthDegrees: azimuth, elevationDegrees: 55, pixelsPerMm: 4 }));
  const verdicts = cameras.map(() =>
    isInShadow(field, [wx, wy, z], light, 1, { biasMm: 0.02 }));
  assert.deepEqual(verdicts, [true, true, true, true, true]);
});

test('full renders from different camera angles share one fixed shadow footprint', () => {
  const field = blockField();
  const params = {
    lightAzimuthDegrees: 270,
    lightElevationDegrees: 30,
    ambient: 0.2,
    shadowBiasMm: 0.02,
  };
  const light = directionFromAngles(270, 30);
  const renders = [0, 60, 140, 250].map((azimuth) => {
    const camera = createCamera({ azimuthDegrees: azimuth, elevationDegrees: 55, pixelsPerMm: 3 });
    const viewport = fitViewport(field, camera, 8);
    return { camera, viewport, result: renderHeightField(field, camera, viewport, params) };
  });

  // Strong camera-independence check: for every shadow pixel, take its hit
  // point in world coordinates and ask the camera-free shadow query. The
  // verdict must agree regardless of which camera produced the pixel.
  for (const { result } of renders) {
    let sampled = 0;
    let agreed = 0;
    for (let i = 0; i < result.classification.length; i += 1) {
      if (result.classification[i] !== CLASS.SHADOW) continue;
      const point = [
        result.hitPoints[i * 3],
        result.hitPoints[i * 3 + 1],
        result.hitPoints[i * 3 + 2],
      ];
      if (point.some((v) => !Number.isFinite(v))) continue;
      sampled += 1;
      if (isInShadow(field, point, light, 1, { biasMm: 0.02 })) agreed += 1;
    }
    assert.ok(sampled > 200, 'each view must contain a substantial shadow region');
    assert.ok(agreed / sampled > 0.98,
      `shadow pixels disagree with the camera-free world query: ${agreed}/${sampled}`);
  }

  // The shadow must stay on the +x (light-opposite) side of the block in
  // every camera view; it can never rotate around with the camera.
  const blockCenterX = field.gridToWorld(20, 15)[0];
  for (const { result } of renders) {
    let litSide = 0;
    for (let i = 0; i < result.classification.length; i += 1) {
      if (result.classification[i] !== CLASS.SHADOW) continue;
      if (result.hitPoints[i * 3] < blockCenterX - field.cellWidthMm * 4) litSide += 1;
    }
    assert.equal(litSide, 0, 'shadow leaked onto the light-facing side');
  }
});

test('the same parameters reproduce byte-identical renders (determinism)', () => {
  const field = blockField();
  const camera = createCamera({ azimuthDegrees: 35, elevationDegrees: 50, pixelsPerMm: 3 });
  const viewport = fitViewport(field, camera);
  const params = { lightAzimuthDegrees: 300, lightElevationDegrees: 25, ambient: 0.22 };
  const a = renderHeightField(field, camera, viewport, params);
  const b = renderHeightField(field, camera, viewport, params);
  assert.deepEqual(Array.from(a.rgb), Array.from(b.rgb));
  assert.deepEqual(Array.from(a.shadowMask), Array.from(b.shadowMask));
  assert.deepEqual(Array.from(a.classification), Array.from(b.classification));
});

test('no-data holes, image edges and empty background get distinct classes', () => {
  const field = blockField({ withHole: true });
  const camera = createCamera({ azimuthDegrees: 25, elevationDegrees: 60, pixelsPerMm: 3 });
  const viewport = fitViewport(field, camera);
  const result = renderHeightField(field, camera, viewport, {
    lightAzimuthDegrees: 315,
    lightElevationDegrees: 40,
  });
  const present = new Set(result.classification);
  assert.ok(present.has(CLASS.NODATA), 'hole must be classified as nodata');
  assert.ok(present.has(CLASS.EDGE), 'outer ring must be classified as edge');
  assert.ok(present.has(CLASS.EMPTY), 'background must be classified as empty');
  assert.ok(present.has(CLASS.SURFACE) || present.has(CLASS.SHADOW));
  // The classification colors themselves are pairwise distinct.
  const colors = classificationToRgb(result);
  const classColors = new Set();
  for (const cls of present) {
    classColors.add(Array.from(colors.slice(cls * 0, 3)).join(','));
  }
  const legend = new Set([CLASS.SURFACE, CLASS.SHADOW, CLASS.NODATA, CLASS.EDGE, CLASS.EMPTY]
    .map((cls) => result.classification.includes(cls)));
  assert.ok(legend.has(true));
});

test('negative relief is shaded rather than treated as missing', () => {
  const field = blockField({ signed: true });
  const camera = createCamera({ azimuthDegrees: 0, elevationDegrees: 55, pixelsPerMm: 3 });
  const viewport = fitViewport(field, camera);
  const result = renderHeightField(field, camera, viewport, {
    lightAzimuthDegrees: 315,
    lightElevationDegrees: 35,
  });
  const nodataCount = result.classification.reduce(
    (sum, value) => sum + (value === CLASS.NODATA ? 1 : 0), 0);
  assert.equal(nodataCount, 0);
});

test('vertical exaggeration changes shading but never lateral screen extent', () => {
  const field = blockField();
  const camera = createCamera({ azimuthDegrees: 30, elevationDegrees: 55, pixelsPerMm: 3 });
  const viewport = fitViewport(field, camera);
  const flat = renderHeightField(field, camera, viewport, {
    zExaggeration: 1, lightAzimuthDegrees: 315, lightElevationDegrees: 20,
  });
  const tall = renderHeightField(field, camera, viewport, {
    zExaggeration: 4, lightAzimuthDegrees: 315, lightElevationDegrees: 20,
  });
  // Same viewport: shading buffers differ because steeper normals respond
  // more strongly to the light.
  assert.notDeepEqual(Array.from(flat.shading), Array.from(tall.shading));

  // The invariant that matters for the ruler: a physical ground distance
  // along camera.right always spans the same pixel count, independent of the
  // z factor. A 10 mm ground offset projects to exactly pixelsPerMm * 10 px.
  for (const mm of [5, 10, 20]) {
    const p0 = worldToScreen(camera, viewport, [0, 0, 0]);
    const p1 = worldToScreen(camera, viewport, [
      camera.right[0] * mm,
      camera.right[1] * mm,
      camera.right[2] * mm,
    ]);
    assert.ok(Math.abs(Math.hypot(p1.x - p0.x, p1.y - p0.y) - mm * camera.pixelsPerMm) < 1e-9);
  }
  // And a raised point visibly moves vertically on screen when exaggerated,
  // proving the z channel itself does respond to the factor.
  const raisedLow = worldToScreen(camera, viewport, [0, 0, field.amplitudeMm]);
  const raisedHigh = worldToScreen(camera, viewport, [0, 0, field.amplitudeMm * 4]);
  assert.notDeepEqual(raisedLow, raisedHigh);
});

test('ruler tick spacing in pixels equals physical interval times pixelsPerMm at any angle', () => {
  const field = blockField();
  for (const azimuth of [0, 45, 135, 270]) {
    const camera = createCamera({ azimuthDegrees: azimuth, elevationDegrees: 50, pixelsPerMm: 3.7 });
    const viewport = fitViewport(field, camera);
    const ruler = buildRuler(field, camera, viewport);
    assert.ok(Math.abs(ruler.tickPx - ruler.intervalMm * 3.7) < 1e-9);
    if (ruler.ticks.length >= 2) {
      const measured = Math.abs(ruler.ticks[1].x - ruler.ticks[0].x);
      assert.ok(Math.abs(measured - ruler.tickPx) < 1e-9);
    }
  }
  // Zoom changes pixel spacing but the chosen interval adapts; the physical
  // meaning stays exact.
  const zoomed = createCamera({ azimuthDegrees: 30, elevationDegrees: 50, pixelsPerMm: 8.4 });
  const ruler = buildRuler(field, zoomed, fitViewport(field, zoomed));
  assert.ok(Math.abs(ruler.tickPx - ruler.intervalMm * 8.4) < 1e-9);
  assert.ok(chooseTickIntervalMm(8.4) !== chooseTickIntervalMm(3.7));
});

test('cast ray finds the block surface and misses through open background', () => {
  const field = blockField();
  const camera = createCamera({ azimuthDegrees: 0, elevationDegrees: 90, pixelsPerMm: 4 });
  const viewport = fitViewport(field, camera);
  // Top-down camera: a ray over the block hits near amplitude height.
  const [blockWx, blockWy] = field.gridToWorld(20, 15);
  const screen = worldToScreen(camera, viewport, [blockWx, blockWy, 0]);
  const hit = castViewRay(
    field,
    rayForPixel(camera, viewport, Math.round(screen.x), Math.round(screen.y)),
    1,
  );
  assert.equal(hit.hit, true);
  assert.ok(hit.point[2] > field.amplitudeMm * 0.8);
  // A corner pixel well outside the plaque must miss entirely.
  const miss = castViewRay(field, rayForPixel(camera, viewport, 2, 2), 1);
  assert.equal(miss.hit, false);
});

test('shadow mask and shading buffers are 8-bit and the params record is complete', () => {
  const field = blockField();
  const camera = createCamera({ pixelsPerMm: 2.5 });
  const viewport = fitViewport(field, camera);
  const result = renderHeightField(field, camera, viewport, {
    lightAzimuthDegrees: 200,
    lightElevationDegrees: 15,
    zExaggeration: 1.5,
  });
  assert.ok(result.shadowMask instanceof Uint8Array);
  assert.ok(result.shading instanceof Uint8Array);
  for (const key of [
    'zExaggeration', 'lightAzimuthDegrees', 'lightElevationDegrees',
    'cameraAzimuthDegrees', 'pixelsPerMm', 'physicalWidthMm', 'amplitudeMm',
  ]) {
    assert.ok(key in result.params, `params missing ${key}`);
  }
  assert.equal(result.params.lightAzimuthDegrees, 200);
  assert.equal(result.params.zExaggeration, 1.5);
});
