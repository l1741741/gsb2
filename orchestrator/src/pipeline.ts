/**
 * 编排流水线：输入原始 CheckConfig，产出 CheckReport 与（仅在存在可行安排时）发布配置。
 * 关键纪律：
 * - 图不支持（超房间上限/环/结构错误/无起点到出口路线）→ graph-invalid，退出码 2；
 * - 候选安排（种子生成或配置内 assignment）有违规但求解器有解 → violations-repaired，
 *   报告保留候选违规明细，发布求解器参考解；
 * - 求解器证明无解 → infeasible，附带诊断与探针，**不产出 publishedConfig**，退出码 3；
 * - 候选安排直接通过 → publishable，发布候选安排（种子场景下即「同配置同种子」的复现安排）。
 */
import type { CheckConfig } from './types.ts';
import { normalizeConfig, type NormalizedConfig } from './config.ts';
import { analyzeGraph } from './graph.ts';
import { evaluateAssignment, countViolations } from './constraints.ts';
import { generateArrangement, GENERATOR_ALGORITHM } from './generate.ts';
import { solveAssignment } from './solver.ts';
import { diagnoseInfeasible } from './diagnose.ts';
import {
  buildGraphView,
  contentFingerprint,
  type CheckReport,
  type PublishedConfig,
  type ReportStatus,
} from './report.ts';

export interface PipelineOptions {
  /** 覆盖种子（CLI --seed） */
  seedOverride?: number | string;
  /** 报告时间戳（测试可注入固定值；CLI 传 new Date().toISOString()） */
  now?: string | null;
  /** 发布文件名（CLI 按 outDir/id 决定后回填到报告） */
  publishedFileName?: string;
}

export interface PipelineResult {
  norm: NormalizedConfig;
  report: CheckReport;
  publishedConfig?: PublishedConfig;
  exitCode: 0 | 2 | 3;
}

export function runPipeline(raw: CheckConfig, options: PipelineOptions = {}): PipelineResult {
  const norm = normalizeConfig(raw);
  const analysis = analyzeGraph(norm.raw.graph); // 产品边界：最多 18 个房间
  // 房间上限固定为产品边界 18（config.solver.maxNodes 不影响图上限）
  const graph = buildGraphView(norm, analysis);

  const blockers: string[] = [];
  if (graph.structuralIssues.length > 0) blockers.push('图存在结构问题（引用缺失/自环等）');
  if (graph.roomLimitExceeded) blockers.push(`房间数 ${graph.roomCount} 超过支持上限 ${graph.maxRooms}`);
  if (!graph.isDag) blockers.push(`图含 ${graph.cycles.length} 个已枚举环，环图不在本检查器支持范围`);
  if (graph.noStartExitRoute) blockers.push('不存在 start→exit 路线');

  const baseReport: CheckReport = {
    tool: 'room-event-orchestrator-checker',
    reportVersion: 1,
    generatedAt: options.now === undefined ? null : options.now,
    configId: norm.id,
    title: norm.title,
    status: 'graph-invalid',
    summary: [],
    graph,
  };

  if (blockers.length > 0) {
    baseReport.summary = [
      '图检查未通过，按要求先处理图问题，不进行路线约束求解。',
      ...blockers.map((b) => ` blocker: ${b}`),
    ];
    return { norm, report: baseReport, exitCode: 2 };
  }

  // ---- 候选安排：配置自带 assignment，否则按种子确定性生成 ----
  let candidateAssignment: Record<string, string>;
  let candidateSource: 'seed' | 'assignment';
  let seedInfo: Pick<NonNullable<CheckReport['candidate']>, 'seedInput' | 'seedHash' | 'algorithm'> | undefined;
  let trace;

  if (norm.assignment) {
    candidateAssignment = { ...norm.assignment };
    candidateSource = 'assignment';
  } else {
    const generated = generateArrangement(norm, analysis, options.seedOverride);
    candidateAssignment = generated.assignment;
    candidateSource = 'seed';
    seedInfo = { seedInput: generated.seedInput, seedHash: generated.seedHash, algorithm: generated.algorithm };
    trace = generated.trace;
  }

  const candidateViolations = evaluateAssignment(norm, analysis, candidateAssignment);
  const candidateCounts = countViolations(candidateViolations);

  // ---- 求解器：判断约束系统是否存在可行安排 ----
  const solverResult = solveAssignment(norm, analysis);

  const report: CheckReport = {
    ...baseReport,
    candidate: {
      source: candidateSource,
      ...seedInfo,
      assignment: candidateAssignment,
      trace,
      violations: candidateViolations,
      counts: candidateCounts,
    },
    solver: {
      status: solverResult.status,
      nodes: solverResult.nodes,
      pruned: solverResult.pruned,
      elapsedMs: solverResult.elapsedMs,
      solution: solverResult.assignment,
    },
  };

  const candidateOk = candidateViolations.length === 0;

  if (solverResult.status === 'solution' && solverResult.assignment) {
    let publishedAssignment: Record<string, string>;
    let provenance: string;
    let status: ReportStatus;

    if (candidateOk && allRoomsCovered(norm, candidateAssignment)) {
      publishedAssignment = candidateAssignment;
      status = 'publishable';
      provenance =
        candidateSource === 'seed'
          ? `seeded-generator(${GENERATOR_ALGORITHM}, seed=${String(seedInfo?.seedInput ?? norm.seed)})`
          : 'config-assignment；已通过全部路线约束';
    } else {
      // 候选有违规（或未覆盖全部房间）：发布求解器的确定性参考解
      publishedAssignment = solverResult.assignment;
      status = 'violations-repaired';
      provenance = `csp-solver(deterministic MRV+backtracking, nodes=${solverResult.nodes}, pruned=${solverResult.pruned})`;
    }

    const sha = contentFingerprint(publishedAssignment);
    report.status = status;
    report.published = {
      assignment: publishedAssignment,
      provenance,
      contentSha256: sha,
      fileName: options.publishedFileName,
    };
    report.summary = [
      status === 'publishable'
        ? `候选安排（${candidateSource === 'seed' ? `种子 ${String(seedInfo?.seedInput ?? norm.seed)}` : '配置 assignment'}）在 ${analysis.routes.length} 条路线上通过全部约束，共 0 条违规。`
        : `候选安排存在 ${candidateViolations.length} 条违规（${Object.entries(candidateCounts).map(([k, v]) => `${k}×${v}`).join('，')}）；求解器在 ${solverResult.nodes} 个节点内找到可行参考解，已作为可复查配置输出。`,
      `图：${analysis.roomCount} 房间 / ${analysis.routes.length} 条 start→exit 路线 / ${analysis.disconnected.length} 个断开房间 / 0 环。`,
    ];

    const publishedConfig: PublishedConfig = {
      ...norm.raw,
      seed: norm.seed,
      assignment: publishedAssignment,
      published: {
        tool: 'room-event-orchestrator-checker',
        reportVersion: 1,
        generatedAt: options.now ?? null,
        provenance,
        contentSha256: sha,
      },
    };
    return { norm, report, publishedConfig, exitCode: 0 };
  }

  // ---- 无解 / 搜索受限：诊断，不发布 ----
  const diagnosis = diagnoseInfeasible(norm, analysis, solverResult);
  report.status = 'infeasible';
  report.diagnosis = diagnosis;
  report.summary = [
    `候选安排有 ${candidateViolations.length} 条违规；求解器未能找到可行安排（${solverResult.status}）。`,
    ...diagnosis.summary,
    '按要求：本次不保存为可发布配置。',
  ];
  return { norm, report, exitCode: 3 };
}

