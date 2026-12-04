import { test } from 'node:test';
import assert from 'node:assert/strict';
import { computeWidthProfile } from '../dist/brush.js';
import { DEFAULT_BRUSH } from '../dist/types.js';

const canvas = { width: 1000, height: 1000 };

function stroke(points, id = 's') {
  return { id, points };
}

test('连续重复点 + 零压力不产生 NaN，宽度回落到最小宽度', () => {
  const brush = { ...DEFAULT_BRUSH, maxWidth: 10, minWidth: 1, pressureGamma: 1, speedResponse: 0, widthSmoothing: 0 };
  const s = stroke([
    { x: 0.5, y: 0.5, t: 0, p: 1 },
    { x: 0.5, y: 0.5, t: 100, p: 0 },
    { x: 0.5, y: 0.5, t: 200, p: 0 },
    { x: 0.5, y: 0.5, t: 300, p: 0.8 },
  ]);
  const { widths, speeds } = computeWidthProfile(s, canvas, brush);
  assert.equal(widths.length, 4);
  for (const w of widths) {
    assert.ok(Number.isFinite(w), `宽度必须有限，得到 ${w}`);
    assert.ok(w >= 0 && w <= 10);
  }
  // 零压重复点 → minWidth=1
  assert.ok(Math.abs(widths[1] - 1) < 1e-9, `零压宽度应为 1，实际 ${widths[1]}`);
  assert.ok(Math.abs(widths[2] - 1) < 1e-9);
  // 全重合 → 速度恒 0
  assert.deepEqual(speeds, [0, 0, 0, 0]);
});

test('minWidth=0 且压力为 0 时宽度为 0 但不崩溃', () => {
  const brush = { ...DEFAULT_BRUSH, maxWidth: 8, minWidth: 0, pressureGamma: 1, speedResponse: 0, widthSmoothing: 0 };
  const s = stroke([{ x: 0.1, y: 0.1, t: 0, p: 0 }, { x: 0.2, y: 0.2, t: 10, p: 0 }]);
  const { widths } = computeWidthProfile(s, canvas, brush);
  assert.deepEqual(widths, [0, 0]);
});

test('速度响应：同样距离下越快越细', () => {
  const brush = { ...DEFAULT_BRUSH, maxWidth: 10, minWidth: 10, pressureGamma: 1, speedResponse: 0.6, speedRef: 2000, widthSmoothing: 0 };
  const fast = stroke([
    { x: 0, y: 0, t: 0, p: 1 },
    { x: 1, y: 0, t: 100, p: 1 }, // 1000px / 0.1s = 10000 px/s
  ]);
  const slow = stroke([
    { x: 0, y: 0, t: 0, p: 1 },
    { x: 1, y: 0, t: 1000, p: 1 }, // 1000 px/s
  ]);
  const wf = computeWidthProfile(fast, canvas, brush).widths[0];
  const ws = computeWidthProfile(slow, canvas, brush).widths[0];
  assert.ok(wf < 5, `高速宽度应明显变细，实际 ${wf}`);
  assert.ok(ws > wf, `低速应比高速粗：slow=${ws} fast=${wf}`);
});

test('极稀疏三点：宽度有限且在范围内', () => {
  const brush = { ...DEFAULT_BRUSH };
  const s = stroke([
    { x: 0.1, y: 0.1, t: 0, p: 0.7 },
    { x: 0.9, y: 0.2, t: 400, p: 0.2 },
    { x: 0.8, y: 0.9, t: 900, p: 0.95 },
  ]);
  const { widths, speeds } = computeWidthProfile(s, canvas, brush);
  for (const w of widths) {
    assert.ok(Number.isFinite(w) && w > 0 && w <= brush.maxWidth);
  }
  for (const v of speeds) assert.ok(Number.isFinite(v) && v >= 0);
});

test('宽度模型是确定性纯函数', () => {
  const brush = { ...DEFAULT_BRUSH };
  const s = stroke([
    { x: 0.2, y: 0.3, t: 0, p: 0.4 },
    { x: 0.21, y: 0.31, t: 16, p: 0.9 },
    { x: 0.21, y: 0.31, t: 32, p: 0.9 },
    { x: 0.25, y: 0.4, t: 90, p: 0.1 },
  ]);
  const a = computeWidthProfile(s, canvas, brush);
  const b = computeWidthProfile(s, canvas, brush);
  assert.deepEqual(a.widths, b.widths);
  assert.deepEqual(a.speeds, b.speeds);
});
