/**
 * 检查报告：结构化 JSON + 可人工逐步核对的中文 Markdown。
 * Markdown 渲染需要 NormalizedConfig 来把 id 解析为中文标签/事件属性；
 * 报告 JSON 本身只含可序列化的纯数据。
 */
import { createHash } from 'node:crypto';
import type { CheckConfig, Violation, SolveResult } from './types.ts';
import type { NormalizedConfig } from './config.ts';
import type { GraphAnalysis } from './graph.ts';
import { routeSequenceText, roomRef } from './format.ts';
import type { Diagnosis } from './diagnose.ts';
import type { GenerationChoice } from './generate.ts';
import { countViolations } from './constraints.ts';

export type ReportStatus =
  | 'graph-invalid'
  | 'publishable'
  | 'violations'
  | 'violations-repaired'
  | 'infeasible';

export interface PublishedMeta {
  tool: string;
  reportVersion: 1;
  generatedAt: string | null;
  provenance: string;
  contentSha256: string;
}

export type PublishedConfig = CheckConfig & { published: PublishedMeta };

export interface GraphReportView {
  roomCount: number;
  maxRooms: number;
  roomLimitExceeded: boolean;
  edgeCount: number;
  isDag: boolean;
  structuralIssues: string[];
  cycles: Array<{ id: string; roomIds: string[]; sequenceText: string; truncated?: boolean }>;
  cyclesTruncated: boolean;
  disconnected: Array<{ roomId: string; name: string; reasons: string[] }>;
  routeCount: number;
  routesTruncated: boolean;
  routes: Array<{ id: string; label: string; roomIds: string[]; sequenceText: string }>;
  noStartExitRoute: boolean;
}

export interface CandidateReport {
  source: 'seed' | 'assignment';
  seedInput?: number | string;
  seedHash?: number;
  algorithm?: string;
  assignment: Record<string, string>;
  trace?: GenerationChoice[];
  violations: Violation[];
  counts: Record<string, number>;
}

export interface CheckReport {
  tool: 'room-event-orchestrator-checker';
  reportVersion: 1;
  generatedAt: string | null;
  configId: string;
  title: string;
  status: ReportStatus;
  summary: string[];
  graph: GraphReportView;
  candidate?: CandidateReport;
  solver?: Pick<SolveResult, 'status' | 'nodes' | 'pruned' | 'elapsedMs'> & { solution?: Record<string, string> };
  diagnosis?: Diagnosis;
  published?: {
    assignment: Record<string, string>;
    provenance: string;
    contentSha256: string;
    fileName?: string;
  };
}

export function contentFingerprint(assignment: Record<string, string>): string {
  const canonical = JSON.stringify(
    Object.fromEntries(Object.entries(assignment).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))),
  );
  return createHash('sha256').update(canonical, 'utf8').digest('hex');
}

function routeLabelText(norm: NormalizedConfig, roomIds: string[], index: number): string {
  if (roomIds.length >= 2) {
    const firstHop = roomIds[1]!;
    return `路线 ${index + 1} · 经「${norm.roomsById.get(firstHop)?.name ?? firstHop}」`;
  }
  return `路线 ${index + 1}`;
}

export function buildGraphView(norm: NormalizedConfig, analysis: GraphAnalysis): GraphReportView {
  return {
    roomCount: analysis.roomCount,
    maxRooms: analysis.maxRooms,
    roomLimitExceeded: analysis.roomLimitExceeded,
    edgeCount: analysis.edgeCount,
    isDag: analysis.isDag,
    structuralIssues: analysis.structuralIssues.map((i) => `[${i.code}] ${i.message}`),
    cycles: analysis.cycles.map((c) => ({
      id: c.id,
      roomIds: c.roomIds,
      sequenceText: c.roomIds.map((id) => roomRef(norm, id)).join(' → '),
      truncated: c.truncated,
    })),
    cyclesTruncated: analysis.cyclesTruncated,
    disconnected: analysis.disconnected.map((d) => ({
      roomId: d.roomId,
      name: d.name,
      reasons: d.reasons,
    })),
    routeCount: analysis.routes.length,
    routesTruncated: analysis.routesTruncated,
    routes: analysis.routes.map((r, i) => ({
      id: r.id,
      label: routeLabelText(norm, r.roomIds, i),
      roomIds: r.roomIds,
      sequenceText: routeSequenceText(norm, r.roomIds),
    })),
    noStartExitRoute: analysis.noStartExitRoute,
  };
}

