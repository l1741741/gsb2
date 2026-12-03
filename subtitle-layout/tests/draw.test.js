import test from 'node:test';
import assert from 'node:assert/strict';
import { drawFrame } from '../src/draw.js';

class RecordingContext {
  constructor() {
    this.calls = [];
    this._font = '400 20px sans-serif';
    this.fillStyle = '#000';
    this.strokeStyle = '#000';
    this.lineWidth = 1;
    this.textAlign = 'start';
    this.textBaseline = 'alphabetic';
  }

  get font() { return this._font; }
  set font(value) { this._font = value; this.calls.push(['font', value]); }

  clearRect(...a) { this.calls.push(['clearRect', ...a]); }
  fillRect(...a) { this.calls.push(['fillRect', ...a]); }
  strokeRect(...a) { this.calls.push(['strokeRect', ...a]); }
  fillText(...a) { this.calls.push(['fillText', ...a]); }
  measureText(text) {
    this.calls.push(['measureText', text]);
    return { width: text.length * 10 };
  }
  beginPath() { this.calls.push(['beginPath']); }
  closePath() { this.calls.push(['closePath']); }
  moveTo(...a) { this.calls.push(['moveTo', ...a]); }
  arcTo(...a) { this.calls.push(['arcTo', ...a]); }
  fill() { this.calls.push(['fill']); }
  stroke() { this.calls.push(['stroke']); }
}

const baseFrame = {
  t: 2000,
  canvas: { width: 400, height: 300 },
  safe: { x: 20, y: 20, width: 360, height: 260 },
  font: { family: 'sans-serif', weight: 700, fontPx: 20, lineHeight: 1.3 },
  metrics: { boxPaddingX: 24, boxPaddingY: 12, lineGap: 4, cueGap: 16 },
  activeZones: [
    { id: 'z1', label: '手语窗', rect: { x: 280, y: 200, width: 100, height: 80 } },
  ],
  visible: [
    {
      index: 1,
      rect: { x: 40, y: 220, width: 200, height: 60 },
      lineHeight: 26,
      displayLines: ['第一行', '第二行'],
      conflicts: [],
    },
  ],
};

test('drawFrame 先清屏，再按安全区、禁放区、字幕顺序绘制', () => {
  const ctx = new RecordingContext();
  drawFrame(ctx, baseFrame);
  assert.deepEqual(ctx.calls[0], ['clearRect', 0, 0, 400, 300]);

  const names = ctx.calls.map((c) => c[0]);
  assert.ok(names.indexOf('strokeRect') < names.indexOf('fillText'));
  // 禁放区标签与两行字幕文本都被绘制。
  const texts = ctx.calls.filter((c) => c[0] === 'fillText').map((c) => c[1]);
  assert.ok(texts.includes('手语窗'));
  assert.ok(texts.includes('第一行'));
  assert.ok(texts.includes('第二行'));
});

test('无可用位置（rect 为 null）时绘制红色诊断条并列出冲突对象，不写字幕正文', () => {
  const ctx = new RecordingContext();
  const frame = {
    ...baseFrame,
    visible: [{
      index: 7,
      rect: null,
      lineHeight: 26,
      displayLines: ['不该被硬塞的正文'],
      conflicts: [
        { kind: 'zone', id: 'z1', label: '手语窗' },
        { kind: 'cue', index: 3 },
      ],
    }],
  };
  drawFrame(ctx, frame);
  const texts = ctx.calls.filter((c) => c[0] === 'fillText').map((c) => c[1]);
  const badge = texts.find((t) => t.startsWith('#7'));
  assert.ok(badge);
  assert.ok(badge.includes('手语窗'));
  assert.ok(badge.includes('字幕 #3'));
  assert.ok(!texts.includes('不该被硬塞的正文'));
});

test('半开区间外的禁放区不出现在画面上', () => {
  const ctx = new RecordingContext();
  drawFrame(ctx, { ...baseFrame, activeZones: [] });
  const texts = ctx.calls.filter((c) => c[0] === 'fillText').map((c) => c[1]);
  assert.ok(!texts.includes('手语窗'));
});
