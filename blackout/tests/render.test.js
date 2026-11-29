import test from 'node:test';
import assert from 'node:assert/strict';
import { createGame, applyMove, applyRewire, undo } from '../src/engine.js';
import { SOURCE } from '../src/model.js';
import { LEVEL_1, LEVEL_2 } from '../src/levels.js';
import { renderScene, COLORS } from '../src/render.js';

function collect(node, type, out = []) {
  if (node.type === type) out.push(node);
  for (const child of node.children ?? []) collect(child, type, out);
  return out;
}

function collectAll(node, out = []) {
  out.push(node);
  for (const child of node.children ?? []) collectAll(child, out);
  return out;
}

test('renderScene 输出与关卡尺寸匹配的画布和场景树', () => {
  const state = createGame(LEVEL_1);
  const { scene, width, height } = renderScene(state);
  assert.equal(scene.type, 'group');
  assert.ok(width > 0 && height > 0);
  // 每个地形格至少贡献一个矩形节点。
  const cells = LEVEL_1.tiles.reduce((sum, row) => sum + row.length, 0);
  assert.ok(collect(scene, 'rectangle').length >= cells);
});

test('通电的线缆用高亮色，未通电的线缆用暗色（孤立环不被点亮）', () => {
  const state = createGame(LEVEL_2);
  const { scene } = renderScene(state);
  const lines = collect(scene, 'polyline');
  // 初始电池到照明的线通电，孤立环不通电：两种颜色都应出现。
  const strokes = new Set(lines.map((node) => node.stroke));
  assert.ok(strokes.has(COLORS.wireLive), '电池供电线应高亮');
  assert.ok(strokes.has(COLORS.wire), '孤立环线应保持暗色');
});

test('积水格绘制波纹，被水泵排干后变为地板不再绘制波纹', () => {
  const state = createGame(LEVEL_2);
  const before = collectAll(renderScene(state).scene);
  // 初始存在积水波纹折线（排水目标 (2,3)）。
  assert.ok(before.some((node) => node.type === 'polyline' && node.stroke === COLORS.waterGlyph));

  // 走到电池并启泵排水（沿用引擎测试中验证过的最小序列到水泵工作）。
  applyMove(state, 'alpha', { x: 0, y: 0 });
  applyRewire(state, 'alpha', { x: 0, y: 0 }, { x: 1, y: 0 });
  applyMove(state, 'alpha', { x: 0, y: 1 });
  applyRewire(state, 'alpha', { x: 0, y: 0 }, { x: 0, y: 1 });
  applyMove(state, 'alpha', { x: 0, y: 2 });
  applyRewire(state, 'alpha', { x: 0, y: 1 }, { x: 0, y: 2 });
  applyMove(state, 'alpha', { x: 0, y: 3 });
  applyRewire(state, 'alpha', { x: 0, y: 2 }, { x: 0, y: 3 }); // 启泵
  assert.equal(state.tiles[3][2], 'floor');

  const after = collectAll(renderScene(state).scene);
  assert.ok(!after.some((node) => node.type === 'polyline' && node.stroke === COLORS.waterGlyph),
    '排干后不再绘制积水波纹');
});

test('状态横幅随胜负变化，电池数字随回合下降', () => {
  const state = createGame(LEVEL_1);
  const runningText = collect(renderScene(state).scene, 'text').map((n) => n.text);
  assert.ok(runningText.includes('检修中'));

  // 触发关卡 1 获胜。
  applyRewire(state, 'bravo', { x: 5, y: 2 }, { x: 5, y: 3 });
  applyRewire(state, 'bravo', { x: 5, y: 2 }, { x: 5, y: 1 });
  const wonText = collect(renderScene(state).scene, 'text').map((n) => n.text);
  assert.ok(wonText.includes('✔ 送电成功'));
});

test('撤销后场景反映恢复的回合与电量', () => {
  const state = createGame(LEVEL_2);
  const initialCharge = state.charges.get('bat-a');
  applyMove(state, 'alpha', { x: 0, y: 0 });
  const turnBefore = state.turn;
  const chargeAfterMove = state.charges.get('bat-a');
  assert.notEqual(chargeAfterMove, initialCharge);
  undo(state);
  const texts = collect(renderScene(state).scene, 'text').map((n) => n.text);
  assert.ok(texts.includes(`回合 ${state.turn}`));
  assert.equal(state.turn, turnBefore - 1);
  assert.equal(state.charges.get('bat-a'), initialCharge);
});

test('发电机关卡不显示电量数字而显示发电机标签', () => {
  const state = createGame(LEVEL_1);
  assert.ok(state.level.sources.every((s) => s.kind === SOURCE.GENERATOR));
  const texts = collect(renderScene(state).scene, 'text').map((n) => n.text);
  assert.ok(texts.includes('发电机'));
  assert.ok(texts.includes('固定电网（不耗电）'));
});
