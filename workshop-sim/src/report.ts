/**
 * 把 SimulationReport 渲染成策划可逐步核对的中文账表（Markdown），
 * 以及 CLI 按订单/按物料反查的纯文本片段。
 */
import type { SimulationReport, OrderReport, LedgerEntry, MaterialBalanceRow } from './types.ts';

const KIND_LABEL: Record<string, string> = {
  'sim-start': '推演开始',
  'order-placed': '下单',
  'reservation-created': '预留成功',
  'reservation-blocked': '预留评估未齐',
  'reservation-released': '预留退回',
  'production-start': '开工扣料',
  'production-complete': '完工入库',
  'dispatch-wait': '工位排队',
  'order-cancel-requested': '取消请求',
  'order-cancelled': '取消生效',
  'order-completed': '订单完成',
  arrival: '原料到货',
  warning: '警告',
  'sim-end': '推演结束',
};

export function kindLabel(kind: string): string {
  return KIND_LABEL[kind] ?? kind;
}

function esc(s: string | number | undefined): string {
  return String(s ?? '').replace(/\|/g, '\\|').replace(/\n/g, ' ');
}

function signed(n: number): string {
  return n > 0 ? `+${n}` : `${n}`;
}

/** 一行台账的物料变动简述，如 `plank 实存-2/预留-2`。 */
function deltaText(e: LedgerEntry): string {
  if (!e.deltas || e.deltas.length === 0) return '—';
  return e.deltas
    .map((d) => {
      const parts: string[] = [];
      if (d.onHandDelta !== 0) parts.push(`实存${signed(d.onHandDelta)}`);
      if (d.reservedDelta !== 0) parts.push(`预留${signed(d.reservedDelta)}`);
      return `${d.material}（${parts.join('/')}）`;
    })
    .join('；');
}

/** 余额快照单元格：每种物料 `实存/预留/可用`，用 <br> 换行。 */
function balanceCell(report: SimulationReport, e: LedgerEntry): string {
  return report.materialOrder
    .map((m) => {
      const b = e.balances[m];
      return `${m} ${b.onHand}/${b.reserved}/${b.available}`;
    })
    .join('<br>');
}

function objectLabel(e: LedgerEntry): string {
  const bits: string[] = [];
  if (e.orderId) bits.push(`订单 ${e.orderId}`);
  if (e.recipeId) bits.push(`配方 ${e.recipeId}`);
  if (e.stationId) bits.push(`工位 ${e.stationId}`);
  if (e.round !== undefined) bits.push(`第${e.round}轮`);
  return bits.join(' · ') || '—';
}

/* ------------------------------- 完整 Markdown ------------------------------ */

