import test from 'node:test';
import assert from 'node:assert/strict';
import {
  SAMPLES,
  createFlowGrid,
  encodeFlow,
  flowAt,
  generateBendSample,
  generateIslandSample,
  generatePondSample,
  maxSpeed,
  parseGridJson,
  sampleFlow,
  setFlowAt,
} from '../water/flowfield.js';
import { SimClock } from '../water/simclock.js';
import { generateTileableNoise } from '../water/noise.js';

test('bilinear flow sampling is continuous across cell boundaries', () => {
  const flow = createFlowGrid(6, 6);
  for (let row = 0; row < 6; row += 1) {
    for (let col = 0; col < 6; col += 1) {
      setFlowAt(flow, col, row, Math.sin(col * 1.7) * 2, Math.cos(row * 2.3) * 2);
    }
  }
  // Dense sweep across the whole grid: consecutive samples must stay close,
  // i.e. no whole-cell jump at integer cell boundaries.
  const steps = 400;
  let prev = sampleFlow(flow, 0, 0.5);
  let maxJump = 0;
  for (let i = 1; i <= steps; i += 1) {
    const cur = sampleFlow(flow, i / steps, 0.5);
    maxJump = Math.max(maxJump, Math.hypot(cur[0] - prev[0], cur[1] - prev[1]));
    prev = cur;
  }
  assert.ok(maxJump < 0.1, `max jump ${maxJump} should be small for fine steps`);
});

test('still pond has zero flow everywhere, so nothing translates', () => {
  const { flow, mask, depth } = generatePondSample();
  assert.equal(maxSpeed(flow), 0);
  for (const [u, v] of [[0.5, 0.5], [0.31, 0.77], [0.9, 0.1]]) {
    assert.deepEqual(sampleFlow(flow, u, v), [0, 0]);
  }
  // The pond has water and a depth gradient for the attenuation check.
  assert.ok(mask.data.some((m) => m === 1));
  assert.ok(Math.max(...depth.data) > 2);
});

test('bend sample has a recirculation zone opposing the main flow', () => {
  const { flow, mask } = generateBendSample();
  let downstream = 0;
  let reversed = 0;
  for (let row = 0; row < flow.height; row += 1) {
    for (let col = 0; col < flow.width; col += 1) {
      if (mask.data[row * flow.width + col] <= 0) continue;
      const [vx] = flowAt(flow, col, row);
      if (vx > 0.2) downstream += 1;
      if (vx < -0.05) reversed += 1;
    }
  }
  assert.ok(downstream > 100, 'main flow should dominate');
  assert.ok(reversed > 5, `expected recirculating cells, got ${reversed}`);
});

test('island sample: dry island interior, one-cell water edges, dry outer rim', () => {
  const { mask, flow, island, jetty, lake } = generateIslandSample();
  const at = (col, row) => mask.data[row * mask.width + col];
  // Island interior is dry.
  for (let row = island.y0; row <= island.y1; row += 1) {
    for (let col = island.x0; col <= island.x1; col += 1) {
      assert.equal(at(col, row), 0, `island cell (${col},${row}) must be dry`);
    }
  }
  // Exactly one water cell between the island top and the lake edge.
  const midX = Math.floor((island.x0 + island.x1) / 2);
  assert.equal(at(midX, island.y0 - 1), 1, 'cell above island is water');
  assert.equal(at(midX, island.y0 - 2), 0, 'two cells above island is dry land');
  assert.equal(island.y0 - 1, lake.y0);
  // One-cell-wide water channel between the jetty tip and the island.
  const midJettyY = Math.floor((jetty.y0 + jetty.y1) / 2);
  assert.equal(at(island.x0 - 1, midJettyY), 1, 'channel cell is water');
  assert.equal(at(island.x0 - 2, midJettyY), 0, 'jetty tip is dry');
  // Dry outer rim around the whole scene.
  for (let col = 0; col < mask.width; col += 1) {
    assert.equal(at(col, 0), 0);
    assert.equal(at(col, mask.height - 1), 0);
  }
  // Dry cells carry no flow: land can never advect texture.
  for (let i = 0; i < mask.data.length; i += 1) {
    if (mask.data[i] > 0) continue;
    assert.equal(flow.data[i * 2], 0);
    assert.equal(flow.data[i * 2 + 1], 0);
  }
});

test('sim clock: jump and sequential play agree exactly on phase', () => {
  const step = 1 / 60;
  const sequential = new SimClock({ step, period: 4 });
  for (let i = 0; i < 240; i += 1) sequential.advance();
  const jumper = new SimClock({ step, period: 4 });
  jumper.jumpTo(240 * step);
  assert.equal(sequential.phase(), jumper.phase());
  assert.equal(sequential.time, jumper.time);
});

