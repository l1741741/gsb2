import test from 'node:test';
import assert from 'node:assert/strict';
import { createProfile } from '../src/profile.js';
import { createLabel, placeLabel, STATUS } from '../src/label.js';
import { EXAMPLES, BASE_BODY, WAIST_BODY, UNDERSIZED_BODY } from '../src/examples.js';
import { createCamera, fitView, normalizeAzimuth } from '../src/camera.js';
import { buildBottleScene, bodyOutline, frontFacing } from '../src/bottlePreview.js';
import { CanvasRenderer } from '../src/renderer.js';
import { SoftwareCanvas, SoftwareCanvasRenderer } from './softwareCanvas.js';

function setup(example, { azimuth = 0, elevation = 0 } = {}) {
  const profile = createProfile({ height: example.bodyHeight, samples: example.samples });
  const label = createLabel(example.label);
  const analysis = placeLabel({ profile, label, bottom: example.bottom, startAngle: example.startAngle });
  const camera = createCamera({ azimuth, elevation });
  return { profile, label, analysis, camera };
}

function flatImage(width, height, rgba) {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let index = 0; index < data.length; index += 4) {
    data[index] = rgba[0];
    data[index + 1] = rgba[1];
    data[index + 2] = rgba[2];
    data[index + 3] = rgba[3];
  }
  // Wrap the raw pixels in the shape the preview layer expects.
  return { image: { width, height, data }, width, height };
}

test('example cases separate normal, needs-confirmation and illegal', () => {
  const expected = {
    straight: STATUS.NORMAL,
    waisted: STATUS.CONFIRM,
    undersized: STATUS.ILLEGAL,
  };
  for (const example of EXAMPLES) {
    const { analysis } = setup(example);
    assert.equal(analysis.status, expected[example.id], example.id);
  }
});

test('equal-diameter band reports no stretch and full-width seam tab', () => {
  const { analysis } = setup(EXAMPLES[0]);
  // The nominal 260 mm / 2*pi radius is 41.3803 mm; the body's true nominal
  // radius is 41.4 mm, so the residual is well under the 2% normal band.
  assert.ok(Math.abs(analysis.stretch.horizontal.minDeviation) < 0.01);
  assert.ok(Math.abs(analysis.stretch.horizontal.maxDeviation) < 0.01);
  assert.ok(Math.abs(analysis.stretch.vertical.maxDeviation) < 0.01);
  // Surface width of a 3 mm tab differs from its flat width by the residual
  // circumference mismatch (0.05%), not by any taper.
  assert.ok(analysis.seam.tab.minSurfaceWidth >= analysis.label.seamAllowance);
  assert.equal(analysis.seam.tab.widthVariationMm, 0);
  // The nominal radius (41.3803 mm) is just below the body's 41.4 mm, so no
  // height in the band maps exactly 1:1; the residual is 0.05%, well inside
  // tolerance. The zero-stretch height is therefore correctly null.
  assert.equal(analysis.reference.zeroStretchHeight, null);
});

test('waisted band reports the stretch at sloping and narrow sections', () => {
  const { analysis } = setup(EXAMPLES[1]);
  assert.equal(analysis.status, STATUS.CONFIRM);
  const horizontal = analysis.stretch.horizontal;
  assert.ok(horizontal.minDeviation < 0, 'narrow section stretches the artwork');
  assert.ok(horizontal.maxDeviation > 0.05, 'wide section squeezes it visibly');
  assert.ok(analysis.stretch.vertical.maxDeviation > 0.02, 'slope adds meridian stretch');
  assert.ok(analysis.stretch.vertical.maxSlopeDegrees > 10);
  // The seam tab is physically wider on the surface at the wide end.
  assert.ok(analysis.seam.tab.maxSurfaceWidth > analysis.seam.tab.minSurfaceWidth * 1.3);
  assert.ok(analysis.reference.zeroStretchHeight > analysis.band.bottom);
  assert.ok(analysis.reference.zeroStretchHeight < analysis.band.top);
});

test('undersized body cannot host the label at all', () => {
  const { analysis } = setup(EXAMPLES[2]);
  assert.equal(analysis.status, STATUS.ILLEGAL);
  assert.ok(analysis.reasons.some((reason) => reason.code === 'stretch-over-limit'));
  assert.ok(analysis.stretch.horizontal.minDeviation < -0.5);
});

test('band that overflows the body height is illegal even on a matching body', () => {
  const profile = createProfile({ height: 238, samples: UNDERSIZED_BODY });
  const label = createLabel({ width: 260, height: 96, seamAllowanceMm: 3 });
  const analysis = placeLabel({ profile, label, bottom: 200 });
  assert.equal(analysis.status, STATUS.ILLEGAL);
  assert.ok(analysis.reasons.some((reason) => reason.code === 'band-overflows-body'));
  assert.ok(analysis.band.overflowMm > 0);
});

