/**
 * 校验器顶层 API：关卡输入 → 定点解析 → 时空搜索 → 同输入重放 → 报告。
 * CLI 与浏览器 Worker 都只调用这里，保证两端结论与回放同源。
 */

import { ENGINE_NAME, ENGINE_VERSION } from './types.js';
import type { Frame, LevelFile, ValidationReport, WaitSegment } from './types.js';
import { fingerprintInput } from './hash.js';
import { resolveLevel } from './level.js';
import { replay } from './physics.js';
import { searchLevel } from './search.js';
import {
  buildBlockedGroups,
  buildLastReachable,
  buildReachableSample,
  computeWaitSegments,
} from './diagnostics.js';

export interface ValidateOptions {
  /** 注入计时（测试可用）；默认 performance.now */
  now?: () => number;
}

/** 计算一份关卡输入（含搜索预算默认值）的指纹；UI 用它做过期判定 */
export function fingerprintLevel(level: LevelFile): string {
  const input = resolveLevel(level);
  return fingerprintInput(level, input.search);
}

export function validateLevel(level: LevelFile, options: ValidateOptions = {}): ValidationReport {
  const now = options.now ?? ((): number => (typeof performance !== 'undefined' ? performance.now() : Date.now()));
  const t0 = now();

  // 1) 解析为定点输入（报告与回放共用的快照）
  const input = resolveLevel(level);
  const fingerprint = fingerprintInput(level, input.search);

  // 2) 时空 BFS
  const outcome = searchLevel(input);

  // 3) 用同一输入重放找到的动作序列（独立复验；帧直接进报告供浏览器步进）
  let frames: Frame[] = [];
  let waitSegments: WaitSegment[] = [];
  if (outcome.verdict === 'found' && outcome.actions) {
    frames = replay(input, outcome.actions);
    waitSegments = computeWaitSegments(outcome.actions, frames, input);
  }

  const elapsedMs = Math.round((now() - t0) * 100) / 100;

  const blockedGroups = buildBlockedGroups(input, outcome);
  const lastReachable = outcome.verdict === 'found' ? [] : buildLastReachable(input, outcome);
  const reachableSample = buildReachableSample(input, outcome);

  const route =
    outcome.verdict === 'found' && outcome.actions !== null && outcome.exitTick !== null
      ? {
          actions: outcome.actions,
          lengthTicks: outcome.actions.length,
          duration: outcome.actions.length * input.dt,
          exitTick: outcome.exitTick,
          waitSegments,
        }
      : null;

  return {
    schemaVersion: 1,
    engineVersion: `${ENGINE_NAME}@${ENGINE_VERSION}`,
    inputFingerprint: fingerprint,
    levelId: level.id,
    levelName: level.name,
    verdict: outcome.verdict,
    summary: buildSummary(level.name, outcome.verdict, route, outcome, blockedGroups.length),
    stats: {
      elapsedMs,
      exploredNodes: outcome.stats.exploredNodes,
      expandedNodes: outcome.stats.expandedNodes,
      transitions: outcome.stats.transitions,
      ticksExplored: outcome.stats.ticksExplored,
    },
    input,
    route,
    frames,
    diagnostics: {
      blockedGroups,
      lastReachable,
      reachableSample,
      reachableCount: outcome.stats.exploredNodes,
      proof: outcome.proof ?? undefined,
      limit: outcome.limit ?? undefined,
    },
    warnings: [...input.warnings],
  };
}

function buildSummary(
  name: string,
  verdict: ValidationReport['verdict'],
  route: ValidationReport['route'],
  outcome: ReturnType<typeof searchLevel>,
  blockedBarrierKinds: number,
): string {
  if (verdict === 'found' && route) {
    const waitTotal = route.waitSegments.reduce((acc, s) => acc + s.duration, 0);
    const movingWait = route.waitSegments
      .filter((s) => s.onMovingPlatform)
      .reduce((acc, s) => acc + s.duration, 0);
    return (
      `「${name}」找到可重放路线：${route.lengthTicks} 步 / ${route.duration.toFixed(2)}s 到达出口` +
      `（时限内）；其中原地随动等待合计 ${waitTotal.toFixed(2)}s，` +
      `发生在周期台面上的等待 ${movingWait.toFixed(2)}s。`
    );
  }
  if (verdict === 'impossible') {
    const proof = outcome.proof;
    const reason =
      proof?.kind === 'deadline'
        ? `已枚举完时限内全部 ${proof.ticksExplored} 个时间步层`
        : '可达时空状态已在时限前全部穷尽';
    return (
      `「${name}」确证在时限内无路：${reason}，共访问 ${proof?.reachableStates ?? outcome.stats.exploredNodes} 个时空状态、` +
      `展开 ${outcome.stats.transitions} 次动作转移，仍未到达出口；有 ${blockedBarrierKinds} 个挡板产生了实际被挡路段。`
    );
  }
  const limit = outcome.limit;
  return (
    `「${name}」搜索受限，不能判定有无路线：达到 ${limit?.kind ?? 'budget'}=${limit?.value ?? '?'} 预算` +
    `（已探索 ${limit?.exploredNodes ?? outcome.stats.exploredNodes} 个状态、${limit?.ticksExplored ?? outcome.stats.ticksExplored} 步）。` +
    `可提高 search.maxNodes、减小 tick.dt 或精简关卡后重试。`
  );
}
