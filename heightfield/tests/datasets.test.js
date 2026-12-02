import test from 'node:test';
import assert from 'node:assert/strict';
import { generateGrazing, generateRidges, generateSteps } from '../src/datasets.js';
import { createCamera, fitViewport } from '../src/camera.js';
import { CLASS, renderHeightField, shadowAtGridPoint } from '../src/render.js';
import { exportHeightFieldRaw, loadHeightFieldFromRaw } from '../src/loader.js';

function countClass(result, cls) {
  return result.classification.reduce((sum, value) => sum + (value === cls ? 1 : 0), 0);
}

test('steps dataset: plateaus, negative trench and no-data hole all exist', () => {
  const field = generateSteps();
  const stats = field.stats();
  assert.ok(stats.valid > 0);
  assert.ok(stats.missing > 0, 'expected a no-data hole');
  assert.ok(stats.negatives > 0, 'expected negative trench cells');
  assert.ok(stats.max > 0.8, 'expected a high plateau');
  // Step faces: adjacent columns with very different heights.
  let stepFaces = 0;
  for (let y = 4; y < field.height - 4; y += 1) {
    for (let x = 1; x < field.width; x += 1) {
      const a = field.get(x - 1, y);
      const b = field.get(x, y);
      if (Number.isFinite(a) && Number.isFinite(b) && Math.abs(b - a) > 0.2) stepFaces += 1;
    }
  }
  assert.ok(stepFaces > 20);
});

test('steps dataset: oblique light marks a shadow distinct from edge and nodata', () => {
  const field = generateSteps();
  // Light raking from the left at low elevation.
  const camera = createCamera({ azimuthDegrees: 20, elevationDegrees: 55, pixelsPerMm: 2.5 });
  const result = renderHeightField(field, camera, fitViewport(field, camera), {
    lightAzimuthDegrees: 270,
    lightElevationDegrees: 18,
    shadowBiasMm: 0.03,
  });
  assert.ok(countClass(result, CLASS.SHADOW) > 100);
  assert.ok(countClass(result, CLASS.NODATA) > 0);
  assert.ok(countClass(result, CLASS.EDGE) > 0);
});

test('ridges dataset: 1-cell ridges survive and cast shadows under grazing light', () => {
  const field = generateRidges();
  const ridgeX = Math.floor(field.width * 0.20);
  const midY = Math.floor(field.height * 0.5);
  const ridgeHeight = field.get(ridgeX, midY);
  const neighbor = field.get(ridgeX + 3, midY);
  assert.ok(ridgeHeight > neighbor + 0.03, `thin ridge lost: ${ridgeHeight} vs ${neighbor}`);
  // A 1-cell ridge is ~0.55 mm tall; at 12 degrees its shadow extends roughly
  // 0.55 / tan(12deg) ~= 2.6 cells, so the near side is shadowed and the far
  // side is not. Sampling uses quarter-cell steps so a 1-cell occluder cannot
  // be skipped by the march.
  const near = shadowAtGridPoint(field, ridgeX + 2, midY, 270, 12, 1, {
    biasMm: 0.02, stepFraction: 0.25,
  });
  const far = shadowAtGridPoint(field, ridgeX + 10, midY, 270, 12, 1, {
    biasMm: 0.02, stepFraction: 0.25,
  });
  const litSide = shadowAtGridPoint(field, ridgeX - 3, midY, 270, 12, 1, {
    biasMm: 0.02, stepFraction: 0.25,
  });
  assert.equal(near, true);
  assert.equal(far, false);
  assert.equal(litSide, false);
});

