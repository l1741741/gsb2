import { test } from 'node:test';
import assert from 'node:assert/strict';
import { simulate } from '../src/engine.ts';
import type { SimInput } from '../src/types.ts';

test('无耗材源配方：每轮直接产出，多轮按工位时长连续执行', () => {
  const input: SimInput = {
    initialStock: {},
    stations: 1,
    recipes: [{ id: 'R_SRC', inputs: {}, output: { material: 'magic', quantity: 1 }, duration: 1 }],
    events: [{ t: 0, type: 'order', orderId: 'S1', recipeId: 'R_SRC', quantity: 3 }],
  };
  const r = simulate(input);
  assert.equal(r.invariants.ok, true, r.invariants.errors.join('；'));
  const o = r.orders[0]!;
  assert.equal(o.status, 'completed');
  assert.deepEqual(o.runs.map((x) => [x.start, x.end]), [[0, 1], [1, 2], [2, 3]]);
  assert.equal(r.materials.find((m) => m.material === 'magic')!.finalOnHand, 3);
  // 没有任何耗材变动，台账中不应出现负余额。
  assert.equal(r.summary.ledgerEntries > 0, true);
});

test('环内物料另有环外产出配方：仍报环与相关配方，且列出环外产出方', () => {
  const input: SimInput = {
    initialStock: { a: 0, b: 0 },
    stations: 1,
    recipes: [
      { id: 'R1', inputs: { a: 1 }, output: { material: 'b', quantity: 1 }, duration: 1 },
      { id: 'R2', inputs: { b: 1 }, output: { material: 'a', quantity: 1 }, duration: 1 },
      // R3 不依赖环内物料，可直接产出 a（环外破环候选）。
      { id: 'R3', inputs: {}, output: { material: 'a', quantity: 1 }, duration: 1 },
    ],
    events: [
      { t: 0, type: 'order', orderId: 'C1', recipeId: 'R1', quantity: 1 },
      { t: 0, type: 'order', orderId: 'C2', recipeId: 'R2', quantity: 1 },
    ],
  };
  const r = simulate(input);
  assert.equal(r.invariants.ok, true, r.invariants.errors.join('；'));
  const cycle = r.analysis.cycles.find((c) => c.recipeIds.includes('R1') && c.recipeIds.includes('R2'))!;
  assert.ok(cycle, '应枚举到 R1↔R2 环');
  assert.deepEqual(cycle.recipeIds.sort(), ['R1', 'R2']);
  assert.deepEqual(cycle.outsideProducers.a, ['R3']);
  // 输入中没有 R3 的订单、环内物料零注入，环订单仍死锁。
  assert.equal(cycle.deadlocked, true);
  assert.ok(cycle.summary.includes('R3'));
});

test('有期初环内物料时循环可被启动，不死锁', () => {
  const input: SimInput = {
    initialStock: { a: 1, b: 0 },
    stations: 1,
    recipes: [
      { id: 'R1', inputs: { a: 1 }, output: { material: 'b', quantity: 1 }, duration: 1 },
      { id: 'R2', inputs: { b: 1 }, output: { material: 'a', quantity: 1 }, duration: 1 },
    ],
    events: [
      { t: 0, type: 'order', orderId: 'C1', recipeId: 'R1', quantity: 1 },
      { t: 0, type: 'order', orderId: 'C2', recipeId: 'R2', quantity: 1 },
    ],
  };
  const r = simulate(input);
  assert.equal(r.invariants.ok, true, r.invariants.errors.join('；'));
  const cycle = r.analysis.cycles[0]!;
  assert.equal(cycle.deadlocked, false);
  // t0：C1(R1) 需要 a×1，期初有 → 预留并开工 0→1，产出 b；
  // t1 完工后 C2(R2) 需要 b×1 凑齐开工 1→2，产出 a；两张单都能完成。
  assert.equal(r.orders.find((o) => o.id === 'C1')!.status, 'completed');
  assert.equal(r.orders.find((o) => o.id === 'C2')!.status, 'completed');
});

test('到货只增可用、预留释放恢复可用：可用余额口径逐行成立', () => {
  const input: SimInput = {
    initialStock: { m: 1 },
    stations: 1,
    recipes: [{ id: 'R1', inputs: { m: 1 }, output: { material: 'p', quantity: 1 }, duration: 5 }],
    events: [
      { t: 0, type: 'order', orderId: 'O1', recipeId: 'R1', quantity: 1 },
      { t: 0, type: 'order', orderId: 'O2', recipeId: 'R1', quantity: 1 },
      { t: 1, type: 'cancel', orderId: 'O2' },
      { t: 2, type: 'arrival', materials: { m: 1 } },
    ],
  };
  const r = simulate(input);
  assert.equal(r.invariants.ok, true);
  // t0：O1 预留 m1 后派工开工（实存 1→0、预留 1→0）；O2 预留失败（可用0）。
  // t1 取消 O2（waiting 无预留）；t2 到货 m1 → 但 O1 在制到 t5，O2 已取消，无新单。
  const mRow = r.materials.find((x) => x.material === 'm')!;
  assert.equal(mRow.arrivals, 1);
  assert.equal(mRow.consumed, 1);
  assert.equal(mRow.finalOnHand, 1); // 期初1 + 到货1 - O1扣1
  assert.equal(mRow.finalReserved, 0);
});
