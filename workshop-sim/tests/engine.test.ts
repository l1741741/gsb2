import { test } from 'node:test';
import assert from 'node:assert/strict';
import { simulate, validateSimInput, SimValidationError } from '../src/engine.ts';
import type { SimInput } from '../src/types.ts';

/** 构造最小可推演输入的便捷函数（测试通常会整体覆盖各字段）。 */
function makeInput(overrides: Partial<SimInput> = {}): SimInput {
  return {
    initialStock: { wood: 10 },
    stations: 1,
    recipes: [
      { id: 'R_WOOD', name: '木板', inputs: { wood: 1 }, output: { material: 'plank', quantity: 1 }, duration: 2 },
    ],
    events: [
      { t: 0, type: 'order', orderId: 'O1', recipeId: 'R_WOOD', quantity: 1 },
    ],
    ...overrides,
  };
}

function byId(report: ReturnType<typeof simulate>, id: string) {
  const o = report.orders.find((x) => x.id === id);
  assert.ok(o, `订单 ${id} 应存在`);
  return o;
}

test('多轮订单：同一工位连续生产，每轮单独预留/扣料/完工', () => {
  const input = makeInput({
    stations: 1,
    initialStock: { wood: 10 },
    recipes: [
      { id: 'R_WOOD', inputs: { wood: 1 }, output: { material: 'plank', quantity: 1 }, duration: 2 },
    ],
    events: [
      { t: 0, type: 'order', orderId: 'A', recipeId: 'R_WOOD', quantity: 2 },
      { t: 0, type: 'order', orderId: 'B', recipeId: 'R_WOOD', quantity: 1 },
    ],
  });
  const r = simulate(input);
  assert.equal(r.invariants.ok, true, r.invariants.errors.join('；'));

  const a = byId(r, 'A');
  const b = byId(r, 'B');
  assert.equal(a.status, 'completed');
  assert.equal(b.status, 'completed');
  // 单工位 FIFO：A 的两轮占 0→2、2→4；B 同秒下单序号更晚，在 A 两轮之后 4→6。
  assert.deepEqual(a.runs.map((x) => [x.round, x.stationId, x.start, x.end]), [
    [1, 'S1', 0, 2],
    [2, 'S1', 2, 4],
  ]);
  assert.deepEqual(b.runs.map((x) => [x.round, x.stationId, x.start, x.end]), [[1, 'S1', 4, 6]]);

  const wood = r.materials.find((m) => m.material === 'wood')!;
  const plankRow = r.materials.find((m) => m.material === 'plank')!;
  assert.equal(wood.finalOnHand, 10 - 3); // A 两轮 + B 一轮
  assert.equal(plankRow.produced, 3);
  assert.equal(plankRow.finalOnHand, 3);
  assert.equal(r.terminalTime, 6);
});

test('两台工位：同秒两个就绪订单按序号分到 S1/S2，互不排队', () => {
  const input = makeInput({
    stations: 2,
    initialStock: { wood: 10 },
    recipes: [
      { id: 'R_WOOD', inputs: { wood: 1 }, output: { material: 'plank', quantity: 1 }, duration: 2 },
    ],
    events: [
      { t: 0, type: 'order', orderId: 'A', recipeId: 'R_WOOD', quantity: 1 },
      { t: 0, type: 'order', orderId: 'B', recipeId: 'R_WOOD', quantity: 1 },
    ],
  });
  const r = simulate(input);
  assert.equal(r.invariants.ok, true);
  assert.deepEqual(byId(r, 'A').runs[0].stationId, 'S1');
  assert.deepEqual(byId(r, 'B').runs[0].stationId, 'S2');
  assert.equal(r.stations[0].busySeconds, 2);
  assert.equal(r.stations[1].busySeconds, 2);
});