function allRoomsCovered(norm: NormalizedConfig, assignment: Record<string, string>): boolean {
  return norm.rooms.every((r) => typeof assignment[r.id] === 'string');
}

/** 仅做「检查一份安排」（verify/check 命令用），返回违规与图视图 */
export function inspectAssignment(
  raw: CheckConfig,
  assignment: Record<string, string>,
  seedMeta?: { seedInput?: number | string; seedHash?: number; algorithm?: string },
): {
  norm: NormalizedConfig;
  analysis: ReturnType<typeof analyzeGraph>;
  violations: ReturnType<typeof evaluateAssignment>;
  report: CheckReport;
  exitCode: 0 | 2 | 3;
} {
  const norm = normalizeConfig(raw);
  const analysis = analyzeGraph(norm.raw.graph);
  const graph = buildGraphView(norm, analysis);
  const blockers: string[] = [];
  if (graph.structuralIssues.length > 0) blockers.push('图存在结构问题');
  if (graph.roomLimitExceeded) blockers.push('房间数超过 18 上限');
  if (!graph.isDag) blockers.push('图含环');
  if (graph.noStartExitRoute) blockers.push('无 start→exit 路线');

  const violations = blockers.length === 0 ? evaluateAssignment(norm, analysis, assignment) : [];
  const report: CheckReport = {
    tool: 'room-event-orchestrator-checker',
    reportVersion: 1,
    generatedAt: null,
    configId: norm.id,
    title: norm.title,
    status: blockers.length > 0 ? 'graph-invalid' : violations.length === 0 ? 'publishable' : 'violations',
    summary: blockers.length > 0 ? blockers : [`检查 ${analysis.routes.length} 条路线，违规 ${violations.length} 条`],
    graph,
    candidate: {
      source: raw.assignment ? 'assignment' : 'seed',
      ...(seedMeta ?? {}),
      assignment,
      violations,
      counts: countViolations(violations),
    },
  };
  return {
    norm,
    analysis,
    violations,
    report,
    exitCode: blockers.length > 0 ? 2 : violations.length === 0 ? 0 : 3,
  };
}
