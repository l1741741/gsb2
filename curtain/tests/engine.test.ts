import test from 'node:test';
import assert from 'node:assert/strict';
import { ClothEngine } from '../src/engine.ts';
import { StabilityError } from '../src/events.ts';
import { buildBreakChain, buildShortCurtain } from '../src/scene.ts';

function roundedPositions(engine: ClothEngine, digits = 9): Array<[number, number]> {
  return engine.snapshot().positions.map((point) => [
    Number(point.x.toFixed(digits)),
    Number(point.y.toFixed(digits)),
  ]);
}

test('重力下挂帘快速收敛到稳定悬挂：挂点不动，自由结点只小幅下垂', () => {
  const spec = buildShortCurtain({
    columns: 4,
    rows: 3,
    spacingX: 12,
    spacingY: 14,
    origin: { x: 40, y: 20 },
    hangerId: 'rack',
  });
  const engine = new ClothEngine(spec);
  const fixed = new Set(spec.pins.map((pin) => pin.nodeId));
  for (let step = 0; step < 240; step += 1) engine.advanceStep((step + 1) * spec.solver.fixedDt);

  // 挂点严格保持在初始位置。
  for (const nodeId of fixed) {
    assert.deepEqual(engine.nodePosition(nodeId), spec.nodes[nodeId]);
  }
  // 自由结点下垂但位移有限（约束拉住，不会无限坠落）。
  for (let nodeId = 0; nodeId < spec.nodes.length; nodeId += 1) {
    if (fixed.has(nodeId)) continue;
    const dx = engine.nodePosition(nodeId).x - spec.nodes[nodeId]!.x;
    const dy = engine.nodePosition(nodeId).y - spec.nodes[nodeId]!.y;
    assert.ok(Math.abs(dx) < spec.solver.shallowPenetrationLimit + 4);
    assert.ok(dy >= 0 && dy < 6, `结点 ${nodeId} 下垂 ${dy}px`);
  }

  // 再跑一段到充分松弛，单步位移趋零（Verlet 有小幅持续余震，故按单步度量）。
  for (let step = 0; step < 120; step += 1) engine.advanceStep((engine.step + 1) * spec.solver.fixedDt);
  const settled = engine.snapshot().positions.map((point) => ({ ...point }));
  engine.advanceStep((engine.step + 1) * spec.solver.fixedDt);
  engine.snapshot().positions.forEach((point, nodeId) => {
    assert.ok(Math.hypot(point.x - settled[nodeId]!.x, point.y - settled[nodeId]!.y) < 1e-2);
  });
});

test('松开挂点后该结点从静止开始下落', () => {
  const spec = buildShortCurtain({
    columns: 3,
    rows: 2,
    spacingX: 10,
    spacingY: 10,
    origin: { x: 20, y: 20 },
    hangerId: 'rack',
  });
  const engine = new ClothEngine(spec);
  const releasedNode = 2;
  engine.releasePin(releasedNode);
  const startY = engine.nodePosition(releasedNode).y;
  for (let step = 0; step < 60; step += 1) engine.advanceStep((step + 1) * spec.solver.fixedDt);
  assert.ok(engine.nodePosition(releasedNode).y > startY);
  // 另一端挂点仍固定。
  assert.deepEqual(engine.nodePosition(0), spec.nodes[0]);
  assert.ok(engine.isPinReleased(releasedNode));
});

test('重复松开同一挂点是幂等空操作', () => {
  const spec = buildBreakChain({
    segments: 1,
    linkLength: 20,
    origin: { x: 0, y: 0 },
    leftHangerId: 'L',
    rightHangerId: 'R',
    stretchLimit: 1.5,
    breakAfter: 0.1,
  });
  const engine = new ClothEngine(spec);
  engine.releasePin(0);
  engine.releasePin(0);
  assert.deepEqual(engine.snapshot().releasedPins, [0]);
});