export function renderMarkdown(inputName: string | undefined, report: SimulationReport): string {
  const L: string[] = [];
  const title = report.inputName ?? inputName ?? '工坊排产推演';
  L.push(`# 工坊排产推演账表 — ${title}`);
  L.push('');
  if (report.inputDescription) {
    L.push(`> ${report.inputDescription}`);
    L.push('>');
  }
  L.push(`> 工具：workshop-sim v${report.version}　|　推演终止秒：t=${report.terminalTime}　|　工位：${report.stationCount} 个　|　台账行数：${report.summary.ledgerEntries}`);
  L.push('>');
  L.push(`> 余额口径：**实存** = 仓库实际数量；**预留** = 等待订单为下一轮整套锁定的数量；**可用 = 实存 − 预留**。开工时实存与预留同额核减。`);
  L.push('');

  // 处理顺序契约
  L.push('## 0. 同一时刻处理顺序（稳定契约）');
  L.push('');
  L.push(`**${report.policy.name}**`);
  L.push('');
  report.policy.steps.forEach((s, i) => L.push(`${i + 1}. ${s}`));
  L.push('');
  L.push('排序键：');
  L.push('');
  for (const tb of report.policy.tieBreaks) L.push(`- ${tb}`);
  L.push('');

  // 汇总
  L.push('## 1. 结果总览');
  L.push('');
  L.push('| 指标 | 数值 |');
  L.push('| --- | --- |');
  L.push(`| 订单总数 | ${report.summary.ordersTotal} |`);
  L.push(`| 已完成 | ${report.summary.ordersCompleted} |`);
  L.push(`| 已取消 | ${report.summary.ordersCancelled} |`);
  L.push(`| 终态仍等待/排队 | ${report.summary.ordersBlocked} |`);
  L.push(`| 配方依赖死锁环 | ${report.summary.deadlockedCycleCount} |`);
  L.push(`| 不变量自检 | ${report.invariants.ok ? '✅ 全部通过' : '❌ 存在错误'} |`);
  L.push('');

  // 配方与库存速览
  L.push('## 2. 输入速览（配方 / 物料）');
  L.push('');
  L.push('### 2.1 物料期末三栏');
  L.push('');
  L.push('| 物料 | 期初实存 | 到货 | 完工产出 | 开工扣料 | 期末实存 | 期末预留 | 期末可用 | 流量对账 |');
  L.push('| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |');
  for (const m of report.materials) {
    L.push(`| ${esc(m.material)} | ${m.initial} | ${m.arrivals} | ${m.produced} | ${m.consumed} | **${m.finalOnHand}** | ${m.finalReserved} | **${m.finalAvailable}** | ${m.flowBalanced ? '✅' : '❌'} |`);
  }
  L.push('');
  L.push('> 流量恒等式：期初实存 + 到货 + 完工产出 − 开工扣料 = 期末实存。预留流水：预留新增 = 开工核减 + 取消退回 + 期末预留。');
  L.push('');

  // 逐事件账
  L.push('## 3. 逐事件账（按台账序号逐步核对）');
  L.push('');
  L.push('每行是一个处理步骤；“余额快照”按物料顺序给出 `实存/预留/可用`，可逐行核对没有负数或重复分配。');
  L.push('');
  L.push('| # | 秒 | 阶段 | 事件 | 对象 | 说明 | 本步物料变动 | 余额快照 实存/预留/可用 |');
  L.push('| ---: | ---: | --- | --- | --- | --- | --- | --- |');
  for (const e of report.ledger) {
    L.push(
      `| ${e.seq} | ${e.t} | ${esc(e.phase)} | ${kindLabel(e.kind)} | ${esc(objectLabel(e))} | ${esc(e.message)} | ${esc(deltaText(e))} | ${balanceCell(report, e)} |`,
    );
  }
  L.push('');

  // 物料台账
  L.push('## 4. 按物料反查台账');
  L.push('');
  for (const m of report.materials) {
    const rows = report.ledger.filter((e) => e.seq === 1 || e.deltas?.some((d) => d.material === m.material));
    L.push(`### 4.${report.materials.indexOf(m) + 1} 物料 \`${m.material}\`（期初 ${m.initial}）`);
    L.push('');
    L.push('| 台账# | 秒 | 事件 | 实存变动 | 预留变动 | 实存 | 预留 | 可用 |');
    L.push('| ---: | ---: | --- | ---: | ---: | ---: | ---: | ---: |');
    for (const e of rows) {
      const d = e.deltas?.find((x) => x.material === m.material);
      const b = e.balances[m.material];
      L.push(
        `| ${e.seq} | ${e.t} | ${kindLabel(e.kind)}${e.orderId ? `（${e.orderId}）` : ''} | ${d ? signed(d.onHandDelta) : '—'} | ${d ? signed(d.reservedDelta) : '—'} | ${b.onHand} | ${b.reserved} | ${b.available} |`,
      );
    }
    L.push('');
    L.push(
      `对账：期初 ${m.initial} + 到货 ${m.arrivals} + 完工产出 ${m.produced} − 开工扣料 ${m.consumed} = 期末实存 **${m.finalOnHand}**（${m.flowBalanced ? '平衡 ✅' : '不平衡 ❌'}）；预留新增 ${m.reservedAdded} − 开工核减 ${m.reservedConsumed} − 取消退回 ${m.reservedReleased} = 期末预留 **${m.finalReserved}**。`,
    );
    L.push('');
  }

  // 订单反查
  L.push('## 5. 按订单反查（原因 / 工位 / 实际起止）');
  L.push('');
  for (const o of report.orders) L.push(renderOrderCard(o));
  L.push('');

  // 工位台账
  L.push('## 6. 工位台账');
  L.push('');
  for (const s of report.stations) {
    L.push(`### 工位 ${s.id}（累计占用 ${s.busySeconds} 秒）`);
    L.push('');
    if (s.runs.length === 0) {
      L.push('该工位全程没有开工记录（没有已预留且排到它的订单）。');
      L.push('');
      continue;
    }
    L.push('| 轮次 | 订单 | 配方 | 实际开始 | 实际结束 | 时长(秒) |');
    L.push('| ---: | --- | --- | ---: | ---: | ---: |');
    for (const r of s.runs) {
      L.push(`| ${r.round} | ${esc(r.orderId)} | ${esc(r.recipeId)} | ${r.start} | ${r.end} | ${r.end - r.start} |`);
    }
    L.push('');
  }

  // 死锁分析
  L.push('## 7. 配方依赖与死锁分析');
  L.push('');
  for (const n of report.analysis.notes) L.push(`- ${n}`);
  L.push('');
  if (report.analysis.cycles.length === 0) {
    L.push('**未发现配方互相依赖的环。** 若有订单未开始，原因见第 5 节该订单卡片的缺料/争料说明。');
  } else {
    for (const c of report.analysis.cycles) {
      L.push(`### 依赖环：${c.recipeIds.join(' → ')}　${c.deadlocked ? '🚫 判定死锁（无启动原料）' : '⚠️ 成环但有外部注入'}`);
      L.push('');
      L.push(`- 相关配方编号（输入中的 recipes.id）：**${c.recipeIds.join('、')}**`);
      L.push(`- 环内互相供给物料：${c.cycleMaterials.join('、') || '—'}`);
      L.push(`- 环内物料外部注入（期初+到货）：${JSON.stringify(c.externalSeedSupply)}`);
      L.push(`- 环内物料期末库存：${JSON.stringify(c.finalCycleStock)}`);
      const outsideEntries = Object.entries(c.outsideProducers ?? {});
      if (outsideEntries.length > 0) {
        L.push(`- 环外可产出方：${outsideEntries.map(([m, ps]) => `${m} ← ${ps.join('、')}`).join('；')}`);
      }
      L.push(`- 受影响未完成订单：${c.affectedOrderIds.join('、') || '无'}`);
      L.push(`- 结论：${c.summary}`);
      L.push('');
      L.push('| 依赖边 | 消耗物料 | 产出方配方 |');
      L.push('| --- | --- | --- |');
      for (const e of c.edges) {
        L.push(`| ${esc(e.fromRecipeId)} 消耗 | ${esc(e.consumesMaterial)} | ${esc(e.producerRecipeId)} 产出 |`);
      }
      L.push('');
    }
  }

  // 不变量
  L.push('## 8. 不变量自检');
  L.push('');
  L.push('| 检查项 | 结果 | 明细 |');
  L.push('| --- | --- | --- |');
  for (const c of report.invariants.checks) {
    L.push(`| ${esc(c.name)} | ${c.ok ? '✅ PASS' : '❌ FAIL'} | ${esc(c.detail)} |`);
  }
  L.push('');
  L.push('---');
  L.push('');
  L.push('本账表由 `workshop-sim` 对输入 JSON 做确定性推演生成；相同输入重复运行结果逐字节一致。');
  L.push('');
  return L.join('\n');
}

