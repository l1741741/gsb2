import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { simulate } from '../src/engine.ts';
import type { SimInput, SimulationReport } from '../src/types.ts';

const sampleDir = fileURLToPath(new URL('../samples/', import.meta.url));

function loadSample(name: string): SimInput {
  return JSON.parse(readFileSync(`${sampleDir}${name}`, 'utf8')) as SimInput;
}

function runSample(name: string): SimulationReport {
  const report = simulate(loadSample(name));
  assert.equal(report.invariants.ok, true, `${name} 不变量失败：\n${report.invariants.errors.join('\n')}`);
  return report;
}

function order(report: SimulationReport, id: string) {
  const o = report.orders.find((x) => x.id === id);
  assert.ok(o, `订单 ${id} 应存在`);
  return o;
}

test('主小样 workshop-two-stations：全部不变量通过且终态分布正确', () => {
  const r = runSample('workshop-two-stations.json');
  assert.equal(r.stationCount, 2);
  assert.equal(r.summary.ordersTotal, 6);
  assert.equal(r.summary.ordersCompleted, 4); // O1、O2、O5、O8
  assert.equal(r.summary.ordersCancelled, 1); // O4
  assert.equal(r.summary.ordersBlocked, 1); // O6
  assert.equal(r.terminalTime, 12);
});

test('主小样：S1 四连轮首尾相接，S2 被 O8 长单独占 0→10', () => {
  const r = runSample('workshop-two-stations.json');
  const s1 = r.stations.find((s) => s.id === 'S1')!;
  const s2 = r.stations.find((s) => s.id === 'S2')!;
  assert.deepEqual(
    s1.runs.map((x) => `${x.orderId}#${x.round}:${x.start}-${x.end}`),
    ['O1#1:0-2', 'O1#2:2-4', 'O2#1:4-8', 'O5#1:8-12'],
  );
  assert.deepEqual(s2.runs.map((x) => `${x.orderId}#${x.round}:${x.start}-${x.end}`), ['O8#1:0-10']);
  assert.equal(s1.busySeconds, 12);
  assert.equal(s2.busySeconds, 10);

  // 相邻轮次无缝衔接，且无重叠（invariants 已查，这里固定叙事）。
  for (let i = 1; i < s1.runs.length; i++) assert.equal(s1.runs[i].start, s1.runs[i - 1].end);
});

test('主小样 t=8 同秒链：完工→取消退料→到货→O5 预留→O6 争料落败→O5 立即上 S1', () => {
  const r = runSample('workshop-two-stations.json');
  const at8 = r.ledger.filter((e) => e.t === 8);
  const seqOf = (pred: (e: (typeof at8)[number]) => boolean): number => {
    const e = at8.find(pred);
    assert.ok(e, `t=8 账行应存在：${pred.toString()}`);
    return e!.seq;
  };

  const completeO2 = seqOf((e) => e.kind === 'production-complete' && e.orderId === 'O2');
  const cancelReqO4 = seqOf((e) => e.kind === 'order-cancel-requested' && e.orderId === 'O4');
  const releaseO4 = seqOf((e) => e.kind === 'reservation-released' && e.orderId === 'O4');
  const cancelDoneO4 = seqOf((e) => e.kind === 'order-cancelled' && e.orderId === 'O4');
  const arrivalNail = seqOf((e) => e.kind === 'arrival');
  const reserveO5 = seqOf((e) => e.kind === 'reservation-created' && e.orderId === 'O5');
  const blockedO6Contention = seqOf(
    (e) => e.kind === 'reservation-blocked' && e.orderId === 'O6' && (e.detail as Record<string, unknown>)?.contentionWinnerId === 'O5',
  );
  const startO5 = seqOf((e) => e.kind === 'production-start' && e.orderId === 'O5');

  // 严格的因果先后：每一步都有台账序号证明。
  assert.ok(completeO2 < cancelReqO4, '上游完工必须先于取消处理');
  assert.ok(cancelReqO4 < releaseO4, '取消请求先于预留退回账');
  assert.ok(releaseO4 < cancelDoneO4, '预留退回先于取消生效账');
  assert.ok(cancelDoneO4 < arrivalNail, '取消退料先于到货（按输入数组顺序）');
  assert.ok(arrivalNail < reserveO5, '到货后才凑齐 O5 整套');
  assert.ok(reserveO5 < blockedO6Contention, 'O5 先预留，O6 随后评估争料落败');
  assert.ok(blockedO6Contention < startO5, '重评全部结束后 P3 才派工');

  // O5 正是在 O2 完工释放的 S1 上、t=8 当秒开工。
  const o5 = order(r, 'O5');
  assert.deepEqual(o5.runs.map((x) => [x.stationId, x.start, x.end]), [['S1', 8, 12]]);
  const startEntry = r.ledger.find((e) => e.seq === startO5)!;
  assert.equal(startEntry.stationId, 'S1');
});