test('连接过载达到持续时间后断裂，且每条只断一次', () => {
  const dt = 1 / 240;
  const holdSteps = 24;
  const spec = buildBreakChain({
    segments: 1,
    linkLength: 24,
    origin: { x: 100, y: 100 },
    leftHangerId: 'L',
    rightHangerId: 'R',
    stretchLimit: 1.15,
    breakAfter: holdSteps * dt,
  });
  spec.hangers[0]!.keyframes = [
    { time: 0, pos: { x: 100, y: 100 } },
    { time: 0.1, pos: { x: 80, y: 100 } },
    { time: 3, pos: { x: 80, y: 100 } },
  ];
  const engine = new ClothEngine(spec);

  // 先探测首个过载步；断裂应恰好发生在它之后 holdSteps 步。
  let firstOverstep = 0;
  for (let step = 0; step < holdSteps; step += 1) {
    engine.advanceStep((step + 1) * dt);
    const runtime = engine.linkRuntime('chain-0');
    assert.ok(runtime);
    if (firstOverstep === 0 && runtime.stretch >= 1.15) firstOverstep = step + 1;
  }
  assert.ok(firstOverstep > 0, '前置条件：链条应已进入过载');

  // 到达断裂前一步：台账仍为空。
  while (engine.step < firstOverstep + holdSteps - 1) {
    engine.advanceStep((engine.step + 1) * dt);
  }
  assert.equal(engine.snapshot().breakEvents.length, 0);

  // 再推进一步即断裂，事件时刻与步序号对齐到固定步网格。
  engine.advanceStep((engine.step + 1) * dt);
  const event = engine.snapshot().breakEvents[0];
  assert.ok(event);
  assert.equal(event.linkId, 'chain-0');
  assert.equal(event.step, firstOverstep + holdSteps);
  assert.ok(Math.abs(event.time - (firstOverstep + holdSteps) * dt) < 1e-12);
  assert.ok(event.stretch >= 1.15);

  // 继续运行很久也不会出现第二条同连接事件。
  for (let step = 0; step < 400; step += 1) engine.advanceStep((engine.step + 1) * dt);
  const ids = engine.snapshot().breakEvents.map((entry) => entry.linkId);
  assert.deepEqual(ids, ['chain-0']);
});

test('过载时间不足时不断裂，恢复后计时清零', () => {
  const dt = 1 / 240;
  const spec = buildBreakChain({
    segments: 1,
    linkLength: 24,
    origin: { x: 100, y: 100 },
    leftHangerId: 'L',
    rightHangerId: 'R',
    stretchLimit: 1.15,
    breakAfter: 0.5,
  });
  spec.hangers[0]!.keyframes = [
    { time: 0, pos: { x: 100, y: 100 } },
    { time: 0.05, pos: { x: 88, y: 100 } },
    { time: 0.2, pos: { x: 88, y: 100 } },
    // 松回原长方向，过载计时应清零。
    { time: 0.3, pos: { x: 100, y: 100 } },
    { time: 2, pos: { x: 100, y: 100 } },
  ];
  const engine = new ClothEngine(spec);
  for (let step = 0; step < Math.round(2 / dt); step += 1) engine.advanceStep((step + 1) * dt);
  assert.equal(engine.snapshot().breakEvents.length, 0);
});

test('高速挂架扫掠穿箱时报告时刻与障碍，而不是产生飞散坐标', () => {
  const spec = buildShortCurtain({
    columns: 4,
    rows: 3,
    spacingX: 14,
    spacingY: 14,
    origin: { x: 60, y: 60 },
    hangerId: 'rack',
    stretchLimit: 3,
    breakAfter: 10,
    obstacles: [{ id: 'crate', kind: 'rect', x: 120, y: 20, width: 70, height: 200 }],
    solver: { maxTravelPerStep: 120 },
  });
  spec.hangers[0]!.keyframes = [
    { time: 0, pos: { x: 60, y: 60 } },
    { time: 0.05, pos: { x: 260, y: 60 } },
  ];
  const engine = new ClothEngine(spec);
  let error: unknown = null;
  try {
    for (let step = 0; step < 60; step += 1) engine.advanceStep((step + 1) * spec.solver.fixedDt);
  } catch (caught) {
    error = caught;
  }
  assert.ok(error instanceof StabilityError);
  assert.equal(error.obstacleId, 'crate');
  assert.ok(error.time > 0);
  // 出错时所有已产生坐标仍是有限数。
  assert.ok(engine.snapshot().positions.every((point) => Number.isFinite(point.x) && Number.isFinite(point.y)));
});

test('同一引擎实例逐位复现：两次独立运行结果相同', () => {
  const spec = buildShortCurtain({
    columns: 5,
    rows: 4,
    spacingX: 12,
    spacingY: 12,
    origin: { x: 30, y: 20 },
    hangerId: 'rack',
    wind: [{ start: 0.2, end: 1.5, base: { x: 70, y: 0 }, gustAmplitude: 30, gustFrequency: 1.5 }],
  });
  spec.hangers[0]!.keyframes = [
    { time: 0, pos: { x: 30, y: 20 } },
    { time: 1, pos: { x: 120, y: 30 } },
    { time: 2, pos: { x: 60, y: 24 } },
  ];
  const run = () => {
    const engine = new ClothEngine(spec);
    for (let step = 0; step < 400; step += 1) engine.advanceStep((step + 1) * spec.solver.fixedDt);
    return roundedPositions(engine);
  };
  assert.deepEqual(run(), run());
});