test('sim clock: period change keeps the current phase and replays identically', () => {
  const step = 1 / 60;
  const a = new SimClock({ step, period: 4 });
  for (let i = 0; i < 90; i += 1) a.advance();
  const before = a.phase();
  a.setPeriod(1.5);
  assert.equal(a.phase(), before, 'period edit must not shift the current phase');
  for (let i = 0; i < 90; i += 1) a.advance();

  // Same timeline, reached by a jump instead of sequential play.
  const b = new SimClock({ step, period: 4 });
  b.jumpTo(90 * step);
  b.setPeriod(1.5);
  b.jumpTo(180 * step);
  assert.equal(a.phase(), b.phase());
});

test('sim clock: jumping back discards later period changes', () => {
  const clock = new SimClock({ step: 1 / 60, period: 4 });
  for (let i = 0; i < 60; i += 1) clock.advance();
  clock.setPeriod(2);
  for (let i = 0; i < 60; i += 1) clock.advance();
  clock.jumpTo(0.5);
  assert.equal(clock.period, 4, 'future period change is dropped after jumping back');
  assert.equal(clock.steps, 30, 'jump target is quantized to the fixed step');
  assert.equal(clock.phase(), (30 * clock.step) / 4);
});

test('sim clock rejects invalid configuration', () => {
  assert.throws(() => new SimClock({ step: 0 }), /step/);
  assert.throws(() => new SimClock({ period: -1 }), /period/);
  const clock = new SimClock();
  assert.throws(() => clock.setPeriod(0), /period/);
  assert.throws(() => clock.jumpTo(-1), /time/);
});

test('tileable noise: seamless wrap, deterministic per seed', () => {
  const size = 64;
  const a = generateTileableNoise({ size, seed: 11 });
  const b = generateTileableNoise({ size, seed: 11 });
  assert.deepEqual(a, b, 'same seed must reproduce the same texture');

  // Horizontal/vertical neighbour continuity, including across the wrap seam.
  let maxInner = 0;
  let maxSeam = 0;
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const here = a[y * size + x];
      const right = a[y * size + ((x + 1) % size)];
      const below = a[((y + 1) % size) * size + x];
      const diff = Math.max(Math.abs(here - right), Math.abs(here - below));
      if (x === size - 1 || y === size - 1) {
        maxSeam = Math.max(maxSeam, x === size - 1 ? Math.abs(here - right) : 0,
          y === size - 1 ? Math.abs(here - below) : 0);
      } else {
        maxInner = Math.max(maxInner, diff);
      }
    }
  }
  assert.ok(maxSeam <= maxInner + 1, `seam step ${maxSeam} exceeds inner step ${maxInner}`);
});

test('parseGridJson accepts flat and paired flow data, rejects bad shapes', () => {
  const scalar = parseGridJson('{"width":2,"height":2,"data":[0,1,1,0]}');
  assert.equal(scalar.width, 2);
  assert.deepEqual([...scalar.data], [0, 1, 1, 0]);

  const flat = parseGridJson('{"width":2,"height":1,"data":[1,2,3,4]}', 2);
  assert.deepEqual([...flat.data], [1, 2, 3, 4]);
  const paired = parseGridJson('{"width":2,"height":1,"data":[[1,2],[3,4]]}', 2);
  assert.deepEqual([...paired.data], [1, 2, 3, 4]);

  assert.throws(() => parseGridJson('not json'), /JSON/);
  assert.throws(() => parseGridJson('{"width":2,"height":2,"data":[1,2]}'), /4/);
  assert.throws(() => parseGridJson('{"width":0,"height":2,"data":[]}'), /dimensions/);
});

test('flow texture encoding round-trips direction and relative speed', () => {
  const flow = createFlowGrid(2, 1);
  setFlowAt(flow, 0, 0, 1, -1);
  setFlowAt(flow, 1, 0, -0.5, 0.5);
  const bytes = encodeFlow(flow, Math.SQRT2);
  const decode = (byte) => (byte / 255) * 2 - 1;
  assert.ok(Math.abs(decode(bytes[0]) - 1 / Math.SQRT2) < 0.01);
  assert.ok(Math.abs(decode(bytes[1]) - -1 / Math.SQRT2) < 0.01);
  assert.ok(decode(bytes[3]) < 0, 'negative vx stays negative');
  // Zero max speed encodes a neutral (still) field.
  const still = encodeFlow(flow, 0);
  assert.ok([...still].every((b, i) => i % 3 === 2 || b === 128));
});

test('all samples expose water only inside the mask and consistent grids', () => {
  for (const [name, generate] of Object.entries(SAMPLES)) {
    const { mask, depth, flow } = generate();
    assert.equal(depth.data.length, mask.data.length, name);
    assert.equal(flow.data.length, mask.data.length * 2, name);
    for (let i = 0; i < mask.data.length; i += 1) {
      if (mask.data[i] <= 0) {
        assert.equal(depth.data[i], 0, `${name}: dry cell has depth`);
        assert.equal(flow.data[i * 2], 0, `${name}: dry cell has vx`);
        assert.equal(flow.data[i * 2 + 1], 0, `${name}: dry cell has vy`);
      }
    }
  }
});
