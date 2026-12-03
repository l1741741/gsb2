import test from 'node:test';
import assert from 'node:assert/strict';
import { quadrilateral } from './helpers.js';
import { createPreviewEngine } from '../src/edgeblend/preview.js';
import { buildOutputs, composeWallPoint, mappingsFor } from '../src/edgeblend/outputs.js';

// A 1 px wide dark line at 30% height in the artwork; a second at 70%.
function linedSource(width, height) {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const i = (y * width + x) * 4;
      const onLine = Math.abs(y - Math.round(height * 0.3)) < 1 || Math.abs(y - Math.round(height * 0.7)) < 1;
      data[i] = onLine ? 10 : 240;
      data[i + 1] = onLine ? 10 : 240;
      data[i + 2] = onLine ? 10 : 240;
      data[i + 3] = 255;
    }
  }
  return { width, height, data };
}

const artwork = { x: 0, y: 0, width: 2000, height: 1000 };
const quadA = quadrilateral(0, 0, 1300, 1000);
const quadB = [
  { x: 650, y: 120 },
  { x: 2000, y: 40 },
  { x: 2000, y: 960 },
  { x: 620, y: 880 },
];

test('different projector resolutions do not break a line across the overlap', () => {
  const source = linedSource(2000, 1000);
  const rig = {
    wall: { units: 'mm' },
    projectors: [
      { name: 'A', resolution: { width: 1920, height: 1080 }, quad: quadA },
      { name: 'B', resolution: { width: 1024, height: 768 }, quad: quadB },
    ],
  };
  const engine = createPreviewEngine({ rig, artwork, source, bounds: artwork });
  const preview = engine.render(1000, 500);

  // Walk the overlap band and track the top line's row on the wall. A break
  // caused by mismatched pixel grids would make it vanish or jump.
  const rows = [];
  for (let wx = 670; wx <= 1280; wx += 5) {
    let bestRow = -1;
    let bestValue = 255;
    for (let wy = 0; wy < 1000; wy += 1) {
      const p = preview.wallToPixel(wx, wy);
      const idx = (Math.floor(p.y) * preview.width + Math.floor(p.x)) * 4;
      if (preview.pixels[idx] < bestValue) {
        bestValue = preview.pixels[idx];
        bestRow = wy;
      }
    }
    rows.push(bestRow);
  }
  assert.ok(rows.every((row) => row >= 0), 'line must be present in every column of the overlap');
  // The line is drawn on a flat wall, so its wall row must be nearly constant
  // (B is tilted by 120 mm over 1350 mm, i.e. < 0.1 slope; allow 8 mm jitter).
  const spread = Math.max(...rows) - Math.min(...rows);
  assert.ok(spread <= 12, `line row must stay within 12 mm across the overlap, got ${spread}`);
});

test('exported outputs at asymmetric resolutions still sum to the wallpaper', () => {
  const source = {
    width: 512,
    height: 512,
    data: (() => {
      const data = new Uint8ClampedArray(512 * 512 * 4);
      for (let i = 0; i < data.length; i += 4) {
        data[i] = 90;
        data[i + 1] = 120;
        data[i + 2] = 60;
        data[i + 3] = 255;
      }
      return data;
    })(),
  };
  const rig = {
    wall: { units: 'mm' },
    projectors: [
      { name: 'A', resolution: { width: 1920, height: 1080 }, quad: quadA },
      { name: 'B', resolution: { width: 1024, height: 768 }, quad: quadB },
    ],
  };
  const outputs = buildOutputs({ rig, artwork, source, scale: 0.5 });
  const mappings = mappingsFor(rig);
  for (const [x, y] of [[300, 500], [700, 500], [1400, 500]]) {
    const result = composeWallPoint({ point: { x, y }, mappings, outputs });
    assert.ok(result, `${x},${y} should be covered`);
    const expected = [90, 120, 60];
    for (let c = 0; c < 3; c += 1) {
      assert.ok(Math.abs(result.rgb[c] - expected[c]) <= 3, `${x},${y} channel ${c}: ${result.rgb[c]}`);
    }
  }
});

test('preview in a-only mode shows the A coverage region only', () => {
  const source = linedSource(2000, 1000);
  const rig = {
    wall: { units: 'mm' },
    projectors: [
      { name: 'A', resolution: { width: 1920, height: 1080 }, quad: quadA },
      { name: 'B', resolution: { width: 1024, height: 768 }, quad: quadB },
    ],
  };
  const preview = createPreviewEngine({ rig, artwork, source, bounds: artwork }).render(400, 200, 'a-only');
  // Point only B covers: 1800 mm.
  const p = preview.wallToPixel(1800, 500);
  const idx = (Math.floor(p.y) * preview.width + Math.floor(p.x)) * 4;
  assert.ok(preview.pixels[idx] < 40, 'A-only preview must not paint B-only wall');
  const q = preview.wallToPixel(300, 500);
  const jdx = (Math.floor(q.y) * preview.width + Math.floor(q.x)) * 4;
  assert.ok(preview.pixels[jdx] > 150, 'A-only preview paints the A region');
});
