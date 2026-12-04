import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { parseInkText, parseInkData, serializeInkFile, timeRange, countPoints } from '../dist/format.js';
import { buildSampleFile } from '../dist/sample.js';

const here = dirname(fileURLToPath(import.meta.url));
const sampleJsonPath = join(here, '..', 'samples', 'sample-ink.json');

test('内置样例 JSON 可解析且与构造器同源', async () => {
  const text = await readFile(sampleJsonPath, 'utf8');
  const { file, warnings } = parseInkText(text, 'sample-ink.json');
  assert.equal(file.format, 'ink-proof/1');
  assert.equal(file.canvas.width, 800);
  assert.equal(file.canvas.height, 600);
  assert.equal(file.strokes.length, 6);
  assert.equal(countPoints(file), 70);
  assert.ok(warnings.length === 0, `样例不应产生规范化警告: ${warnings.join('; ')}`);
  // 所有点都在归一化范围附近
  for (const s of file.strokes) {
    for (const p of s.points) {
      assert.ok(p.x >= -0.05 && p.x <= 1.05);
      assert.ok(p.y >= -0.05 && p.y <= 1.05);
      assert.ok(p.p >= 0 && p.p <= 1);
      assert.ok(Number.isFinite(p.t));
    }
  }
  const range = timeRange(file);
  assert.ok(range.end > 6000, `样例时长应覆盖完整时间轴，实际 ${range.end}`);
});

test('序列化 → 再解析往返保持笔数/点数/时间', () => {
  const original = buildSampleFile();
  const text = serializeInkFile(original);
  const { file } = parseInkText(text);
  assert.equal(file.strokes.length, original.strokes.length);
  assert.equal(countPoints(file), countPoints(original));
  for (let i = 0; i < original.strokes.length; i++) {
    const a = original.strokes[i].points;
    const b = file.strokes[i].points;
    assert.equal(b.length, a.length);
    for (let j = 0; j < a.length; j++) {
      assert.equal(b[j].t, a[j].t);
      assert.ok(Math.abs(b[j].x - a[j].x) < 1e-5);
      assert.ok(Math.abs(b[j].y - a[j].y) < 1e-5);
    }
  }
});

test('兼容 [x,y,t,p] 元组笔画', () => {
  const { file } = parseInkData({
    canvas: { width: 100, height: 100 },
    strokes: [
      [
        [0.1, 0.2, 0, 0.5],
        [0.3, 0.4, 16, 0.8],
      ],
    ],
  });
  assert.equal(file.strokes.length, 1);
  assert.deepEqual(file.strokes[0].points[1], { x: 0.3, y: 0.4, t: 16, p: 0.8 });
});

test('扁平 points 流按 strokeId 分组', () => {
  const { file } = parseInkData({
    points: [
      { x: 0, y: 0, t: 0, p: 0.5, strokeId: 'a' },
      { x: 0.1, y: 0.1, t: 10, p: 0.6, strokeId: 'a' },
      { x: 0.2, y: 0.2, t: 20, p: 0.7, strokeId: 'b' },
      { x: 0.3, y: 0.3, t: 30, p: 0.8, strokeId: 'b' },
    ],
  });
  assert.equal(file.strokes.length, 2);
  assert.equal(file.strokes[0].points.length, 2);
  assert.equal(file.strokes[1].points.length, 2);
  assert.match(file.strokes[0].id, /strokeId=a/);
});

test('扁平流按 penUp 信号分段且不跨段连接', () => {
  const { file } = parseInkData({
    points: [
      { x: 0.1, y: 0.1, t: 0, p: 0.5 },
      { x: 0.2, y: 0.2, t: 10, p: 0.6 },
      { x: 0.2, y: 0.2, t: 20, penUp: true },
      { x: 0.3, y: 0.3, t: 100, p: 0.7 },
      { x: 0.4, y: 0.4, t: 110, p: 0.8 },
    ],
  });
  assert.equal(file.strokes.length, 2);
  // 抬笔点作为上一笔最后一个重合点保留
  assert.equal(file.strokes[0].points.length, 3);
  assert.equal(file.strokes[1].points.length, 2);
  assert.equal(file.strokes[1].points[0].t, 100);
});

test('像素坐标 + 未声明画布时按上界推断并归一化', () => {
  const { file, warnings } = parseInkData({
    strokes: [
      {
        points: [
          { x: 10, y: 20, t: 0, p: 1 },
          { x: 100, y: 200, t: 10, p: 1 },
        ],
      },
    ],
  });
  assert.equal(file.canvas.width, 100);
  assert.equal(file.canvas.height, 200);
  assert.ok(Math.abs(file.strokes[0].points[1].x - 1) < 1e-9);
  assert.ok(Math.abs(file.strokes[0].points[1].y - 1) < 1e-9);
  assert.ok(warnings.some((w) => w.includes('推断')));
});

test('每笔独立时间戳自动拼接全局时间轴', () => {
  const { file, warnings } = parseInkData({
    canvas: { width: 100, height: 100 },
    strokes: [
      { points: [{ x: 0, y: 0, t: 0, p: 1 }, { x: 1, y: 1, t: 100, p: 1 }] },
      { points: [{ x: 0, y: 0, t: 0, p: 1 }, { x: 1, y: 1, t: 50, p: 1 }] },
    ],
  });
  assert.equal(file.strokes[1].points[0].t, 500); // 100 跨度 + 400 间隔
  assert.equal(file.strokes[1].points[1].t, 550);
  assert.ok(warnings.some((w) => w.includes('拼接')));
});

test('无效输入抛出可读错误', () => {
  assert.throws(() => parseInkData({ hello: 'world' }), /找到任何笔迹点/);
  assert.throws(() => parseInkText('{not json'), /JSON 解析失败/);
});
