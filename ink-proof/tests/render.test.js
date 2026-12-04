import { test } from 'node:test';
import assert from 'node:assert/strict';
import { renderFrame } from '../dist/render.js';
import { buildSampleFile } from '../dist/sample.js';
import { timeRange } from '../dist/format.js';
import { DEFAULT_BRUSH } from '../dist/types.js';
import { clipStrokeAtTime } from '../dist/timeline.js';
import { computeWidthProfile } from '../dist/brush.js';

/** 记录所有 Canvas 调用的最小 2D 上下文替身 */
class RecordingCtx {
  constructor(canvas) {
    this.canvas = canvas;
    this.calls = [];
    this._fillStyle = '#000';
    this._strokeStyle = '#000';
    this._globalAlpha = 1;
    this._lineWidth = 1;
    this._font = '10px sans-serif';
  }
  setTransform(...a) { this.calls.push(['setTransform', ...a]); }
  clearRect(...a) { this.calls.push(['clearRect', ...a]); }
  save() { this.calls.push(['save']); }
  restore() { this.calls.push(['restore']); }
  beginPath() { this.calls.push(['beginPath']); }
  moveTo(...a) { this.calls.push(['moveTo', ...a]); }
  lineTo(...a) { this.calls.push(['lineTo', ...a]); }
  closePath() { this.calls.push(['closePath']); }
  fill() { this.calls.push(['fill']); }
  stroke() { this.calls.push(['stroke']); }
  arc(...a) { this.calls.push(['arc', ...a]); }
  strokeRect(...a) { this.calls.push(['strokeRect', ...a]); }
  setLineDash(...a) { this.calls.push(['setLineDash', ...a]); }
  strokeText(...a) { this.calls.push(['strokeText', ...a]); }
  fillText(...a) { this.calls.push(['fillText', ...a]); }
  drawImage(img, x, y) { this.calls.push(['drawImage', img?.__mockId ?? String(img), x, y]); }
  get fillStyle() { return this._fillStyle; }
  set fillStyle(v) { this._fillStyle = v; this.calls.push(['fillStyle', v]); }
  get strokeStyle() { return this._strokeStyle; }
  set strokeStyle(v) { this._strokeStyle = v; this.calls.push(['strokeStyle', v]); }
  get globalAlpha() { return this._globalAlpha; }
  set globalAlpha(v) { this._globalAlpha = v; this.calls.push(['globalAlpha', v]); }
  get lineWidth() { return this._lineWidth; }
  set lineWidth(v) { this._lineWidth = v; this.calls.push(['lineWidth', v]); }
  get font() { return this._font; }
  set font(v) { this._font = v; }
  get textBaseline() { return this._tb ?? 'alphabetic'; }
  set textBaseline(v) { this._tb = v; }
}

class MockAllocator {
  constructor() {
    this.layers = [];
    this.acquired = 0;
    this.released = 0;
  }
  acquire(width, height) {
    const id = `layer-${this.acquired}`;
    const canvas = { width, height, __mockId: id };
    const ctx = new RecordingCtx(canvas);
    const layer = { canvas, ctx };
    this.layers.push(layer);
    this.acquired++;
    return layer;
  }
  release() { this.released++; }
}

const sample = buildSampleFile();
const end = timeRange(sample).end;

function renderAt(time, brushOver = {}, opts = {}) {
  const mainCanvas = { width: 800, height: 600, __mockId: 'main' };
  const main = new RecordingCtx(mainCanvas);
  const layers = new MockAllocator();
  const brush = { ...DEFAULT_BRUSH, pipeline: 'ribbon', ...brushOver };
  renderFrame(main, sample, {
    time,
    brush,
    deviceScale: 1,
    docToCss: 1,
    dpr: 1,
    decorations: false,
    layers,
    ...opts,
  });
  return { main, layers };
}

