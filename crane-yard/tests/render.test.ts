/**
 * 渲染层冒烟测试：用录制式 Canvas 2D 上下文验证 drawScene 对两张关卡、
 * 预览幽灵、冲突高亮与运动插值都能完整绘制且不抛异常，
 * 并验证布局命中测试。真实像素由浏览器冒烟（可选）覆盖。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { LEVEL_1, LEVEL_2, L1_SOLUTION, L2_SOLUTION } from '../src/engine/levels.ts';
import { runReplay } from '../src/engine/replay.ts';
import { createInitialState } from '../src/engine/rules.ts';
import { computeLayout, drawScene, pickCrane } from '../src/render/canvas.ts';

interface Command {
  name: string;
  args: unknown[];
}

class RecordingContext {
  commands: Command[] = [];
  fillStyle = '#000';
  strokeStyle = '#000';
  lineWidth = 1;
  globalAlpha = 1;
  font = '10px sans-serif';
  textAlign = 'start';
  textBaseline = 'alphabetic';
  setLineDash(_dash: number[]): void { this.commands.push({ name: 'setLineDash', args: [_dash] }); }
  save(): void { this.commands.push({ name: 'save', args: [] }); }
  restore(): void { this.commands.push({ name: 'restore', args: [] }); }
  translate(...a: number[]): void { this.commands.push({ name: 'translate', args: a }); }
  rotate(...a: number[]): void { this.commands.push({ name: 'rotate', args: a }); }
  scale(...a: number[]): void { this.commands.push({ name: 'scale', args: a }); }
  clearRect(...a: number[]): void { this.commands.push({ name: 'clearRect', args: a }); }
  fillRect(...a: number[]): void { this.commands.push({ name: 'fillRect', args: a }); }
  strokeRect(...a: number[]): void { this.commands.push({ name: 'strokeRect', args: a }); }
  beginPath(): void { this.commands.push({ name: 'beginPath', args: [] }); }
  closePath(): void { this.commands.push({ name: 'closePath', args: [] }); }
  moveTo(...a: number[]): void { this.commands.push({ name: 'moveTo', args: a }); }
  lineTo(...a: number[]): void { this.commands.push({ name: 'lineTo', args: a }); }
  arcTo(...a: number[]): void { this.commands.push({ name: 'arcTo', args: a }); }
  quadraticCurveTo(...a: number[]): void { this.commands.push({ name: 'quadraticCurveTo', args: a }); }
  arc(...a: number[]): void { this.commands.push({ name: 'arc', args: a }); }
  stroke(): void { this.commands.push({ name: 'stroke', args: [this.strokeStyle] }); }
  fill(): void { this.commands.push({ name: 'fill', args: [this.fillStyle] }); }
  clip(): void { this.commands.push({ name: 'clip', args: [] }); }
  fillText(text: string, x: number, y: number): void { this.commands.push({ name: 'fillText', args: [text, x, y] }); }
  strokeText(text: string, x: number, y: number): void { this.commands.push({ name: 'strokeText', args: [text, x, y] }); }
  measureText(text: string): { width: number } { return { width: text.length * 8 }; }
  createLinearGradient(): { addColorStop: () => void } {
    return { addColorStop: () => this.commands.push({ name: 'addColorStop', args: [] }) };
  }
}

function ctx(): RecordingContext {
  return new RecordingContext();
}

test('drawScene 能绘制两张关卡的初始状态，且产出文字与图元命令', () => {
  for (const level of [LEVEL_1, LEVEL_2]) {
    const c = ctx();
    const view = computeLayout(level, 1040, 640);
    assert.ok(view.cell >= 30);
    assert.ok(view.ox >= 0 && view.oy >= 0);
    drawScene(c as unknown as CanvasRenderingContext2D, level, createInitialState(level), view, { now: 1000 });
    const texts = c.commands.filter((cmd) => cmd.name === 'fillText').map((cmd) => cmd.args[0]);
    assert.ok(texts.some((t) => typeof t === 'string' && t.includes('轨')), `${level.id} 应绘制轨道名`);
    assert.ok(texts.includes('A') || texts.some((t) => t === 'A'));
    assert.ok(c.commands.some((cmd) => cmd.name === 'fillRect' || cmd.name === 'fill'));
    assert.ok(c.commands.filter((cmd) => cmd.name === 'fillText').length >= level.boxes.length);
  }
});

test('drawScene 支持回放帧、幽灵预览、冲突高亮与运动插值而不抛错', () => {
  const run = runReplay(LEVEL_1, L1_SOLUTION);
  assert.ok(run.ok);
  const mid = run.frames[10]!.state;
  const c = ctx();
  const view = computeLayout(LEVEL_1, 1040, 640);
  drawScene(c as unknown as CanvasRenderingContext2D, LEVEL_1, mid, view, {
    now: 500,
    selected: 'A',
    ghost: run.frames[11]!.state,
    ghostTone: 'ok',
    highlightCells: [{ x: 4, y: 1 }],
    motion: { prev: run.frames[9]!.state, t: 0.5 },
  });
  assert.ok(c.commands.length > 50);

  // 失败高亮（红色叉号路径）
  const c2 = ctx();
  drawScene(c2 as unknown as CanvasRenderingContext2D, LEVEL_1, createInitialState(LEVEL_1), view, {
    highlightCells: [{ x: 0, y: 0 }],
    now: 10,
  });
  assert.ok(c2.commands.some((cmd) => cmd.name === 'arc' || cmd.name === 'moveTo'));
});

test('computeLayout 坐标映射与 pickCrane 命中', () => {
  const level = LEVEL_2;
  const view = computeLayout(level, 1040, 640);
  const state = createInitialState(level);
  // A 初始在 x=3、railA=2 的格中心
  const center = view.center(3, level.railA);
  assert.equal(pickCrane(level, state, view, center.cx, center.cy), 'A');
  const bCenter = view.center(3, level.railB);
  assert.equal(pickCrane(level, state, view, bCenter.cx, bCenter.cy), 'B');
  assert.equal(pickCrane(level, state, view, 5, 5), null);
  const cell = view.pointToCell(center.cx, center.cy);
  assert.deepEqual(cell, { x: 3, y: level.railA });
});

test('渲染器对 L2 耦合终帧（双机同列 x=9）绘制两台吊车', () => {
  const run = runReplay(LEVEL_2, L2_SOLUTION);
  assert.ok(run.ok);
  const c = ctx();
  const view = computeLayout(LEVEL_2, 1040, 640);
  drawScene(c as unknown as CanvasRenderingContext2D, LEVEL_2, run.finalState, view, { now: 0 });
  const craneLetters = c.commands.filter((cmd) => cmd.name === 'fillText').map((cmd) => cmd.args[0]);
  assert.ok(craneLetters.includes('A') && craneLetters.includes('B'));
});
