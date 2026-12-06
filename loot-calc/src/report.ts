/**
 * 把精确计算结果渲染成可手算复核的文本报告：
 * 每个概率同时给出整数分数与百分比；每抽附分布总和校验；
 * 终态按装备组合分组列出；可行路径逐步列出有效组与候选权重。
 */
import { Fraction } from './fraction.js';
import type { DistributionResult, DrawStepReport } from './distribution.js';
import type { FoundPath } from './pathfinder.js';
import type { EngineState } from './engine.js';
import type { LootTableFile, ScenarioInput } from './types.js';
import type { ValidatedTable } from './validate.js';

function fmt(f: Fraction): string {
  return `${f.toFractionString().padStart(10)}  ${f.toPercent(4).padStart(10)}`;
}

function rewardLabel(
  table: ValidatedTable,
  rewardId: number | null,
): { id: string; name: string; kind: string; group: string } {
  if (rewardId === null) {
    return { id: '—', name: '（抽空）', kind: 'empty', group: '—' };
  }
  for (const box of table.boxes) {
    const r = box.rewards.find((x) => x.id === rewardId);
    if (r) {
      return {
        id: `#${r.id}`,
        name: r.name,
        kind: r.kind === 'equipment' ? '装备' : '消耗品',
        group: r.group ?? '—',
      };
    }
  }
  return { id: `#${rewardId}`, name: '?', kind: '?', group: '?' };
}

