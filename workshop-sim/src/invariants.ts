/**
 * 推演结果不变量自检：保证账上没有负数、没有重复分配、流量可对账、工位不重叠。
 * 这些检查同时被测试与 `cli check` 使用。
 */
import type {
  InvariantResult,
  InvariantCheck,
  LedgerEntry,
  OrderState,
  RunRecord,
  MaterialBalanceRow,
} from './types.ts';

export interface InvariantContext {
  materialOrder: string[];
  initialStock: Record<string, number>;
  onHand: Map<string, number>;
  reserved: Map<string, number>;
  orders: OrderState[];
  ledger: LedgerEntry[];
  materialRows: MaterialBalanceRow[];
}

export function checkInvariants(ctx: InvariantContext): InvariantResult {
  const checks: InvariantCheck[] = [];
  const errors: string[] = [];

  const add = (name: string, ok: boolean, detail: string): void => {
    checks.push({ name, ok, detail });
    if (!ok) errors.push(`[${name}] ${detail}`);
  };

  // 1. 三栏余额非负，且预留不得超过实存（预留只可能来自可用余额）。
  const negative: string[] = [];
  for (const m of ctx.materialOrder) {
    const oh = ctx.onHand.get(m) ?? 0;
    const r = ctx.reserved.get(m) ?? 0;
    if (oh < 0) negative.push(`${m} 实存=${oh}`);
    if (r < 0) negative.push(`${m} 预留=${r}`);
    if (r > oh) negative.push(`${m} 预留=${r} > 实存=${oh}`);
  }
  add('余额非负且预留≤实存', negative.length === 0,
    negative.length ? negative.join('；') : `全部 ${ctx.materialOrder.length} 种物料满足 onHand≥reserved≥0`);

  // 2. 预留账实一致：各订单当前预留之和必须等于总预留。
  const reservationSum = new Map<string, number>();
  for (const o of ctx.orders) {
    if (o.reservation) {
      for (const [m, q] of Object.entries(o.reservation)) {
        reservationSum.set(m, (reservationSum.get(m) ?? 0) + q);
      }
    }
  }
  const mismatches: string[] = [];
  for (const m of ctx.materialOrder) {
    const total = ctx.reserved.get(m) ?? 0;
    const sum = reservationSum.get(m) ?? 0;
    if (total !== sum) mismatches.push(`${m} 总预留=${total}，订单预留合计=${sum}`);
  }
  add('预留账实一致（无重复分配）', mismatches.length === 0,
    mismatches.length ? mismatches.join('；') : '每个物料的总预留等于持有预留的订单整套预留之和');

  // 3. 物料流量恒等式。
  const flowBad = ctx.materialRows.filter((r) => !r.flowBalanced)
    .map((r) => `${r.material}: 期初${r.initial}+到货${r.arrivals}+产出${r.produced}-扣料${r.consumed}=${r.initial + r.arrivals + r.produced - r.consumed}，期末${r.finalOnHand}`);
  add('物料流量对账', flowBad.length === 0,
    flowBad.length ? flowBad.join('；') : '期初 + 到货 + 完工产出 − 开工扣料 = 期末实存，逐物料成立');

  const reservedFlowBad = ctx.materialRows.filter((r) => {
    const end = r.reservedAdded - r.reservedConsumed - r.reservedReleased;
    return end !== r.finalReserved;
  }).map((r) => `${r.material}: 预留新增${r.reservedAdded}-扣减${r.reservedConsumed}-退回${r.reservedReleased}=${r.reservedAdded - r.reservedConsumed - r.reservedReleased}，期末预留${r.finalReserved}`);
  add('预留流水对账', reservedFlowBad.length === 0,
    reservedFlowBad.length ? reservedFlowBad.join('；') : '预留新增 = 开工核减 + 取消退回 + 期末预留');

  // 4. 同一工位的轮次时间区间不得重叠。
  const runsByStation = new Map<string, RunRecord[]>();
  const allRuns: RunRecord[] = ctx.orders.flatMap((o) => o.runs);
  for (const run of allRuns) {
    const list = runsByStation.get(run.stationId) ?? [];
    list.push(run);
    runsByStation.set(run.stationId, list);
  }
  const overlap: string[] = [];
  for (const [stationId, runs] of runsByStation) {
    const sorted = [...runs].sort((a, b) => a.start - b.start || a.round - b.round);
    for (let i = 1; i < sorted.length; i++) {
      const prev = sorted[i - 1];
      const cur = sorted[i];
      if (cur.start < prev.end) {
        overlap.push(`${stationId}: ${prev.orderId}#${prev.round}(${prev.start}-${prev.end}) 与 ${cur.orderId}#${cur.round}(${cur.start}-${cur.end}) 重叠`);
      }
    }
  }
  add('工位轮次无重叠', overlap.length === 0,
    overlap.length ? overlap.join('；') : `${runsByStation.size} 个工位、${allRuns.length} 轮生产区间互不重叠`);

  // 5. 订单轮次计数与运行记录一致；终态订单不应残留当前在制。
  const roundProblems: string[] = [];
  for (const o of ctx.orders) {
    if (o.runs.length !== o.completedRounds) {
      roundProblems.push(`${o.id}: 运行记录 ${o.runs.length} 条，已完工计数 ${o.completedRounds}`);
    }
    if (o.currentRun) roundProblems.push(`${o.id}: 终态仍有在制轮次`);
    if (o.status === 'completed' && o.completedRounds !== o.quantity) {
      roundProblems.push(`${o.id}: 标记完成但轮次 ${o.completedRounds}/${o.quantity}`);
    }
    if (o.status === 'ready' && !o.reservation) roundProblems.push(`${o.id}: ready 态缺少预留`);
    if (o.status === 'waiting' && o.reservation) roundProblems.push(`${o.id}: waiting 态残留预留`);
  }
  add('订单状态与轮次一致', roundProblems.length === 0,
    roundProblems.length ? roundProblems.join('；') : `全部 ${ctx.orders.length} 张订单状态机自洽`);

  // 6. 台账序号连续，且每行快照的 available = onHand - reserved。
  const ledgerProblems: string[] = [];
  ctx.ledger.forEach((entry, i) => {
    if (entry.seq !== i + 1) ledgerProblems.push(`台账第 ${i + 1} 行序号为 ${entry.seq}`);
    for (const m of ctx.materialOrder) {
      const b = entry.balances[m];
      if (!b) {
        ledgerProblems.push(`台账#${entry.seq} 缺物料 ${m} 快照`);
      } else if (b.available !== b.onHand - b.reserved) {
        ledgerProblems.push(`台账#${entry.seq} ${m} 可用余额不等于实存-预留`);
      }
    }
  });
  add('台账序号连续与快照自洽', ledgerProblems.length === 0,
    ledgerProblems.length ? ledgerProblems.slice(0, 5).join('；') : `${ctx.ledger.length} 行台账序号 1..${ctx.ledger.length} 连续，余额快照全部自洽`);

  return { ok: errors.length === 0, errors, checks };
}