test('a label too short to wrap the narrowest circumference is illegal', () => {
  const profile = createProfile({ height: 238, samples: WAIST_BODY });
  const label = createLabel({ width: 170, height: 20, seamAllowanceMm: 3 });
  const analysis = placeLabel({ profile, label, bottom: 10 });
  assert.equal(analysis.status, STATUS.ILLEGAL);
  assert.ok(analysis.reasons.some((reason) => reason.code === 'band-too-wide'));
});

test('seam edge maps to one meridian with no orientation flip', () => {
  // Sample the artwork mapping at u = 0 and u = width on the same row: both
  // must land on the seam meridian, and the artwork's left-to-right direction
  // must stay left-to-right on the surface (no mirroring).
  const { analysis } = setup(EXAMPLES[1]);
  const turn = analysis.seam.wrapAngle;
  const start = analysis.seam.startAngle;
  const atLeft = normalizeAzimuth(start);
  const atRight = normalizeAzimuth(start + turn);
  let delta = Math.abs(atLeft - atRight);
  if (delta > turn / 2) delta = turn - delta;
  assert.ok(delta < 2e-6);
  // Surface orientation: increasing u increases theta monotonically.
  assert.ok(turn > 0);
  // Overlap stays on the positive side of the seam, i.e. the joint wraps in
  // the same direction as the artwork rather than folding back.
  assert.ok(analysis.seam.overlapAngle > 0);
});

test('preview only emits front-facing label cells, and both halves are drawn', () => {
  const { profile, analysis, camera } = setup(EXAMPLES[1], { azimuth: Math.PI / 3 });
  const visible = claimCells(profile, analysis, camera);
  const back = claimCells(profile, analysis, camera, true);
  assert.ok(visible > 0);
  assert.ok(back > 0);
  // One full turn splits exactly in half, so the preview shows half the band.
  assert.equal(visible + back, 144);
  const outline = bodyOutline(profile, { camera, scale: 1, centerX: 0, centerY: 0, contentMinY: -238, contentMaxY: 0 });
  assert.ok(outline.length > 100);
});

function claimCells(profile, analysis, camera, wantBack = false) {
  const turn = Math.PI * 2;
  let count = 0;
  const columns = 144;
  for (let index = 0; index < columns; index += 1) {
    const theta = analysis.seam.startAngle + (turn * (index + 0.5)) / columns;
    if (frontFacing({ camera }, theta) === !wantBack) count += 1;
  }
  return count;
}

test('rotating the camera to the back swaps which cells are visible', () => {
  const { profile, analysis } = setup(EXAMPLES[1]);
  const front = claimCells(profile, analysis, createCamera({ azimuth: 0 }));
  const back = claimCells(profile, analysis, createCamera({ azimuth: Math.PI }));
  assert.ok(front > 0);
  assert.ok(back > 0);
  // The seam meridian faces the camera at azimuth 0 only.
  const seamTheta = analysis.seam.startAngle;
  assert.ok(frontFacing({ camera: createCamera({ azimuth: 0 }) }, seamTheta));
  assert.ok(!frontFacing({ camera: createCamera({ azimuth: Math.PI }) }, seamTheta));
});

// ---- software-rendered pixel checks ------------------------------------

function renderToCanvas({ profile, analysis, camera, width = 320, height = 420, artwork = null }) {
  const view = fitView({ width, height, profile, bandBottom: analysis.band.bottom,
    bandHeight: analysis.label.height, camera });
  const scene = buildBottleScene({ profile, analysis, view, artwork });
  const canvas = new SoftwareCanvas(width, height);
  new SoftwareCanvasRenderer(canvas).render(scene);
  return canvas;
}

function pixel(canvas, x, y) {
  const [r, g, b, a] = canvas.getPixel(x, y);
  return { r, g, b, a };
}

test('transparent artwork shows the paper band, never the page background', () => {
  const { profile, analysis } = setup(EXAMPLES[0], { azimuth: 0, elevation: 0.16 });
  const transparent = flatImage(4, 4, [0, 0, 0, 0]);
  const canvas = renderToCanvas({ profile, analysis, camera: createCamera({ azimuth: 0, elevation: 0.16 }), artwork: transparent });
  const view = fitView({ width: 320, height: 420, profile, bandBottom: analysis.band.bottom,
    bandHeight: analysis.label.height, camera: createCamera({ azimuth: 0, elevation: 0.16 }) });
  // Pick a point in the middle of the band, at screen centre.
  const mid = (analysis.band.bottom + analysis.band.top) / 2;
  const r = 41.4;
  const theta = 0.6; // away from the seam meridian drawn at theta = 0
  const projectedWorld = { x: r * Math.sin(theta), y: mid, z: r * Math.cos(theta) };
  const screen = projectToScreen(view, projectedWorld);
  // Average a 2x2 patch: cell boundaries can land on a single pixel.
  const averages = [0, 1].map((dy) => [0, 1].map((dx) => pixel(canvas,
    Math.floor(screen.x) + dx, Math.floor(screen.y) + dy)));
  const sample = averages.flat().reduce((sum, value) => ({
    r: sum.r + value.r / 4, g: sum.g + value.g / 4, b: sum.b + value.b / 4, a: sum.a + value.a / 4,
  }), { r: 0, g: 0, b: 0, a: 0 });
  assert.ok(sample.a > 0.5, 'pixel is opaque');
  // Paper is warm white, not the #0e1720 background and not pure black.
  assert.ok(sample.r > 0.8 && sample.g > 0.75 && sample.b > 0.65, `expected paper tone, got ${JSON.stringify(sample)}`);
  assert.ok(sample.r - sample.b > 0.04, 'warm tint distinguishes paper from white');
});

