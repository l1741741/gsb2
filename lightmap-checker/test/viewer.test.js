import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createCamera,
  fitCamera,
  zoomAt,
  focusRect,
  screenToAtlas,
  hitTestIsland,
  moduleColor,
  PALETTE,
  drawScene,
} from '../web/viewer.js';
import { runSample } from './helpers.js';

function approx(a, b, eps = 1e-6) {
  return Math.abs(a - b) <= eps;
}

test('fitCamera 居中且按短边适配', () => {
  const cam = createCamera();
  fitCamera(cam, 1000, 800, 1024, 1024, 1);
  // scale = min(1000/1024, 800/1024) = 0.78125
  assert.ok(approx(cam.scale, 0.78125));
  assert.ok(approx(cam.tx, (1000 - 1024 * 0.78125) / 2));
  assert.ok(approx(cam.ty, 0));
});

test('zoomAt 保持光标下的图集点不动', () => {
  const cam = createCamera();
  fitCamera(cam, 1200, 900, 1024, 1024);
  const mx = 640;
  const my = 420;
  const [axBefore, ayBefore] = screenToAtlas(cam, mx, my);
  zoomAt(cam, mx, my, 2.2);
  const [axAfter, ayAfter] = screenToAtlas(cam, mx, my);
  assert.ok(approx(axBefore, axAfter, 1e-9));
  assert.ok(approx(ayBefore, ayAfter, 1e-9));
  assert.ok(cam.scale > 0.7);
});

test('focusRect 对极小块放大到上限以显示像素格', () => {
  const cam = createCamera();
  focusRect(cam, 1200, 900, { x: 1008, y: 4, width: 3, height: 3 });
  assert.equal(cam.scale, 14); // maxScale 钳制
  const [cx, cy] = screenToAtlas(cam, 600, 450);
  assert.ok(Math.abs(cx - (1008 + 1.5)) < 1e-6);
  assert.ok(Math.abs(cy - (4 + 1.5)) < 1e-6);
});

test('moduleColor 稳定且来自调色板', () => {
  assert.equal(moduleColor('bevel-wall-wide'), moduleColor('bevel-wall-wide'));
  assert.ok(PALETTE.includes(moduleColor('inst-gate-entry')));
});

test('hitTestIsland 命中斜边轮廓与空区域', async () => {
  const r = await runSample();
  const islands = r.sheets[0].islands;
  const gate = islands.find((i) => i.instanceId === 'inst-gate-entry');
  // gate 的 v3 顶点图集坐标（斜边端点）
  const hit = hitTestIsland(gate.contour[3][0], gate.contour[3][1], islands);
  assert.equal(hit?.instanceId, 'inst-gate-entry');
  // 图幅内空白处
  assert.equal(hitTestIsland(600, 880, islands), null);
});

/** 记录式 Canvas 2D 上下文：验证绘制命令契约且不抛异常。 */
function recordingCtx() {
  const calls = [];
  const rec = (name) => (...args) => calls.push([name, args]);
  const ctx = {
    calls,
    fillStyle: '', strokeStyle: '', lineWidth: 1, font: '', textBaseline: '',
    globalAlpha: 1, shadowColor: '', shadowBlur: 0, lineJoin: '',
    save: rec('save'),
    restore: rec('restore'),
    beginPath: rec('beginPath'),
    moveTo: rec('moveTo'), lineTo: rec('lineTo'), closePath: rec('closePath'),
    fill: rec('fill'), stroke: rec('stroke'),
    fillRect: rec('fillRect'), strokeRect: rec('strokeRect'),
    fillText: rec('fillText'), strokeText: rec('strokeText'),
    arc: rec('arc'),
    clip: rec('clip'),
    rect: rec('rect'),
    setLineDash: rec('setLineDash'),
    roundRect: rec('roundRect'),
    measureText: (text) => ({ width: String(text).length * 7 }),
  };
  return ctx;
}

test('drawScene 在放大状态下绘制网格/间隔/轮廓/顶点且不报错', async () => {
  const r = await runSample();
  const ctx = recordingCtx();
  const cam = createCamera();
  cam.scale = 8; // 触发逐纹素像素格与顶点 id 标签
  cam.tx = 0;
  cam.ty = 0;
  drawScene(ctx, {
    result: r, sheetIndex: 0, cam, width: 1400, height: 1000,
    opts: { contour: true, padding: true, grid: true },
    selectedId: 'inst-gate-entry', hoverId: null,
  });
  const names = new Set(ctx.calls.map((c) => c[0]));
  for (const required of ['fillRect', 'beginPath', 'moveTo', 'lineTo', 'fill', 'stroke', 'fillText', 'arc', 'setLineDash', 'clip']) {
    assert.ok(names.has(required), `绘制缺少命令 ${required}`);
  }
  // 逐纹素网格在 scale=8 时应有大量 lineTo（网格线）
  const lineTos = ctx.calls.filter((c) => c[0] === 'lineTo').length;
  assert.ok(lineTos > 100, `lineTo 数量 ${lineTos} 偏少`);
});

test('drawScene 低缩放、关闭网格与空图幅均安全', async () => {
  const r = await runSample();
  const ctx1 = recordingCtx();
  drawScene(ctx1, {
    result: r, sheetIndex: 1, cam: fitCamera(createCamera(), 900, 700, 1024, 1024),
    width: 900, height: 700,
    opts: { contour: true, padding: false, grid: false },
    selectedId: null, hoverId: 'inst-hall-04',
  });
  assert.ok(ctx1.calls.length > 10);

  const ctx2 = recordingCtx();
  drawScene(ctx2, {
    result: r, sheetIndex: 99, cam: createCamera(), width: 800, height: 600,
    opts: {}, selectedId: null, hoverId: null,
  });
  assert.ok(ctx2.calls.some((c) => c[0] === 'fillText')); // 空图幅提示
});
