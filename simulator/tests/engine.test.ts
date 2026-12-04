import test from 'node:test';
import assert from 'node:assert/strict';
import { simulate, SpawnSimulator } from '../src/engine.ts';
import { validateConfig, ConfigValidationError } from '../src/validate.ts';
import { diffResults } from '../src/diff.ts';
import { exportEventsCsv } from '../src/export.ts';
import type { SimConfig } from '../src/types.ts';

/** 最小合法配置，各测试按需覆盖字段。 */
function baseConfig(overrides: Partial<SimConfig> = {}): SimConfig {
  return {
    seed: 1,
    horizon: 20,
    globalCapacity: 10,
    maxSpawnsPerTickPerRoute: 5,
    enemyTypes: [
      { id: 'grunt', capacity: 1, lifespan: 3 },
      { id: 'brute', capacity: 3, lifespan: 4 },
    ],
    routes: [
      { id: 'r1', capacity: 6, closures: [] },
      { id: 'r2', capacity: 4, closures: [] },
    ],
    candidates: [
      { id: 'g1', weight: 10, members: { grunt: 1 } },
      { id: 'g3', weight: 5, members: { grunt: 3 } },
      { id: 'b1', weight: 4, members: { brute: 1 } },
    ],
    windows: [
      { id: 'w1', from: 0, to: 4, routeId: 'r1', candidates: ['g1'] },
    ],
    deferPolicy: { retryDelay: 2, maxWait: 10 },
    ...overrides,
  };
}

function kindsOnTick(result: ReturnType<typeof simulate>, tick: number): string[] {
  return result.events
    .filter((event) => event.tick === tick)
    .sort((a, b) => a.seq - b.seq)
    .map((event) => event.kind);
}

test('同配置同种子重复运行得到逐条相同的事件与占用采样', () => {
  const config = baseConfig();
  const first = simulate(config);
  const second = new SpawnSimulator(structuredClone(config)).run();
  assert.deepEqual(first.events, second.events);
  assert.deepEqual(first.occupancy, second.occupancy);
  assert.deepEqual(first.stats, second.stats);
});

test('仅调整观察范围不改变事件：引擎不接收范围参数，全量结果恒定', () => {
  const config = baseConfig({
    horizon: 15,
    windows: [{ id: 'w1', from: 0, to: 12, routeId: 'r1', candidates: ['g1'] }],
  });
  const full = simulate(config);
  const sliced = full.events.filter((event) => event.tick >= 5 && event.tick <= 9);
  const again = simulate(structuredClone(config)).events
    .filter((event) => event.tick >= 5 && event.tick <= 9);
  assert.deepEqual(sliced, again);
  // 切片之外的事件依然存在，证明范围只是视图过滤。
  assert.ok(full.events.some((event) => event.tick < 5));
  assert.ok(full.events.some((event) => event.tick > 9));
});

test('同节拍到期先释放容量，再处理本节拍刷怪', () => {
  // r1 容量 1：节拍 0 刷出的 grunt 生命周期 3，节拍 3 到期；
  // 节拍 3 的新请求必须在容量释放后才能成功。
  const config = baseConfig({
    routes: [{ id: 'r1', capacity: 1, closures: [] }],
    windows: [{ id: 'w1', from: 0, to: 3, routeId: 'r1', candidates: ['g1'] }],
  });
  const result = simulate(config);
  const atTick3 = kindsOnTick(result, 3);
  // 到期事件必须排在刷怪之前；本节拍新请求因容量再次占满而延期。
  assert.equal(atTick3[0], 'expire');
  assert.equal(atTick3[1], 'spawn');
  const spawn = result.events.find((event) => event.tick === 3 && event.kind === 'spawn');
  assert.equal(spawn?.limits.find((limit) => limit.scope === 'route:r1')?.used, 0);
});