test('ribbon 模式：每笔一个离屏图层，整笔不透明度合成后归还', () => {
  const { main, layers } = renderAt(end);
  assert.equal(layers.acquired, sample.strokes.length);
  assert.equal(layers.released, sample.strokes.length);
  // 主画布按 identity 合成 6 个图层，且使用笔刷不透明度
  const drawImages = main.calls.filter((c) => c[0] === 'drawImage');
  assert.equal(drawImages.length, sample.strokes.length);
  for (let i = 0; i < sample.strokes.length; i++) {
    assert.equal(drawImages[i][1], `layer-${i}`);
  }
  assert.ok(main.calls.some((c) => c[0] === 'globalAlpha' && Math.abs(c[1] - DEFAULT_BRUSH.inkAlpha) < 1e-9));
  // 每个图层都确实填充了 Ribbon 多边形
  for (const layer of layers.layers) {
    assert.ok(layer.ctx.calls.some((c) => c[0] === 'fill'), '图层必须执行 fill');
    assert.ok(layer.ctx.calls.some((c) => c[0] === 'closePath'), 'Ribbon 轮廓必须闭合');
  }
});

test('时间裁剪决定可见笔画数：T=0 仅第一笔，T=4500 有 3 笔，T=end 全 6 笔', () => {
  assert.equal(renderAt(0).layers.acquired, 1);
  assert.equal(renderAt(100).layers.acquired, 1);
  assert.equal(renderAt(2400).layers.acquired, 1); // turn 已结束，loop 约 2520 才起笔
  assert.equal(renderAt(2600).layers.acquired, 2);
  assert.equal(renderAt(4500).layers.acquired, 3); // + junction-base(4000)
  assert.equal(renderAt(5000).layers.acquired, 4); // + junction-top(4880)
  assert.equal(renderAt(6000).layers.acquired, 5); // + sparse(5750)
  assert.equal(renderAt(end).layers.acquired, 6); // + tap(6820)
});

test('clipStrokeAtTime 在段间插值出笔头且不越界', () => {
  const stroke = sample.strokes[0];
  const profile = computeWidthProfile(stroke, sample.canvas, DEFAULT_BRUSH);
  // 第一点 t=0，第二点 t=18
  const clip = clipStrokeAtTime(stroke, profile.widths, sample.canvas, 9);
  assert.ok(clip);
  assert.equal(clip.complete, false);
  const head = clip.center.at(-1);
  const p0 = stroke.points[0];
  const p1 = stroke.points[1];
  const expectedX = ((p0.x + p1.x) / 2) * sample.canvas.width;
  assert.ok(Math.abs(head.x - expectedX) < 1e-6, `head x=${head.x} expected=${expectedX}`);
  // T 早于首点 → null
  assert.equal(clipStrokeAtTime(stroke, profile.widths, sample.canvas, -10), null);
  // T 到末尾 → complete
  const lastT = stroke.points.at(-1).t;
  const full = clipStrokeAtTime(stroke, profile.widths, sample.canvas, lastT);
  assert.equal(full.complete, true);
  assert.equal(full.center.length, stroke.points.length);
});

test('segments 对照模式：不使用图层，逐四边形独立填充（保留 alpha 累积）', () => {
  const { main, layers } = renderAt(end, { pipeline: 'segments', inkAlpha: 0.5 });
  assert.equal(layers.acquired, 0);
  assert.equal(main.calls.filter((c) => c[0] === 'drawImage').length, 0);
  const fills = main.calls.filter((c) => c[0] === 'fill').length;
  // 70 个原始点 → 大量段四边形（去重后仍有数十段）
  assert.ok(fills > 30, `逐段填充次数应很多，实际 ${fills}`);
  assert.ok(main.calls.some((c) => c[0] === 'globalAlpha' && c[1] === 0.5));
});

test('同一时刻两次渲染的调用序列一致（命令级确定性）', () => {
  const a = renderAt(3000);
  const b = renderAt(3000);
  const normalize = (calls) => calls.map((c) => (c[0] === 'drawImage' ? ['drawImage', 'layer', c[2], c[3]] : c));
  assert.deepEqual(normalize(a.main.calls), normalize(b.main.calls));
  // 图层调用序列也一致
  const la = a.layers.layers.map((l) => l.ctx.calls);
  const lb = b.layers.layers.map((l) => l.ctx.calls);
  assert.equal(la.length, lb.length);
  for (let i = 0; i < la.length; i++) {
    assert.deepEqual(la[i], lb[i]);
  }
});

test('装饰开关关闭时不绘制网格/标记', () => {
  const { main } = renderAt(end, {}, { decorations: false });
  assert.equal(main.calls.some((c) => c[0] === 'strokeRect'), false);
  assert.equal(main.calls.some((c) => c[0] === 'strokeText'), false);
});