test('整套原子预留：缺一项就不预留、不占工位，到货后同秒开工', () => {
  const input: SimInput = {
    initialStock: { a: 2, b: 0 },
    stations: 1,
    recipes: [{ id: 'R1', inputs: { a: 2, b: 1 }, output: { material: 'out', quantity: 1 }, duration: 3 }],
    events: [
      { t: 0, type: 'order', orderId: 'O1', recipeId: 'R1', quantity: 1 },
      { t: 5, type: 'arrival', materials: { b: 1 } },
    ],
  };
  const r = simulate(input);
  assert.equal(r.invariants.ok, true, r.invariants.errors.join('；'));
  const o = byId(r, 'O1');
  assert.equal(o.status, 'completed');
  // t=0 评估失败；t=5 到货后预留并立即派工，起止 5→8（下游立即可开工）。
  assert.deepEqual(o.runs.map((x) => [x.start, x.end]), [[5, 8]]);
  const blockedAt0 = r.ledger.find((e) => e.kind === 'reservation-blocked' && e.orderId === 'O1' && e.t === 0);
  assert.ok(blockedAt0, 't=0 应有预留未齐账行');
  assert.ok(blockedAt0!.message.includes('b 需1/可用0'));
  const reserve = r.ledger.find((e) => e.kind === 'reservation-created' && e.orderId === 'O1' && e.t === 5);
  assert.ok(reserve);
  const start = r.ledger.find((e) => e.kind === 'production-start' && e.orderId === 'O1');
  assert.equal(start!.t, 5);
  // a 在开工时一次性扣 2，b 到货 1 后扣 1；期末 out=1。
  assert.equal(r.materials.find((m) => m.material === 'a')!.finalOnHand, 0);
  assert.equal(r.materials.find((m) => m.material === 'b')!.finalOnHand, 0);
  assert.equal(r.materials.find((m) => m.material === 'out')!.finalOnHand, 1);
});

test('取消排队中的就绪预留：全额退回，释放的料让下一单在工位空出后开工', () => {
  const input: SimInput = {
    initialStock: { x: 4 },
    stations: 1,
    recipes: [{ id: 'R_X', inputs: { x: 2 }, output: { material: 'y', quantity: 1 }, duration: 3 }],
    events: [
      { t: 0, type: 'order', orderId: 'O1', recipeId: 'R_X', quantity: 1 },
      { t: 0, type: 'order', orderId: 'O2', recipeId: 'R_X', quantity: 1 },
      { t: 2, type: 'cancel', orderId: 'O2', note: 'O2 持预留排队，取消退回 x×2' },
      { t: 2, type: 'order', orderId: 'O3', recipeId: 'R_X', quantity: 1, note: '用退回的料预留' },
    ],
  };
  const r = simulate(input);
  assert.equal(r.invariants.ok, true, r.invariants.errors.join('；'));

  const o2 = byId(r, 'O2');
  assert.equal(o2.status, 'cancelled');
  assert.equal(o2.runs.length, 0, 'O2 从未开工');
  const release = r.ledger.find((e) => e.kind === 'reservation-released' && e.orderId === 'O2');
  assert.ok(release);
  assert.deepEqual(release!.deltas, [{ material: 'x', onHandDelta: 0, reservedDelta: -2 }]);

  const o3 = byId(r, 'O3');
  assert.equal(o3.status, 'completed');
  // O1 占 S1 0→3；O3 在 t=2 预留成功但无工位，t=3 O1 完工释放后立即开工 3→6。
  assert.deepEqual(o3.runs.map((x) => [x.stationId, x.start, x.end]), [['S1', 3, 6]]);
  const xRow = r.materials.find((m) => m.material === 'x')!;
  assert.equal(xRow.finalOnHand, 0, '期初4 = O1扣2 + O3扣2；O2 预留已退回未消耗');
  assert.equal(xRow.reservedReleased, 2);
  assert.equal(xRow.finalReserved, 0);
});

