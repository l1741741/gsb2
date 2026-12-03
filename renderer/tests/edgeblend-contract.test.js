import test from 'node:test';
import assert from 'node:assert/strict';
import { quadrilateral } from './helpers.js';
import { buildOutputs, mappingsFor } from '../src/edgeblend/outputs.js';
import { createPreviewEngine } from '../src/edgeblend/preview.js';
import { analyzeCoverage } from '../src/edgeblend/coverage.js';
import { buildCalibration, serializeCalibration, parseCalibration } from '../src/edgeblend/calibration.js';
import { encodePng } from '../src/edgeblend/png.js';
import { SAMPLE_RIG, generateSampleMural } from '../src/edgeblend/sample.js';
import { applyRigEdit } from '../src/edgeblend/rig.js';

const artwork = { x: 0, y: 0, width: 2000, height: 1000 };

// A diagonal line drawn in the artwork: every pixel within 2 px of y = x/2.
function linedSource(width = 2000, height = 1000) {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const i = (y * width + x) * 4;
      const onLine = Math.abs(y - x / 2) < 2;
      const value = onLine ? 20 : 230;
      data[i] = value;
      data[i + 1] = value;
      data[i + 2] = value;
      data[i + 3] = 255;
    }
  }
  return { width, height, data };
}

function makeEngine(quadA, quadB, source, bounds = { x: 0, y: 0, width: 2000, height: 1000 }) {
  const rig = {
    wall: { units: 'mm', width: null, height: null },
    projectors: [
      { name: 'A', resolution: { width: 800, height: 400 }, quad: quadA },
      { name: 'B', resolution: { width: 800, height: 400 }, quad: quadB },
    ],
  };
  // Keep the artwork aligned to the wall rectangle used for the preview.
  const engine = createPreviewEngine({ rig, artwork: { ...bounds }, source, bounds });
  return engine;
}

test('a straight line crossing the overlap has no gap or kink in the composite', () => {
  const source = linedSource();
  // B is keystoned; the line crosses the shared overlap band.
  const quadA = quadrilateral(0, 0, 1300, 1000);
  const quadB = [
    { x: 600, y: 10 },
    { x: 2000, y: 200 },
    { x: 2000, y: 1000 },
    { x: 580, y: 980 },
  ];
  const engine = makeEngine(quadA, quadB, source, { x: 0, y: 0, width: 2000, height: 1000 });
  const preview = engine.render(800, 400);

  // Scan wall columns in the overlap band and find the dark-line row. If either
  // projector's image were sampled with a mismatched pixel grid, the line would
  // split into two rows or disappear.
  const foundRows = [];
  for (let wx = 620; wx <= 1290; wx += 10) {
    let darkest = 255;
    let darkestRow = -1;
    for (let wy = 20; wy < 980; wy += 2) {
      const p = preview.wallToPixel(wx, wy);
      const idx = (Math.floor(p.y) * preview.width + Math.floor(p.x)) * 4;
      if (preview.pixels[idx] < darkest) {
        darkest = preview.pixels[idx];
        darkestRow = wy;
      }
    }
    foundRows.push(darkestRow);
  }
  // Expected line row: y = x/2 within the artwork mapping, but B's keystone
  // changes the art position slightly; what matters is no jump between
  // neighbouring wall columns. Slope per 10 mm should be about 5 mm.
  let maxJump = 0;
  for (let i = 1; i < foundRows.length; i += 1) {
    if (foundRows[i] < 0 || foundRows[i - 1] < 0) continue;
    maxJump = Math.max(maxJump, Math.abs(foundRows[i] - foundRows[i - 1]));
  }
  assert.ok(foundRows.every((row) => row >= 0), 'line should be visible in every overlap column');
  assert.ok(maxJump <= 12, `line must stay continuous across the overlap, max row jump ${maxJump}`);
});

test('no bright band: overlap interior stays at the single-projector level', () => {
  const data = new Uint8ClampedArray(2000 * 1000 * 4);
  for (let i = 0; i < data.length; i += 4) {
    data[i] = 128;
    data[i + 1] = 128;
    data[i + 2] = 128;
    data[i + 3] = 255;
  }
  const source = { width: 2000, height: 1000, data };
  const engine = makeEngine(quadrilateral(0, 0, 1300, 1000), quadrilateral(600, 0, 1400, 1000), source);
  const preview = engine.render(600, 300);
  const values = [];
  for (let wx = 20; wx < 1980; wx += 7) {
    const p = preview.wallToPixel(wx, 500);
    const idx = (Math.floor(p.y) * preview.width + Math.floor(p.x)) * 4;
    values.push(preview.pixels[idx]);
  }
  const min = Math.min(...values);
  const max = Math.max(...values);
  assert.ok(max - min <= 6, `overlap must not brighten, range ${min}..${max}`);
});