export function renderHeader(
  file: LootTableFile,
  scenarioName: string,
  scenario: ScenarioInput,
): string {
  const lines: string[] = [];
  lines.push('================ 开箱概率算表 ================');
  lines.push(`场景: ${scenarioName}`);
  lines.push(`开箱序列(${scenario.boxes.length}抽): ${scenario.boxes.join(' -> ')}`);
  lines.push(`初始装备: ${scenario.initialEquipment?.length ? scenario.initialEquipment.map((id) => `#${id}`).join(', ') : '无'}`);
  const counters = scenario.initialCounters ?? {};
  const counterText = Object.entries(counters)
    .map(([g, c]) => `${g}=${c}`)
    .join(', ');
  lines.push(`组初始计数: ${counterText || '全部为 0'}`);
  if (file.groups) {
    lines.push(
      '保底组: ' +
        file.groups
          .slice()
          .sort((a, b) => a.priority - b.priority)
          .map((g) => `${g.id}(阈值${g.pity}, 优先${g.priority})`)
          .join(' | '),
    );
  }
  lines.push('==============================================');
  return lines.join('\n');
}

export function renderStep(table: ValidatedTable, step: DrawStepReport): string {
  const lines: string[] = [];
  lines.push(`\n--- 第 ${step.index} 抽 | 箱型 ${step.box.id} ---`);
  lines.push(`状态合并: 抽前 ${step.incomingStates} 个状态 -> 抽后 ${step.outgoingStates} 个状态`);

  const armed = Object.entries(step.groupArmedProbabilities)
    .filter(([, p]) => !p.isZero())
    .map(([g, p]) => `${g}(达阈值概率 ${p.toFractionString()}=${p.toPercent(2)})`);
  lines.push(`本抽达到保底阈值的组: ${armed.length ? armed.join('，') : '无'}`);

  const pity = Object.entries(step.groupPityProbabilities)
    .filter(([, p]) => !p.isZero())
    .map(([g, p]) => `${g}: ${p.toFractionString()} (${p.toPercent(4)})`);
  lines.push(`保底实际触发概率: ${pity.length ? pity.join(' | ') : '本抽无保底触发'}`);

  lines.push('奖励边际概率:');
  const ids = [...step.outcomeProbabilities.keys()].sort((a, b) => {
    if (a === null) return 1;
    if (b === null) return -1;
    return a - b;
  });
  for (const id of ids) {
    const p = step.outcomeProbabilities.get(id);
    if (!p) continue;
    const meta = rewardLabel(table, id);
    lines.push(`  ${meta.id.padEnd(4)} ${meta.name.padEnd(12)} [${meta.kind}] 组:${meta.group.padEnd(6)} ${fmt(p)}`);
  }
  lines.push(`  分布总和校验: ${step.probabilitySum.toFractionString()} = ${step.probabilitySum.toPercent(2)} ${step.probabilitySum.equals(Fraction.ONE) ? '✓' : '✗ 异常'}`);
  return lines.join('\n');
}

export function renderTerminals(
  table: ValidatedTable,
  result: DistributionResult,
): string {
  const lines: string[] = [];
  lines.push('\n================ 终态装备组合 ================');
  // 按装备组合聚合（不同计数路径分开列出，但同装备组合给小计）。
  const grouped = new Map<string, { prob: Fraction; rows: Array<{ state: EngineState; probability: Fraction }> }>();
  for (const t of result.terminals) {
    const key = t.state.owned.join(',');
    const g = grouped.get(key) ?? { prob: Fraction.ZERO, rows: [] };
    g.prob = g.prob.add(t.probability);
    g.rows.push(t);
    grouped.set(key, g);
  }
  let total = Fraction.ZERO;
  for (const [key, g] of [...grouped.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    const names = key
      ? key
          .split(',')
          .map((id) => rewardLabel(table, Number(id)).name)
          .join('、')
      : '无装备';
    lines.push(`\n· 装备组合: ${names}  | 组合合计 ${fmt(g.prob)}`);
    for (const { state, probability } of g.rows) {
      const counters = Object.entries(state.counters)
        .map(([gid, c]) => `${gid}=${c}`)
        .join(' ');
      const acquired = Object.entries(state.acquired)
        .map(([id, n]) => `${rewardLabel(table, Number(id)).name}×${n}`)
        .join('，');
      lines.push(`    计数[${counters}] 获得[${acquired || '无'}] 概率 ${fmt(probability)}`);
      total = total.add(probability);
    }
  }
  lines.push(`\n终态概率总和: ${total.toFractionString()} ${total.equals(Fraction.ONE) ? '✓' : '✗ 异常'}`);
  return lines.join('\n');
}

export function renderPath(path: FoundPath): string {
  const lines: string[] = [];
  lines.push('\n================ 可行路径 ================');
  lines.push(`目标: #${path.targetRewardId} ${path.targetName}，第 ${path.obtainedAt} 抽首次获得`);
  for (const s of path.steps) {
    lines.push(`\n第 ${s.index} 抽 [箱型 ${s.boxId}]`);
    lines.push(
      `  保底: 达阈值组[${s.armedGroups.join(',') || '无'}] ` +
        `生效组[${s.triggeredGroup ?? '普通池'}]` +
        (s.skippedPityGroups.length ? ` 无候选跳过[${s.skippedPityGroups.join(',')}]` : ''),
    );
    lines.push('  调过后的候选权重:');
    for (const c of s.pool) {
      lines.push(`    #${c.rewardId} ${c.name} 组:${c.group ?? '—'} 权重 ${c.weight}`);
    }
    if (s.emptyWeight > 0) lines.push(`    （抽空） 权重 ${s.emptyWeight}`);
    lines.push(`  池总权重 ${s.poolWeight}；选中: ${s.chosenRewardId === null ? '抽空' : `#${s.chosenRewardId}`} ${s.chosenName}`);
    lines.push(`  分支概率: ${s.branchProbability.toFractionString()} (${s.branchProbability.toPercent(4)})`);
    const before = JSON.stringify(s.countersBefore);
    const after = JSON.stringify(s.countersAfter);
    lines.push(`  计数: ${before} -> ${after}`);
    lines.push(`  背包: [${s.ownedBefore.join(',')}] -> [${s.ownedAfter.join(',')}]`);
  }
  lines.push(`\n路径联合概率: ${path.jointProbability.toFractionString()} (${path.jointProbability.toPercent(6)})`);
  return lines.join('\n');
}