test('生产中取消：在制轮扣料完工，只取消后续轮次', () => {
  const input: SimInput = {
    initialStock: { steel: 3, bolt: 6 },
    stations: 1,
    recipes: [{ id: 'R_PART', inputs: { steel: 1, bolt: 2 }, output: { material: 'part', quantity: 1 }, duration: 3 }],
    events: [
      { t: 0, type: 'order', orderId: 'C1', recipeId: 'R_PART', quantity: 3 },
      { t: 1, type: 'cancel', orderId: 'C1' },
    ],
  };
  const r = simulate(input);
  assert.equal(r.invariants.ok, true, r.invariants.errors.join('；'));
  const c1 = byId(r, 'C1');
  assert.equal(c1.status, 'cancelled');
  assert.equal(c1.runs.length, 1, '只有取消前已开工的第 1 轮执行');
  assert.deepEqual(c1.runs[0]?.start, 0);
  assert.deepEqual(c1.runs[0]?.end, 3);
  assert.equal(c1.completedRounds, 1);
  assert.equal(r.materials.find((m) => m.material === 'part')!.finalOnHand, 1);
  assert.equal(r.materials.find((m) => m.material === 'steel')!.finalOnHand, 2);
  assert.equal(r.materials.find((m) => m.material === 'bolt')!.finalOnHand, 4);
  const effective = r.ledger.find((e) => e.kind === 'order-cancelled' && e.orderId === 'C1' && e.t === 3);
  assert.ok(effective, 't=3 在制轮完工后应有取消生效账行');
});

test('工位 FIFO：一个工位、两个就绪单，早下单者先做且下游在完工同秒开工', () => {
  const input: SimInput = {
    initialStock: { m: 10 },
    stations: 1,
    recipes: [{ id: 'R1', inputs: { m: 1 }, output: { material: 'p', quantity: 1 }, duration: 2 }],
    events: [
      { t: 0, type: 'order', orderId: 'FIRST', recipeId: 'R1', quantity: 1 },
      { t: 0, type: 'order', orderId: 'SECOND', recipeId: 'R1', quantity: 1 },
    ],
  };
  const r = simulate(input);
  const first = byId(r, 'FIRST');
  const second = byId(r, 'SECOND');
  assert.deepEqual(first.runs.map((x) => [x.start, x.end]), [[0, 2]]);
  assert.deepEqual(second.runs.map((x) => [x.start, x.end]), [[2, 4]], 'SECOND 在 FIRST 完工同秒 t=2 开工');
  // dispatch-wait 账行记录了 SECOND 在 t=0 的排队。
  assert.ok(r.ledger.some((e) => e.kind === 'dispatch-wait' && e.orderId === 'SECOND' && e.t === 0));
});

test('相同输入重复推演结果完全一致（确定性）', async () => {
  const { readFileSync } = await import('node:fs');
  const { fileURLToPath } = await import('node:url');
  const path = fileURLToPath(new URL('../samples/workshop-two-stations.json', import.meta.url));
  const input = JSON.parse(readFileSync(path, 'utf8')) as SimInput;
  const a = JSON.stringify(simulate(input));
  const b = JSON.stringify(simulate(input));
  assert.equal(a, b);
});

test('输入校验：坏输入抛出带中文信息的 SimValidationError', () => {
  assert.throws(() => simulate({} as SimInput), SimValidationError);
  assert.throws(
    () =>
      simulate({
        initialStock: { x: -1 },
        stations: 0,
        recipes: [],
        events: [],
      } as unknown as SimInput),
    /stations/,
  );
  const dup: SimInput = {
    initialStock: {},
    stations: 1,
    recipes: [{ id: 'R1', inputs: {}, output: { material: 'o', quantity: 1 }, duration: 1 }],
    events: [
      { t: 0, type: 'order', orderId: 'D1', recipeId: 'R1', quantity: 1 },
      { t: 0, type: 'order', orderId: 'D1', recipeId: 'R1', quantity: 1 },
    ],
  };
  assert.equal(validateSimInput(dup).some((e) => e.includes('订单编号重复')), true);
  assert.throws(
    () =>
      simulate({
        initialStock: {},
        stations: 1,
        recipes: [{ id: 'R1', inputs: {}, output: { material: 'o', quantity: 1 }, duration: 1 }],
        events: [{ t: 0, type: 'cancel', orderId: 'NOPE' }],
      }),
    /不存在的订单/,
  );
});