test('主小样：O4 等待中预留 plank×2 被取消并全额退回，从未开工', () => {
  const r = runSample('workshop-two-stations.json');
  const o4 = order(r, 'O4');
  assert.equal(o4.status, 'cancelled');
  assert.equal(o4.runs.length, 0);
  assert.equal(o4.cancelledAt, 8);
  const release = r.ledger.find((e) => e.kind === 'reservation-released' && e.orderId === 'O4')!;
  const plankDelta = release.deltas!.find((d) => d.material === 'plank')!;
  assert.deepEqual(plankDelta, { material: 'plank', onHandDelta: 0, reservedDelta: -2 });
  // 退回后该行快照 plank 预留回到 0（O5 尚未预留时）。
  assert.equal(release.balances.plank.reserved, 0);
  assert.ok(o4.reason.includes('预留已全额退回'));
});

test('主小样：O6 反查结论包含缺料明细与争料对手 O5，且从未开始', () => {
  const r = runSample('workshop-two-stations.json');
  const o6 = order(r, 'O6');
  assert.equal(o6.status, 'waiting');
  assert.equal(o6.runs.length, 0);
  assert.equal(o6.firstStartAt, undefined);
  assert.equal(o6.contentionWinnerId, 'O5');
  assert.ok(o6.reason.includes('plank'));
  assert.ok(o6.reason.includes('缺 1'));
  assert.ok(o6.reason.includes('gear'));
  assert.ok(o6.reason.includes('nail'));
  assert.ok(o6.reason.includes('O5'));
  // 缺料表与期末物料账一致：plank 期末实存 1（O5 开工扣 2 后余 1）。
  const plank = r.materials.find((m) => m.material === 'plank')!;
  assert.equal(plank.finalOnHand, 1);
  assert.equal(plank.produced, 4); // O1 两轮各产 2
  assert.equal(plank.consumed, 3); // O2 扣 1 + O5 扣 2
  assert.equal(plank.reservedReleased, 2); // O4 取消退回
  assert.equal(plank.finalReserved, 0);
  // 每张物料期末都无预留、无负数。
  for (const m of r.materials) {
    assert.ok(m.finalOnHand >= 0, `${m.material} 实存为负`);
    assert.equal(m.finalReserved, 0, `${m.material} 期末不应残留预留`);
    assert.equal(m.finalAvailable, m.finalOnHand);
  }
  // 关键成品入库核对。
  assert.equal(r.materials.find((m) => m.material === 'bench')!.finalOnHand, 1);
  assert.equal(r.materials.find((m) => m.material === 'gear')!.finalOnHand, 0);
  assert.equal(r.materials.find((m) => m.material === 'nail')!.finalOnHand, 0);
  assert.equal(r.materials.find((m) => m.material === 'frame')!.finalOnHand, 1);
  assert.equal(r.materials.find((m) => m.material === 'crate')!.finalOnHand, 0); // O4 取消未生产
});

test('死锁小样：识别 R_A↔R_B 循环并给出输入中的配方编号，环外 D3 正常完成', () => {
  const r = runSample('deadlock-cycle.json');
  assert.equal(r.summary.deadlockedCycleCount, 1);
  const cycle = r.analysis.deadlockedCycles[0]!;
  assert.deepEqual(cycle.recipeIds.sort(), ['R_A', 'R_B']);
  assert.equal(cycle.deadlocked, true);
  assert.ok(cycle.summary.includes('R_A') && cycle.summary.includes('R_B'));
  assert.deepEqual(cycle.affectedOrderIds.sort(), ['D1', 'D2']);
  // D1/D2 从未开始；D3 两轮正常。
  assert.equal(order(r, 'D1').status, 'waiting');
  assert.equal(order(r, 'D2').status, 'waiting');
  const d3 = order(r, 'D3');
  assert.equal(d3.status, 'completed');
  assert.deepEqual(d3.runs.map((x) => [x.start, x.end]), [[0, 1], [1, 2]]);
  // 环内物料始终为 0，没有任何负账。
  assert.equal(r.materials.find((m) => m.material === 'mat_A')!.finalOnHand, 0);
  assert.equal(r.materials.find((m) => m.material === 'mat_B')!.finalOnHand, 0);
});

test('取消规则小样：C1 在制取消只做第1轮；C2 排队预留取消退回', () => {
  const r = runSample('cancel-midrun.json');
  const c1 = order(r, 'C1');
  assert.equal(c1.status, 'cancelled');
  assert.equal(c1.runs.length, 1);
  assert.deepEqual(c1.runs[0]!.start, 0);
  assert.deepEqual(c1.runs[0]!.end, 3);
  assert.equal(r.materials.find((m) => m.material === 'part')!.finalOnHand, 1);

  const c2 = order(r, 'C2');
  assert.equal(c2.status, 'cancelled');
  assert.equal(c2.runs.length, 0);
  const release = r.ledger.find((e) => e.kind === 'reservation-released' && e.orderId === 'C2')!;
  const changes = Object.fromEntries(release.deltas!.map((d) => [d.material, d.reservedDelta]));
  assert.deepEqual(changes, { steel: -1, bolt: -2 });

  const steel = r.materials.find((m) => m.material === 'steel')!;
  const bolt = r.materials.find((m) => m.material === 'bolt')!;
  assert.equal(steel.finalOnHand, 2); // 期初3 - C1扣1（C2 退回未扣）
  assert.equal(bolt.finalOnHand, 4); // 期初6 - C1扣2
  assert.equal(steel.reservedReleased, 1);
  assert.equal(bolt.reservedReleased, 2);
});