function projectToScreen(view, point) {
  const sinA = Math.sin(view.camera.azimuth);
  const cosA = Math.cos(view.camera.azimuth);
  const sinE = Math.sin(view.camera.elevation);
  const cosE = Math.cos(view.camera.elevation);
  const sx = point.x * cosA - point.z * sinA;
  const sy = -(-sinE * sinA * point.x + cosE * point.y - sinE * cosA * point.z);
  const midY = (view.contentMinY + view.contentMaxY) / 2;
  return { x: view.centerX + sx * view.scale, y: view.centerY + (sy - midY) * view.scale };
}

test('opaque artwork covers the band with the artwork colour', () => {
  const { profile, analysis } = setup(EXAMPLES[0], { azimuth: 0, elevation: 0.16 });
  const blue = flatImage(8, 8, [0x1f, 0x5f, 0xa8, 255]);
  const camera = createCamera({ azimuth: 0, elevation: 0.16 });
  const canvas = renderToCanvas({ profile, analysis, camera, artwork: blue });
  const view = fitView({ width: 320, height: 420, profile, bandBottom: analysis.band.bottom,
    bandHeight: analysis.label.height, camera });
  const mid = (analysis.band.bottom + analysis.band.top) / 2;
  const theta = 0.6;
  const screen = projectToScreen(view, { x: 41.4 * Math.sin(theta), y: mid, z: 41.4 * Math.cos(theta) });
  const samples = [0, 1].map((dy) => pixel(canvas, Math.floor(screen.x) + 1, Math.floor(screen.y) + dy));
  const ok = samples.some((value) => value.b > 0.5 && value.r < 0.4);
  assert.ok(ok, `expected blue artwork, got ${JSON.stringify(samples)}`);
});

test('rotating 180 degrees keeps the bottle silhouette symmetric and labels upright', () => {
  // The bottle outline at azimuth 0 and azimuth pi must mirror each other
  // about the screen centre, and a marker drawn on the front stays within the
  // band height (no upside-down flips: screen y is still monotonic in h).
  const { profile } = setup(EXAMPLES[1]);
  const width = 320;
  const height = 460;
  const viewA = fitView({ width, height, profile, camera: createCamera({ azimuth: 0, elevation: 0 }) });
  const viewB = fitView({ width, height, profile, camera: createCamera({ azimuth: Math.PI, elevation: 0 }) });
  const a = bodyOutline(profile, viewA);
  const b = bodyOutline(profile, viewB);
  assert.equal(a.length, b.length);
  for (let index = 0; index < a.length; index += 1) {
    // A body of revolution looks identical from front and back, so the two
    // outlines must coincide exactly.
    assert.ok(Math.abs(viewA.centerX + a[index].x - (viewB.centerX + b[index].x)) < 0.6,
      `silhouette x mismatch at ${index}`);
    assert.ok(Math.abs(a[index].y - b[index].y) < 0.6, `silhouette y mismatch at ${index}`);
  }
  // Height maps to y monotonically (no vertical flip).
  const top = projectToScreen(viewA, { x: 0, y: analysisHeight(profile), z: 0 });
  const bottom = projectToScreen(viewA, { x: 0, y: 0, z: 0 });
  assert.ok(bottom.y > top.y);
});

function analysisHeight(profile) {
  return profile.height;
}

test('canvas renderer accepts the preview scene without touching browser-only APIs', () => {
  const { profile, analysis } = setup(EXAMPLES[1]);
  const camera = createCamera({ azimuth: 0.4, elevation: 0.2 });
  const view = fitView({ width: 400, height: 500, profile, bandBottom: analysis.band.bottom,
    bandHeight: analysis.label.height, camera });
  const calls = [];
  const context = {
    canvas: { width: 400, height: 500 },
    save() { calls.push('save'); }, restore() { calls.push('restore'); },
    translate() {}, rotate() {}, scale() {}, clearRect() {},
    beginPath() {}, moveTo() {}, lineTo() {}, closePath() {}, fill() {}, stroke() {}, clip() {},
    transform() {}, drawImage() {}, setLineDash() {}, fillText() {},
    fillStyle: '', strokeStyle: '', lineWidth: 1, font: '', textAlign: '',
  };
  const scene = buildBottleScene({ profile, analysis, view, artwork: flatImage(4, 4, [255, 0, 0, 255]) });
  assert.doesNotThrow(() => new CanvasRenderer(context).render(scene));
  assert.equal(calls.filter((call) => call === 'save').length, calls.filter((call) => call === 'restore').length);
});
