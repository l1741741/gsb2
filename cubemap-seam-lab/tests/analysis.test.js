import test from 'node:test';
import assert from 'node:assert/strict';
import { compareEdges, compareCorners, summarizeFaces } from '../src/analysis.js';
import { generateFaces } from '../src/samplegen.js';

const N = 64;

test('continuous generated cubemap has near-zero seam diff on all 12 edges', () => {
  const data = generateFaces(N);
  const results = compareEdges(data, N, {});
  assert.equal(results.length, 12);
  for (const edge of results) {
    assert.ok(edge.maxDiff <= 12, `${edge.key} maxDiff ${edge.maxDiff}`);
  }
});

test('continuous generated cubemap has near-zero corner spread', () => {
  const data = generateFaces(N);
  const corners = compareCorners(data, N, {});
  assert.equal(corners.length, 8);
  for (const corner of corners) {
    assert.ok(corner.maxPair <= 12, `corner ${corner.corner} spread ${corner.maxPair}`);
  }
});

test('a face rotated 90 degrees is located by the edge report', () => {
  const data = generateFaces(N);
  const rotations = { '+Y': 1 };
  const results = compareEdges(data, N, rotations);
  const summary = summarizeFaces(results);
  // 异常面排在汇总首位
  assert.equal(summary[0].face, '+Y');
  // 它的 4 条边都有明显差值，其余 8 条边保持连续
  const badEdges = results.filter((r) => r.faces.includes('+Y'));
  const goodEdges = results.filter((r) => !r.faces.includes('+Y'));
  assert.equal(badEdges.length, 4);
  for (const edge of badEdges) {
    assert.ok(edge.maxDiff > 60, `${edge.key} maxDiff ${edge.maxDiff}`);
    assert.ok(edge.maxAt, 'reports max-diff location');
    assert.ok(Number.isInteger(edge.maxAt.a.x) && Number.isInteger(edge.maxAt.b.y));
  }
  for (const edge of goodEdges) {
    assert.ok(edge.maxDiff <= 12, `${edge.key} maxDiff ${edge.maxDiff}`);
  }
  // 角也暴露该面：含 +Y 的角三来源不一致
  const corners = compareCorners(data, N, rotations);
  const badCorners = corners.filter((c) => c.sources.some((s) => s.face === '+Y'));
  const goodCorners = corners.filter((c) => c.sources.every((s) => s.face !== '+Y'));
  assert.equal(badCorners.length, 4);
  for (const corner of badCorners) assert.ok(corner.maxPair > 60);
  for (const corner of goodCorners) assert.ok(corner.maxPair <= 12);
});

test('edge pairing follows one spatial direction even where a face reads reversed', () => {
  const data = generateFaces(N);
  const results = compareEdges(data, N, {});
  // 至少有一些边在某面上是反向读取的；无论正反，连续图都应无接缝
  const reversedCount = results.filter((r) => r.reversedA || r.reversedB).length;
  assert.ok(reversedCount > 0, 'expected some reversed edges');
  for (const edge of results) {
    assert.ok(edge.maxDiff <= 12, `${edge.key} maxDiff ${edge.maxDiff}`);
  }
});

test('a physically rotated face image is compensated by its rotation config', () => {
  // 模拟美术把 +Y 的 PNG 文件本身顺时针转了 90°：配置里记 r=1 后应恢复连续。
  const data = generateFaces(N);
  const rotated = { ...data, '+Y': rotateCW(data['+Y'], N) };
  const broken = compareEdges(rotated, N, {});
  const brokenMax = Math.max(...broken.filter((r) => r.faces.includes('+Y')).map((r) => r.maxDiff));
  assert.ok(brokenMax > 60);
  // 文件被顺时针转了一次，需要在面上逆时针转回（即顺时针 3 次）才能复原
  const fixed = compareEdges(rotated, N, { '+Y': 3 });
  for (const edge of fixed) {
    assert.ok(edge.maxDiff <= 12, `${edge.key} maxDiff ${edge.maxDiff}`);
  }
});

function rotateCW(data, n) {
  const out = new Uint8ClampedArray(data.length);
  for (let y = 0; y < n; y += 1) {
    for (let x = 0; x < n; x += 1) {
      const nx = n - 1 - y;
      const ny = x;
      const from = (y * n + x) * 4;
      const to = (ny * n + nx) * 4;
      for (let c = 0; c < 4; c += 1) out[to + c] = data[from + c];
    }
  }
  return out;
}