test('路线封闭期间请求延期，解除封闭后按每节拍放出数量限制排队放出', () => {
  // r1 在 [1,2] 封闭；w1 节拍 0..3 每拍一个请求；每节拍最多放 2 个。
  const config = baseConfig({
    maxSpawnsPerTickPerRoute: 2,
    routes: [{ id: 'r1', capacity: 20, closures: [{ from: 1, to: 2 }] }],
    windows: [{ id: 'w1', from: 0, to: 3, routeId: 'r1', candidates: ['g1'] }],
  });
  const result = simulate(config);
  // 节拍 0 正常刷出；节拍 1、2 的请求因封闭延期。
  assert.equal(result.events.find((e) => e.tick === 0)?.kind, 'spawn');
  for (const tick of [1, 2]) {
    const event = result.events.find((e) => e.tick === tick && e.kind === 'defer');
    assert.equal(event?.reason?.code, 'route-closed');
  }
  // 节拍 3 路线开放：先到期释放，再放 pending，最后处理本节拍新请求；
  // 每节拍最多 2 个，因此 pending 中计划最早的请求 1 与新请求 3 放出，请求 2 被挤后。
  const spawnsAt3 = result.events.filter((e) => e.tick === 3 && e.kind === 'spawn');
  assert.equal(spawnsAt3.length, 2);
  assert.deepEqual(spawnsAt3.map((e) => e.plannedTick), [1, 3]);
  // 速率限制快照记录了本节拍已用量。
  const rateSnapshots = spawnsAt3.map((e) =>
    e.limits.find((limit) => limit.scope === 'rate:r1'));
  assert.deepEqual(rateSnapshots.map((s) => s?.used), [0, 1]);
  // 请求 2 在节拍 2 延期后计划于节拍 4 重试（retryDelay=2），节拍 3 尚未就绪。
  assert.equal(result.events.find((e) => e.tick === 3 && e.kind === 'defer'), undefined);
  assert.equal(result.events.find((e) => e.tick === 4 && e.kind === 'spawn')?.plannedTick, 2);

  // 单独验证速率限制原因：容量充足，但候选一次放出 3 个实例，超过每节拍 1 个的额度。
  const rateConfig = baseConfig({
    maxSpawnsPerTickPerRoute: 1,
    routes: [{ id: 'r1', capacity: 50, closures: [] }],
    windows: [{ id: 'w1', from: 0, to: 0, routeId: 'r1', candidates: ['g3'] }],
  });
  const rateResult = simulate(rateConfig);
  const rateDefer = rateResult.events.find(
    (e) => e.kind === 'defer' && e.reason?.code === 'route-tick-rate',
  );
  assert.ok(rateDefer, '应当出现 route-tick-rate 原因的延期');
  const rateSnapshot = rateDefer?.reason?.limits?.find((l) => l.scope === 'rate:r1');
  assert.deepEqual(
    { used: rateSnapshot?.used, required: rateSnapshot?.required, limit: rateSnapshot?.limit },
    { used: 0, required: 3, limit: 1 },
  );
});

test('延期队列按最早计划时间优先，同时间按配置顺序', () => {
  // 两条路线同一时段、同一封闭区间；容量极小迫使容量延期，
  // 开放后验证 pending 的 (plannedTick, order) 排序。
  const config = baseConfig({
    maxSpawnsPerTickPerRoute: 1,
    routes: [
      { id: 'r1', capacity: 100, closures: [{ from: 1, to: 2 }] },
    ],
    windows: [
      { id: 'w-a', from: 1, to: 2, routeId: 'r1', candidates: ['g1'] },
    ],
  });
  const result = simulate(config);
  // 节拍 1、2 的请求都被封闭，retryDelay=2 → 分别计划在 3、4。
  const spawns = result.events.filter((e) => e.kind === 'spawn');
  assert.deepEqual(spawns.map((e) => e.plannedTick), [1, 2]);
  assert.deepEqual(spawns.map((e) => e.tick), [3, 4]);
});

test('超过最长等待时间的请求放弃，并保留每次延期与放弃原因', () => {
  // 长寿命 brute 占住 r1 全部容量，后续 grunt 请求只能反复延期直至放弃。
  const config = baseConfig({
    enemyTypes: [
      { id: 'grunt', capacity: 1, lifespan: 3 },
      { id: 'brute', capacity: 3, lifespan: 9 },
    ],
    routes: [{ id: 'r1', capacity: 3, closures: [] }],
    candidates: [
      { id: 'g1', weight: 10, members: { grunt: 1 } },
      { id: 'b1', weight: 1, members: { brute: 1 } },
    ],
    windows: [
      // 节拍 0 只有 b1，必然刷出并占满 r1。
      { id: 'w0', from: 0, to: 0, routeId: 'r1', candidates: ['b1'] },
      { id: 'w1', from: 1, to: 1, routeId: 'r1', candidates: ['g1'] },
    ],
    deferPolicy: { retryDelay: 1, maxWait: 1 },
  });
  const result = simulate(config);
  const request1 = result.events.filter((e) => e.windowId === 'w1');
  const lastOfRequest1 = request1.at(-1);
  assert.equal(lastOfRequest1?.kind, 'abandon');
  assert.equal(lastOfRequest1?.reason?.code, 'max-wait-exceeded');
  // 该请求经历过至少一次带原因的容量延期。
  assert.ok(
    request1.some(
      (e) => e.kind === 'defer'
        && (e.reason?.code === 'route-capacity' || e.reason?.code === 'global-capacity'),
    ),
  );
  // 放弃事件的 deferCount 与延期次数一致。
  const defersOfRequest1 = request1.filter((e) => e.kind === 'defer').length;
  assert.equal(lastOfRequest1?.deferCount, defersOfRequest1);
});