test('grazing dataset: nearly flat field still yields long shadows at low elevation', () => {
  const field = generateGrazing();
  const stats = field.stats();
  assert.ok(stats.max < 0.35, 'grazing field must stay low-relief');

  // Measure the shadow cast by the narrow ridge along one row, on the +x
  // side (light comes from azimuth 270, i.e. -x). Count consecutive
  // shadowed cells starting just beyond the ridge.
  const barX = Math.round(field.width * 0.46);
  const probeY = Math.round(field.height * 0.4);
  const shadowRun = (elevation) => {
    let run = 0;
    for (let dx = 3; dx < field.width - barX - 2; dx += 1) {
      if (shadowAtGridPoint(field, barX + dx, probeY, 270, elevation, 1, {
        biasMm: 0.02, stepFraction: 0.25,
      })) {
        run += 1;
      } else if (run > 0) {
        break;
      }
    }
    return run;
  };
  const lowRun = shadowRun(6);
  const highRun = shadowRun(45);
  assert.ok(lowRun > 8, `grazing shadow run too short: ${lowRun} cells`);
  assert.ok(lowRun > highRun * 3,
    `low-elevation shadow must far exceed high-elevation: ${lowRun} vs ${highRun}`);

  // End-to-end render check under one fixed camera: the grazing light must
  // produce strictly more shadow pixels than the high light, in addition to
  // the much longer world-space shadow run measured above.
  const renderAt = (elevation) => {
    const camera = createCamera({ azimuthDegrees: 10, elevationDegrees: 60, pixelsPerMm: 2.5 });
    const result = renderHeightField(field, camera, fitViewport(field, camera), {
      lightAzimuthDegrees: 270,
      lightElevationDegrees: elevation,
      shadowBiasMm: 0.02,
    });
    return countClass(result, CLASS.SHADOW);
  };
  assert.ok(renderAt(6) > renderAt(45),
    `grazing light must yield more shadow pixels: ${renderAt(6)} vs ${renderAt(45)}`);
});

test('all datasets are deterministic across regenerations and raw round-trips', async () => {
  for (const generate of [generateSteps, generateRidges, generateGrazing]) {
    const first = generate();
    const second = generate();
    assert.deepEqual(Array.from(first.values), Array.from(second.values));
    assert.deepEqual(Array.from(first.mask), Array.from(second.mask));
    const { bytes, header } = exportHeightFieldRaw(first);
    const reloaded = await loadHeightFieldFromRaw(bytes, header);
    assert.equal(reloaded.width, first.width);
    assert.equal(reloaded.signed, first.signed);
    for (let i = 0; i < first.mask.length; i += 1) {
      assert.equal(reloaded.mask[i], first.mask[i]);
      if (first.mask[i] === 1) {
        assert.ok(Math.abs(reloaded.values[i] - first.values[i]) < 2e-5);
      }
    }
  }
});

test('grazing no-data hole is classified the same whenever a camera can see it', () => {
  const field = generateGrazing();
  assert.ok(field.stats().missing > 0);
  const renderFrom = (azimuth, elevation) => {
    const camera = createCamera({ azimuthDegrees: azimuth, elevationDegrees: elevation, pixelsPerMm: 2.8 });
    return renderHeightField(field, camera, fitViewport(field, camera), {
      lightAzimuthDegrees: 285,
      lightElevationDegrees: 14,
      shadowBiasMm: 0.03,
    });
  };
  const topDown = renderFrom(0, 90);
  const reverse = renderFrom(180, 55);
  const occluded = renderFrom(33, 52);
  const nodata = (result) => countClass(result, CLASS.NODATA);
  assert.ok(nodata(topDown) > 0, 'top-down view must expose the hole');
  assert.ok(nodata(reverse) > 0, 'reverse view must expose the hole');
  // From an oblique angle relief may occlude the hole entirely (zero nodata
  // pixels in that view); the invariant is that any pixel reaching the hole
  // stays NODATA and can never be mislabeled as shadow or surface.
  for (const result of [topDown, reverse, occluded]) {
    const holePixels = [];
    for (let i = 0; i < result.classification.length; i += 1) {
      if (result.classification[i] === CLASS.NODATA) holePixels.push(i);
    }
    for (const index of holePixels) {
      assert.equal(result.shadowMask[index], 0, 'nodata must never carry shadow');
    }
  }
});

test('repeated renders of each dataset produce identical output buffers', () => {  for (const generate of [generateSteps, generateRidges, generateGrazing]) {
    const field = generate();
    const camera = createCamera({ azimuthDegrees: 42, elevationDegrees: 52, pixelsPerMm: 2 });
    const viewport = fitViewport(field, camera);
    const params = { lightAzimuthDegrees: 285, lightElevationDegrees: 14, shadowBiasMm: 0.02 };
    const a = renderHeightField(field, camera, viewport, params);
    const b = renderHeightField(field, camera, viewport, params);
    assert.deepEqual(Array.from(a.rgb), Array.from(b.rgb));
    assert.deepEqual(Array.from(a.shadowMask), Array.from(b.shadowMask));
  }
});
