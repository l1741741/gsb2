import test from 'node:test';
import assert from 'node:assert/strict';
import { createSampler } from '../src/sampling.js';
import { generateFaces, directionColor } from '../src/samplegen.js';
import { faceUVToDir, EDGES, edgePoint, normalize } from '../src/cube.js';

const N = 64;

// 沿一条边的中垂线方向跨过该边，逐步采样，返回相邻采样最大跳变。
function maxJumpAcrossEdge(sampler, edge, steps = 200) {
  const mid = edgePoint(edge, 0.13); // 避开角，取边上一点
  const inward = normalize(mid); // 从球心指向边中点
  // 跨边方向：垂直于边轴且在球面上的切方向，取 edge.e × mid
  const e = edge.e;
  const tangent = normalize([
    e[1] * inward[2] - e[2] * inward[1],
    e[2] * inward[0] - e[0] * inward[2],
    e[0] * inward[1] - e[1] * inward[0],
  ]);
  let prev = null;
  let maxJump = 0;
  for (let i = 0; i <= steps; i += 1) {
    const a = (-0.5 + i / steps) * 0.08; // 跨过边的微小弧
    const dir = normalize([
      inward[0] + tangent[0] * a,
      inward[1] + tangent[1] * a,
      inward[2] + tangent[2] * a,
    ]);
    const c = sampler(dir);
    if (prev) {
      maxJump = Math.max(maxJump,
        Math.abs(c[0] - prev[0]), Math.abs(c[1] - prev[1]), Math.abs(c[2] - prev[2]));
    }
    prev = c;
  }
  return maxJump;
}

test('cross-face bilinear stays smooth across every edge; clamped sampling does not', () => {
  const data = generateFaces(N);
  const cross = createSampler(data, N, {}, 'bilinear-cross');
  const clamp = createSampler(data, N, {}, 'bilinear-clamp');
  let clampSawBand = false;
  for (const edge of EDGES) {
    const crossJump = maxJumpAcrossEdge(cross, edge);
    const clampJump = maxJumpAcrossEdge(clamp, edge);
    assert.ok(crossJump <= 12, `${edge.key} cross-face jump ${crossJump}`);
    if (clampJump > 2.5 * crossJump + 4) clampSawBand = true;
  }
  assert.ok(clampSawBand, 'expected the clamped sampler to show an edge band somewhere');
});

test('cross-face bilinear tracks the analytic color near edges', () => {
  const data = generateFaces(N);
  const sampler = createSampler(data, N, {}, 'bilinear-cross');
  let worst = 0;
  for (const edge of EDGES) {
    for (let k = 0; k < 20; k += 1) {
      const tau = -1 + (2 * (k + 0.5)) / 20;
      const p = edgePoint(edge, tau);
      const dir = normalize(p);
      const c = sampler(dir);
      const ideal = directionColor(dir);
      worst = Math.max(worst,
        Math.abs(c[0] - ideal[0]), Math.abs(c[1] - ideal[1]), Math.abs(c[2] - ideal[2]));
    }
  }
  // 双线性插值在 64px 网格上对平滑场的误差有界
  assert.ok(worst <= 24, `worst deviation ${worst}`);
});

test('nearest and bilinear agree with texel centers', () => {
  const data = generateFaces(N);
  const nearest = createSampler(data, N, {}, 'nearest');
  const bilinear = createSampler(data, N, {}, 'bilinear-cross');
  const dir = faceUVToDir('+Z', (10 + 0.5) / N, (20 + 0.5) / N);
  const i = (20 * N + 10) * 4;
  const expect = [data['+Z'][i], data['+Z'][i + 1], data['+Z'][i + 2]];
  assert.deepEqual(nearest(dir), expect);
  assert.deepEqual(bilinear(dir).map(Math.round), expect);
});