const STATUS_EMOJI: Record<ReportStatus, string> = {
  'graph-invalid': '🚫 图不受支持，检查中止',
  publishable: '✅ 安排通过全部约束，可发布',
  violations: '⚠️ 待检安排存在约束违规（仅检查，未求解修复）',
  'violations-repaired': '⚠️ 候选安排存在违规；求解器已给出可发布参考解',
  infeasible: '❌ 无解：当前约束与锁定下不存在可行安排，未保存可发布配置',
};

export function renderMarkdown(report: CheckReport, norm: NormalizedConfig): string {
  const L: string[] = [];
  const push = (line = ''): void => {
    L.push(line);
  };

  push(`# 房间事件编排检查报告 · ${report.title}`);
  push();
  push(`- 配置 id：\`${report.configId}\``);
  push(`- 结论：**${STATUS_EMOJI[report.status]}**`);
  if (report.generatedAt) push(`- 生成时间：${report.generatedAt}`);
  push('- 检查器：room-event-orchestrator-checker v1（本地 TypeScript，零运行时依赖）');
  push();

  for (const s of report.summary) push(`> ${s}`);
  if (report.summary.length > 0) push();

  renderGraphSection(report, push);
  if (report.candidate) renderCandidateSection(report, norm, push);
  if (report.solver) renderSolverSection(report, norm, push);
  if (report.diagnosis) renderDiagnosisSection(report, norm, push);
  renderPublishSection(report, push);

  return L.join('\n') + '\n';
}

type Push = (line?: string) => void;

function renderGraphSection(report: CheckReport, push: Push): void {
  const g = report.graph;
  push('## 1. 有向房间图检查');
  push();
  push(`- 房间数：${g.roomCount}（本检查器支持 ≤ ${g.maxRooms} 的无环图）；去重后有向边：${g.edgeCount}`);
  push(`- 有环判定：${g.isDag ? '**无环（DAG）**' : '**存在环（不受支持）**'}`);
  push(`- 起点→出口路线：枚举到 **${g.routeCount}** 条${g.routesTruncated ? '（达到枚举上限，结果截断）' : ''}`);
  push();

  if (g.structuralIssues.length > 0) {
    push('### 结构问题');
    for (const i of g.structuralIssues) push(`- ${i}`);
    push();
  }

  if (g.roomLimitExceeded) {
    push(`> 🚫 房间数 ${g.roomCount} 超过上限 ${g.maxRooms}：路线枚举与 CSP 求解不在本版本支持范围内，请拆分关卡或扩展检查器。`);
    push();
  }

  if (g.cycles.length > 0) {
    push(`### 不支持的环（枚举到 ${g.cycles.length} 个${g.cyclesTruncated ? '，可能已截断' : ''}）`);
    g.cycles.forEach((c, i) => {
      push(`${i + 1}. \`${c.id}\`：${c.sequenceText}${c.truncated ? '（枚举数量上限截断）' : ''}`);
    });
    push();
    push('> 环上路线可能无限绕环，本检查器不对环图做路线约束求解；请策划先消除环（或把环改成带出口的有限循环段）。');
    push();
  } else if (!g.roomLimitExceeded && g.structuralIssues.length === 0) {
    push('- 环检查：未发现环。');
    push();
  }

  if (g.disconnected.length > 0) {
    push(`### 断开的房间（${g.disconnected.length} 个，不在任何起点→出口路线上）`);
    push();
    push('| 房间 id | 标签 | 断开原因 |');
    push('|---|---|---|');
    for (const d of g.disconnected) {
      push(`| \`${d.roomId}\` | ${d.name} | ${d.reasons.join('；')} |`);
    }
    push();
    push('> 断开房间不参与起点→出口路线的约束检查；若它们应是关卡内容，请补边接入主图。');
    push();
  } else if (g.routeCount > 0) {
    push('- 断开房间：无；全部房间都位于至少一条起点→出口路线上。');
    push();
  }

  if (g.noStartExitRoute) {
    push('> 🚫 起点无法到达出口：图中不存在任何 start→exit 路线，无法做路线约束检查。');
    push();
  }

  if (g.routes.length > 0) {
    push('### 实际可走路线（逐条参与约束检查）');
    push();
    g.routes.forEach((r) => {
      push(`- **${r.label}**（\`${r.id}\`，${r.roomIds.length} 个房间）`);
      push(`  - ${r.sequenceText}`);
    });
    push();
    push('> 岔路合回主路后，汇合段及其后的每条路线都会被独立检查；只存在于某条支路上的补给不能弥补另一条路线的窗口空缺。');
    push();
  }
}

