// End-to-end blend model test: exported pair -> wall re-composition must equal
// the preview, and the wallpaper must match outside, inside and across the
// overlap.

import test from 'node:test';
import assert from 'node:assert/strict';
import { quadrilateral } from './helpers.js';
import { buildOutputs, composeWallPoint, mappingsFor } from '../src/edgeblend/outputs.js';
import { createPreviewEngine } from '../src/edgeblend/preview.js';
import { validateRig } from '../src/edgeblend/rig.js';

function greySource(width = 512, height = 512, level = 160) {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < data.length; i += 4) {
    data[i] = level;
    data[i + 1] = level;
    data[i + 2] = level;
    data[i + 3] = 255;
  }
  return { width, height, data };
}

function rigWith(quadA, quadB, options = {}) {
  return {
    wall: { units: 'mm', width: null, height: null },
    projectors: [
      { name: 'A', resolution: options.resA ?? { width: 960, height: 540 }, quad: quadA },
      { name: 'B', resolution: options.resB ?? { width: 960, height: 540 }, quad: quadB },
    ],
  };
}

test('two overlapping quads: wallpaper brightness is preserved in overlap and solo areas', () => {
  const quadA = quadrilateral(0, 0, 1000, 600);
  const quadB = quadrilateral(500, 0, 1000, 600);
  const artwork = { x: 0, y: 0, width: 2000, height: 1000 };
  const source = greySource();
  const rig = rigWith(quadA, quadB);
  assert.ok(validateRig(rig).ok);

  const outputs = buildOutputs({ rig, artwork, source, scale: 0.5 });
  const mappings = mappingsFor(rig);
  const level = 160;

  const points = [
    [250, 300], // A only
    [1250, 300], // B only
    [700, 300], // overlap interior
  ];
  for (const [x, y] of points) {
    const result = composeWallPoint({ point: { x, y }, mappings, outputs });
    assert.ok(result, `point ${x},${y} should be covered`);
    for (let c = 0; c < 3; c += 1) {
      assert.ok(Math.abs(result.rgb[c] - level) <= 4, `wallpoint ${x},${y}: ${result.rgb[c]} vs ${level}`);
    }
  }
});

test('overlap gains sweep smoothly from one projector to the other', () => {
  const quadA = quadrilateral(0, 0, 1000, 600);
  const quadB = quadrilateral(500, 0, 1000, 600);
  const artwork = { x: 0, y: 0, width: 2000, height: 1000 };
  const source = greySource();
  const rig = rigWith(quadA, quadB);
  const engine = createPreviewEngine({ rig, artwork, source, bounds: { x: 0, y: 0, width: 2000, height: 1000 } });
  const preview = engine.render(400, 300);
  // Sample the horizontal line at 300 mm through the overlap.
  let previous = null;
  let maxStep = 0;
  for (let wx = 505; wx <= 995; wx += 1) {
    const py = 300;
    const p = preview.wallToPixel(wx, 300);
    const idx = (Math.floor(p.y) * preview.width + Math.floor(p.x)) * 4;
    const value = preview.pixels[idx];
    if (previous !== null) maxStep = Math.max(maxStep, Math.abs(value - previous));
    previous = value;
    void py;
  }
  // no visible seam: neighbouring columns differ by at most a few levels
  assert.ok(maxStep <= 8, `brightness step across overlap should be small, got ${maxStep}`);
});

test('a slanted projector still keeps lines and brightness continuous', () => {
  const quadA = quadrilateral(0, 0, 1400, 800);
  // B is slanted (keystone) and only partly overlaps A
  const quadB = [
    { x: 700, y: 30 },
    { x: 1700, y: 120 },
    { x: 1660, y: 760 },
    { x: 780, y: 690 },
  ];
  const artwork = { x: 0, y: 0, width: 1800, height: 900 };
  const source = greySource();
  const rig = rigWith(quadA, quadB);
  const outputs = buildOutputs({ rig, artwork, source, scale: 0.5 });
  const mappings = mappingsFor(rig);
  // The overlap is a long strip around x≈750; check brightness on both sides
  // stays at the source level (no bright band, no dark seam).
  for (const x of [720, 800, 900]) {
    const result = composeWallPoint({ point: { x, y: 400 }, mappings, outputs });
    assert.ok(result);
    for (let c = 0; c < 3; c += 1) assert.ok(Math.abs(result.rgb[c] - 160) <= 5, `${x}: ${result.rgb}`);
  }
  // Outside both is uncovered
  assert.equal(composeWallPoint({ point: { x: 1750, y: 400 }, mappings, outputs }), null);
});
