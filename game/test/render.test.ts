/**
 * Canvas 渲染契约测试（Node 环境，无浏览器/无原生 canvas 依赖）。
 * 用录制式 2D 上下文桩驱动真实的 BoardRenderer.draw，
 * 覆盖：初始未机关态、影子按板开门、通关态、双影同帧/同格错位、
 * 门格占用保持开启等绘制分支，并断言关键 Canvas 命令确实发出。
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { BoardRenderer } from '../src/ui/canvas.js';
import { simulateFrames } from '../src/engine/engine.js';
import { LEVEL_1, LEVEL_2 } from '../src/engine/levels.js';
import { LEVEL_1_SOLUTION, LEVEL_2_SOLUTION } from '../src/engine/solutions.js';
import type { GameState, Pos } from '../src/engine/types.js';

interface Recorder {
  ctx: CanvasRenderingContext2D;
  calls: string[];
}

function makeRecorder(): Recorder {
  const calls: string[] = [];
  const gradient = { addColorStop(): void {} };
  const ctx = new Proxy(
    {},
    {
      get(_target, prop) {
        if (prop === 'createLinearGradient' || prop === 'createRadialGradient') {
          return () => gradient;
        }
        if (prop === 'canvas') return {};
        if (typeof prop === 'string') {
          return (..._args: unknown[]) => {
            calls.push(prop);
          };
        }
        return undefined;
      },
      set() {
        return true;
      },
    },
  ) as unknown as CanvasRenderingContext2D;
  return { ctx, calls };
}

function makeRenderer(rec: Recorder): BoardRenderer {
  const fakeCanvas = {
    getContext: () => rec.ctx,
    style: {},
    width: 0,
    height: 0,
  } as unknown as HTMLCanvasElement;
  return new BoardRenderer(fakeCanvas);
}

function displaysOf(state: GameState): Map<string, Pos> {
  const map = new Map<string, Pos>();
  map.set('player', { ...state.world.player });
  for (const s of state.world.shadows) map.set(`shadow:${s.id}`, { ...s.pos });
  return map;
}

function drawScenario(renderer: BoardRenderer, rec: Recorder, state: GameState, now = 1234): void {
  rec.calls.length = 0;
  renderer.draw(state, displaysOf(state), now);
  assert.ok(rec.calls.length > 60, `绘制应发出大量 Canvas 命令，实际 ${rec.calls.length}`);
  for (const expected of ['fillRect', 'beginPath', 'arc', 'fill', 'stroke', 'fillText']) {
    assert.ok(rec.calls.includes(expected), `绘制命令序列应包含 ${expected}`);
  }
}

describe('BoardRenderer 绘制契约', () => {
  it('第一关：初始态（关门/未按开关/出生点）绘制不报错且命令完整', () => {
    const rec = makeRecorder();
    const renderer = makeRenderer(rec);
    renderer.setLevel(LEVEL_1, 900, 700);
    const initial = simulateFrames(LEVEL_1, LEVEL_1_SOLUTION)[0]!;
    drawScenario(renderer, rec, initial);
  });

  it('第一关：影子踩板开门的关键帧绘制开启的门与发光开关', () => {
    const rec = makeRecorder();
    const renderer = makeRenderer(rec);
    renderer.setLevel(LEVEL_1, 900, 700);
    const frames = simulateFrames(LEVEL_1, LEVEL_1_SOLUTION);
    drawScenario(renderer, rec, frames[7]!); // 影子走完第二步按住 a、门 A 开
    drawScenario(renderer, rec, frames[13]!); // 通关帧
  });

  it('第二关：第二次倒走帧含两个影子且玩家与影子#2同格（错位分支）', () => {
    const rec = makeRecorder();
    const renderer = makeRenderer(rec);
    renderer.setLevel(LEVEL_2, 1100, 700);
    const frames = simulateFrames(LEVEL_2, LEVEL_2_SOLUTION);
    const afterSecondRewind = frames[16]!;
    assert.equal(afterSecondRewind.world.shadows.length, 2);
    assert.deepEqual(afterSecondRewind.world.player, { x: 11, y: 1 });
    assert.deepEqual(afterSecondRewind.world.shadows[1]!.pos, { x: 11, y: 1 });
    drawScenario(renderer, rec, afterSecondRewind);
    drawScenario(renderer, rec, frames[21]!); // 通关：双影各守一板
  });

  it('门格占用保持开启与三单位同格错位分支均可绘制', () => {
    const rec = makeRecorder();
    const renderer = makeRenderer(rec);
    renderer.setLevel(LEVEL_1, 900, 700);
    const l1frames = simulateFrames(LEVEL_1, LEVEL_1_SOLUTION);
    // 合成状态：玩家站在门 A 格 (9,1)（开关仍由影子按住，占用优先显示）。
    const occupiedDoor = structuredClone(l1frames[13]!) as GameState;
    occupiedDoor.world.player = { x: 9, y: 1 };
    drawScenario(renderer, rec, occupiedDoor);

    // 第二关第二次倒走帧：玩家 (11,1) 与影子#2 同格；再把影子#1 也移到该格，
    // 构成 3 单位同格的环形错位绘制分支（使用匹配的第二关渲染器）。
    const rec2 = makeRecorder();
    const renderer2 = makeRenderer(rec2);
    renderer2.setLevel(LEVEL_2, 1100, 700);
    const l2frames = simulateFrames(LEVEL_2, LEVEL_2_SOLUTION);
    const crowded = structuredClone(l2frames[16]!) as GameState;
    assert.equal(crowded.world.shadows.length, 2);
    crowded.world.shadows[0]!.pos = { ...crowded.world.player };
    drawScenario(renderer2, rec2, crowded);
  });

  it('setLevel 按可用宽度计算格子尺寸并设置画布位图与样式', () => {
    const rec = makeRecorder();
    const fakeCanvas = { getContext: () => rec.ctx, style: {}, width: 0, height: 0 } as unknown as HTMLCanvasElement;
    const renderer = new BoardRenderer(fakeCanvas);
    renderer.setLevel(LEVEL_2, 900, 700); // 18 列 -> cell 约 50
    assert.ok(fakeCanvas.width > 0);
    assert.ok((fakeCanvas.style as { width: string }).width.endsWith('px'));
    assert.ok(renderer.getCell() >= 22 && renderer.getCell() <= 58);
  });
});