function renderCandidateSection(report: CheckReport, norm: NormalizedConfig, push: Push): void {
  const c = report.candidate!;
  push('## 2. 待检安排与种子复现');
  push();
  if (c.source === 'seed') {
    push(`- 安排来源：种子确定性生成；种子输入 \`${String(c.seedInput)}\` → 哈希 \`${c.seedHash}\`；算法 \`${c.algorithm}\``);
    push(`- 复现方式：\`node --experimental-strip-types src/cli.ts reproduce <配置文件> --seed ${String(c.seedInput)}\``);
  } else {
    push('- 安排来源：配置中的 `assignment`（策划/上游给定的现成安排）。');
  }
  push();
  push('| 房间 | 事件 | 成本 | 补给 | 锁定 |');
  push('|---|---|---:|:---:|:---:|');
  for (const [rid, eid] of Object.entries(c.assignment)) {
    const room = norm.roomsById.get(rid);
    const ev = norm.eventsById.get(eid);
    const locked = norm.locks.get(rid) === eid;
    push(
      `| ${room?.name ?? rid}(\`${rid}\`) | ${ev?.name ?? eid}(\`${eid}\`) | ${ev?.cost ?? '?'} | ${ev?.providesSupply ? '是' : '否'} | ${locked ? '🔒' : ''} |`,
    );
  }
  push();

  const countText = Object.entries(c.counts).map(([k, v]) => `${k}×${v}`).join('，') || '无';
  push(`### 违规明细：共 ${c.violations.length} 条（${countText}）`);
  push();
  if (c.violations.length === 0) {
    push('✅ 该安排在全部路线上满足全部约束。');
    push();
    return;
  }
  c.violations.forEach((v, i) => {
    push(`#### V${i + 1} \`${v.code}\` — ${v.title}`);
    push(`- 命中路线：**${v.routeLabel}**（\`${v.routeId}\`）`);
    push(`- 完整路线序列：${v.routeRoomIds.map((id) => `\`${id}\``).join(' → ')}`);
    push(`- 触发条件：${v.trigger}`);
    push();
  });
}

function renderSolverSection(report: CheckReport, norm: NormalizedConfig, push: Push): void {
  const s = report.solver!;
  push('## 3. CSP 求解器（确定性回溯 + 路线感知剪枝）');
  push();
  push(`- 状态：**${s.status}**；搜索节点 ${s.nodes}；剪枝 ${s.pruned}；耗时 ${s.elapsedMs}ms`);
  if (s.solution) {
    push('- 求得可行安排（事件表顺序取值 + MRV 选变量，重复运行结果一致）：');
    if (report.status === 'publishable') {
      push('  > 本场景发布采用第 2 节的种子候选安排（已零违规）；下表是求解器独立给出的参考解，同样满足全部约束，可用于交叉核对。');
    }
    push();
    push('| 房间 | 求解事件 |');
    push('|---|---|');
    for (const room of norm.rooms) {
      const eid = s.solution[room.id];
      if (eid === undefined) continue;
      const ev = norm.eventsById.get(eid);
      push(`| ${room.name}(\`${room.id}\`) | ${ev?.name ?? eid}(\`${eid}\`) |`);
    }
    push();
  } else if (s.status === 'unsat') {
    push('- 已穷尽搜索空间并通过可靠性剪枝：当前锁定与约束下**不存在**可行安排（无解证明）。');
    push();
  } else {
    push('- 达到节点上限，未能在预算内完成证明；请调大 `solver.maxNodes` 或缩小图。');
    push();
  }
}