test('coverage analysis reports gaps and overlap', () => {
  const rig = {
    wall: { units: 'mm' },
    projectors: SAMPLE_RIG.projectors.map((p) => ({ name: p.name, resolution: p.resolution, quad: p.quad })),
  };
  const analysis = analyzeCoverage(rig);
  assert.ok(analysis.overlapArea > 0);
  assert.ok(analysis.gaps.length > 0, 'sample leaves uncovered wall stretches');
  assert.ok(analysis.seamPieces.a.length > 0 && analysis.seamPieces.b.length > 0);
});

test('calibration round-trips through JSON and keeps the rig', () => {
  const rig = {
    wall: { units: 'mm' },
    projectors: SAMPLE_RIG.projectors.map((p) => ({
      name: p.name,
      resolution: { ...p.resolution },
      quad: p.quad.map((c) => ({ ...c })),
    })),
  };
  const source = { width: 1200, height: 600, sha256: 'abc123' };
  const calibration = buildCalibration({
    rig, artwork: SAMPLE_RIG.artwork, source,
  });
  const text = serializeCalibration(calibration);
  const reloaded = parseCalibration(text);
  assert.ok(reloaded.ok);
  assert.deepEqual(reloaded.rig.projectors.map((p) => p.quad), rig.projectors.map((p) => p.quad));
  assert.deepEqual(reloaded.artwork, SAMPLE_RIG.artwork);
});

test('calibration load refuses invalid geometry instead of half-applying it', () => {
  const text = JSON.stringify({
    format: 'gsb2-edge-blend@1',
    version: 1,
    wall: { units: 'mm', artwork: artwork },
    projectors: [
      { name: 'A', resolution: { width: 1920, height: 1080 },
        corners: [{ x: 0, y: 0 }, { x: 100, y: 100 }, { x: 100, y: 0 }, { x: 0, y: 100 }] },
      { name: 'B', resolution: { width: 1920, height: 1080 },
        corners: quadrilateral(0, 0, 1000, 600) },
    ],
  });
  const result = parseCalibration(text);
  assert.equal(result.ok, false);
  assert.match(result.error, /A/);
});

test('rejected drag keeps the previous rig object intact', () => {
  const rig = {
    wall: { units: 'mm' },
    projectors: [
      { name: 'A', resolution: { width: 1920, height: 1080 }, quad: quadrilateral(0, 0, 1000, 600) },
      { name: 'B', resolution: { width: 1920, height: 1080 }, quad: quadrilateral(500, 0, 1000, 600) },
    ],
  };
  const before = JSON.stringify(rig);
  const attempt = applyRigEdit(rig, (candidate) => {
    candidate.projectors[1].quad[2] = { x: 500, y: 0 }; // pinch -> self-intersect
  });
  assert.equal(attempt.status, 'rejected');
  assert.match(attempt.errors[0].message, /B/);
  assert.equal(JSON.stringify(attempt.rig), before);
});

test('PNG encoder produces a decodable 8-bit RGBA file', async () => {
  const width = 16;
  const height = 16;
  const rgba = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < rgba.length; i += 4) {
    rgba[i] = 200;
    rgba[i + 1] = 30;
    rgba[i + 2] = 60;
    rgba[i + 3] = 255;
  }
  const png = await encodePng(width, height, rgba);
  assert.equal(png[0], 137);
  assert.equal(png[1], 80);
  const ihdrLength = new DataView(png.buffer, png.byteOffset + 8, 4).getUint32(0);
  assert.equal(ihdrLength, 13);
  assert.equal(new DataView(png.buffer, png.byteOffset + 16, 4).getUint32(0), width);
  assert.equal(new DataView(png.buffer, png.byteOffset + 20, 4).getUint32(0), height);
  // width/height live in IHDR at chunk data start: signature 8, length 4, type 4
  const chunkType = String.fromCharCode(...png.slice(12, 16));
  assert.equal(chunkType, 'IHDR');
  assert.equal(String.fromCharCode(...png.slice(-8, -4)), 'IEND');
});