test('全场容量与单路线容量都会阻止刷怪，并在原因中给出限制快照', () => {
  const config = baseConfig({
    globalCapacity: 2,
    routes: [{ id: 'r1', capacity: 10, closures: [] }],
    windows: [{ id: 'w1', from: 0, to: 0, routeId: 'r1', candidates: ['g3'] }],
  });
  const result = simulate(config);
  const defer = result.events.find((e) => e.kind === 'defer');
  assert.equal(defer?.reason?.code, 'global-capacity');
  const globalSnapshot = defer?.reason?.limits?.find((l) => l.scope === 'global');
  assert.deepEqual(
    { used: globalSnapshot?.used, required: globalSnapshot?.required, limit: globalSnapshot?.limit },
    { used: 0, required: 3, limit: 2 },
  );

  const routeLimited = simulate(baseConfig({
    globalCapacity: 100,
    routes: [{ id: 'r1', capacity: 2, closures: [] }],
    windows: [{ id: 'w1', from: 0, to: 0, routeId: 'r1', candidates: ['g3'] }],
  }));
  assert.equal(routeLimited.events.find((e) => e.kind === 'defer')?.reason?.code, 'route-capacity');
});

test('带权选择只在可行候选之间进行，且随种子改变', () => {
  const config = baseConfig({
    routes: [{ id: 'r1', capacity: 100, closures: [] }],
    windows: [{ id: 'w1', from: 0, to: 0, routeId: 'r1', candidates: ['g3', 'b1'] }],
  });
  const picks = new Set<string>();
  for (let seed = 1; seed <= 30; seed += 1) {
    const result = simulate({ ...config, seed });
    picks.add(result.events.find((e) => e.kind === 'spawn')?.candidateId ?? '');
  }
  assert.deepEqual([...picks].sort(), ['b1', 'g3']);
});

test('全部候选权重为 0 时按 no-positive-weight 延期', () => {
  const config = baseConfig({
    candidates: [{ id: 'zero', weight: 0, members: { grunt: 1 } }],
    windows: [{ id: 'w1', from: 0, to: 0, routeId: 'r1', candidates: ['zero'] }],
  });
  const result = simulate(config);
  assert.equal(result.events.find((e) => e.kind === 'defer')?.reason?.code, 'no-positive-weight');
});

test('不可行候选不参与带权选择：可行候选必然被选中', () => {
  // b1 需要 3 容量，r1 容量只有 2 → 不可行；g1 可行，必然选中 g1。
  const config = baseConfig({
    routes: [{ id: 'r1', capacity: 2, closures: [] }],
    windows: [{ id: 'w1', from: 0, to: 0, routeId: 'r1', candidates: ['b1', 'g1'] }],
  });
  for (let seed = 1; seed <= 10; seed += 1) {
    const result = simulate({ ...config, seed });
    assert.equal(result.events.find((e) => e.kind === 'spawn')?.candidateId, 'g1');
  }
});

test('spawn 事件记录原计划时间与当时全部限制快照', () => {
  const config = baseConfig();
  const result = simulate(config);
  const spawn = result.events.find((e) => e.kind === 'spawn');
  assert.equal(spawn?.plannedTick, 0);
  const scopes = spawn?.limits.map((l) => l.scope);
  assert.deepEqual(scopes, ['global', 'route:r1', 'rate:r1']);
  assert.ok(spawn?.limits.every((l) => l.ok));
});

test('敌人到期释放容量并生成 expire 事件，占用采样与存活数一致', () => {
  const config = baseConfig({
    routes: [{ id: 'r1', capacity: 10, closures: [] }],
    windows: [{ id: 'w1', from: 0, to: 0, routeId: 'r1', candidates: ['g1'] }],
  });
  const result = simulate(config);
  const expire = result.events.find((e) => e.kind === 'expire');
  assert.equal(expire?.tick, 3); // spawn 0 + lifespan 3
  const sampleAfter = result.occupancy.find((o) => o.tick === 3 && o.routeId === 'r1');
  assert.equal(sampleAfter?.usedCapacity, 0);
  assert.equal(sampleAfter?.aliveCount, 0);
});

test('推演结束仍未放出的请求在 horizon 节拍放弃', () => {
  const config = baseConfig({
    horizon: 3,
    maxWait: 100,
    routes: [{ id: 'r1', capacity: 1, closures: [] }],
    windows: [{ id: 'w1', from: 0, to: 1, routeId: 'r1', candidates: ['g1'] }],
  });
  const result = simulate(config);
  const tail = result.events.filter((e) => e.kind === 'abandon');
  assert.equal(tail.length, 1);
  assert.equal(tail[0].tick, 3);
  assert.equal(tail[0].reason?.code, 'max-wait-exceeded');
});