function renderDiagnosisSection(report: CheckReport, norm: NormalizedConfig, push: Push): void {
  const d = report.diagnosis!;
  push('## 4. 无解诊断：需要策划修改的约束与房间');
  push();
  d.summary.forEach((s) => push(`- ${s}`));
  push();

  d.conflicts.forEach((c) => {
    push(`### ${c.id} [${c.code}] ${c.title}`);
    push(`- 违反规则：${c.constraintRule}`);
    push(`- 结论：${c.message}`);
    if (c.rooms.length > 0) {
      push('- 涉及房间与逐房证据：');
      for (const r of c.rooms) push(`  - ${r.name}(\`${r.roomId}\`)：${r.detail}`);
    }
    for (const rt of c.routes) {
      push(`- 命中路线 **${rt.routeLabel}**（\`${rt.routeId}\`）：`);
      push(`  - 路线序列：${rt.routeRoomIds.map((id) => `\`${id}\``).join(' → ')}`);
      push(`  - 触发条件：${rt.trigger}`);
    }
    push(`- 因果判断：${c.diagnosis}`);
    push();
  });

  if (d.probes.length > 0) {
    push('### 放松探针（逐项修改后重跑求解器，验证是否恢复可解）');
    push();
    push('| 探针 | 修改动作 | 结果 | 搜索节点 |');
    push('|---|---|---|---:|');
    for (const p of d.probes) {
      push(`| \`${p.id}\` | ${p.description} | ${p.resolves ? '✅ 可解' : `❌ 仍无解（${p.solverStatus}）`} | ${p.nodes} |`);
    }
    push();
    if (d.recommendedChanges.length > 0) {
      push('**建议优先尝试（探针已验证）：**');
      d.recommendedChanges.forEach((p, i) => push(`${i + 1}. ${p.description}（\`${p.kind}:${p.target}\`）`));
      push();
    }
    push();
  }
  void norm;
}

function renderPublishSection(report: CheckReport, push: Push): void {
  push(`## ${report.diagnosis ? '5' : '4'}. 发布结论与复查方式`);
  push();
  if (report.status === 'infeasible' || report.status === 'graph-invalid') {
    push('🚫 **未保存为可发布配置。** 请按上文诊断调整约束/锁定/房间事件白名单后重新运行检查。');
    push();
    return;
  }
  if (report.status === 'violations') {
    push('⚠️ 该待检安排未通过约束检查。可用 `solve` 求确定性可行解，或用 `orchestrate` 一次性生成完整报告与发布配置。');
    push();
    return;
  }
  const p = report.published;
  if (p) {
    push(`- 可发布配置已写出：\`${p.fileName ?? '<published>.json'}\``);
    push(`- 安排来源/证明：${p.provenance}`);
    push(`- 安排内容指纹（sha256）：\`${p.contentSha256}\``);
    push(`- 复查命令：\`node --experimental-strip-types src/cli.ts verify ${p.fileName ?? '<published>.json'}\``);
    push('- 同配置同种子可用 `reproduce` 复现生成安排；`verify` 会对发布文件中的安排重跑全部路线约束。');
  }
  push();
}

export function renderJson(report: CheckReport): string {
  return JSON.stringify(report, null, 2);
}

export { countViolations };