function renderOrderCard(o: OrderReport): string {
  const L: string[] = [];
  const statusText: Record<string, string> = {
    waiting: '⏳ 等待凑料（从未开始）',
    ready: '🔒 已预留待工位',
    producing: '🏭 生产中',
    completed: '✅ 已完成',
    cancelled: '🚫 已取消',
  };
  L.push(`### 订单 ${o.id}　配方 ${o.recipeId}${o.recipeName ? `（${o.recipeName}）` : ''}　×${o.quantity} 轮`);
  L.push('');
  L.push(`- 状态：**${statusText[o.status] ?? o.status}**　|　下单秒：t=${o.placedAt}　|　下单序号：#${o.seq}`);
  L.push(`- 取消请求：${o.cancelRequestedAt !== undefined ? `t=${o.cancelRequestedAt}` : '无'}　|　取消生效：${o.cancelledAt !== undefined ? `t=${o.cancelledAt}` : '—'}`);
  L.push(`- 首次开工：${o.firstStartAt !== undefined ? `t=${o.firstStartAt}` : '**从未开工**'}　|　末次完工：${o.lastEndAt !== undefined ? `t=${o.lastEndAt}` : '—'}　|　使用工位：${o.stations.join('、') || '无'}`);
  L.push(`- **反查结论**：${o.reason}`);
  if (o.contentionWinnerId) L.push(`- **争料对手**：订单 ${o.contentionWinnerId}（下单序号更早，先预留同配方整套料）`);
  if (o.missing.length > 0) {
    L.push('');
    L.push('  缺料明细（最近一次评估）：');
    L.push('');
    L.push('  | 物料 | 每轮需求 | 实存 | 已预留 | 可用 | 缺口 |');
    L.push('  | --- | ---: | ---: | ---: | ---: | ---: |');
    for (const m of o.missing) {
      L.push(`  | ${esc(m.material)} | ${m.need} | ${m.onHand} | ${m.reserved} | ${m.available} | **${m.short}** |`);
    }
  }
  L.push('');
  if (o.runs.length > 0) {
    L.push('  实际生产轮次：');
    L.push('');
    L.push('  | 轮次 | 工位 | 开始 | 结束 | 时长 |');
    L.push('  | ---: | --- | ---: | ---: | ---: |');
    for (const r of o.runs) L.push(`  | ${r.round} | ${esc(r.stationId)} | ${r.start} | ${r.end} | ${r.end - r.start} |`);
    L.push('');
  }
  L.push('  台账轨迹（本订单相关的全部账行）：');
  L.push('');
  L.push('  | 台账# | 秒 | 事件 | 说明 |');
  L.push('  | ---: | ---: | --- | --- |');
  for (const t of o.timeline) {
    L.push(`  | ${t.seq} | ${t.t} | ${kindLabel(t.kind)} | ${esc(t.message)} |`);
  }
  L.push('');
  return L.join('\n');
}

/* ----------------------------- CLI 反查文本 ----------------------------- */

export function renderOrderTrace(report: SimulationReport, orderId: string): string {
  const o = report.orders.find((x) => x.id === orderId);
  if (!o) {
    const known = report.orders.map((x) => x.id).join('、');
    return `未找到订单 ${orderId}。输入中的订单编号：${known || '（无）'}`;
  }
  return renderOrderCard(o);
}

export function renderMaterialTrace(report: SimulationReport, material: string): string {
  const row: MaterialBalanceRow | undefined = report.materials.find((m) => m.material === material);
  if (!row) {
    const known = report.materials.map((m) => m.material).join('、');
    return `未找到物料 ${material}。输入中出现的物料：${known}`;
  }
  const rows = report.ledger.filter((e) => e.seq === 1 || e.deltas?.some((d) => d.material === material));
  const out: string[] = [];
  out.push(`物料台账：${material}`);
  out.push(
    `期初 ${row.initial}｜到货 ${row.arrivals}｜完工产出 ${row.produced}｜开工扣料 ${row.consumed}｜期末实存 ${row.finalOnHand}｜期末预留 ${row.finalReserved}｜期末可用 ${row.finalAvailable}（流量对账 ${row.flowBalanced ? '平衡' : '不平衡'}）`,
  );
  out.push('');
  out.push(`台账#  秒   事件                订单        实存变动  预留变动  实存  预留  可用`);
  for (const e of rows) {
    const d = e.deltas?.find((x) => x.material === material);
    const b = e.balances[material];
    const label = kindLabel(e.kind).padEnd(12, '　').slice(0, 12);
    out.push(
      `${String(e.seq).padStart(4)}  ${String(e.t).padStart(3)}  ${label}  ${(e.orderId ?? '—').padEnd(10)}  ${d ? signed(d.onHandDelta).padStart(7) : '—'.padStart(7)}  ${d ? signed(d.reservedDelta).padStart(7) : '—'.padStart(7)}  ${String(b.onHand).padStart(4)}  ${String(b.reserved).padStart(4)}  ${String(b.available).padStart(4)}`,
    );
  }
  return out.join('\n');
}

export function renderCheckSummary(report: SimulationReport): string {
  const out: string[] = [];
  out.push(`推演完成：t=${report.terminalTime}，台账 ${report.summary.ledgerEntries} 行；订单 完成 ${report.summary.ordersCompleted}/取消 ${report.summary.ordersCancelled}/等待 ${report.summary.ordersBlocked}。`);
  for (const c of report.invariants.checks) out.push(`  [${c.ok ? 'PASS' : 'FAIL'}] ${c.name}：${c.detail}`);
  if (report.analysis.deadlockedCycles.length > 0) {
    out.push('发现死锁配方环，相关配方编号：');
    for (const c of report.analysis.deadlockedCycles) out.push(`  - ${c.recipeIds.join('、')}：${c.summary}`);
  }
  if (report.analysis.blockedOrders.length > 0) {
    out.push('终态未开始/未完成订单反查：');
    for (const o of report.analysis.blockedOrders) out.push(`  - ${o.orderId}（${o.recipeId}）：${o.reason}`);
  }
  return out.join('\n');
}
