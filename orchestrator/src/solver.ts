/**
 * 确定性 CSP 求解器：在拓扑/MRV 顺序上回溯，
 * 每个节点用 constraints.checkPartial 做可靠剪枝；
 * 叶子用全量 evaluateAssignment 权威判定。
 * 候选值按事件表顺序，房间选择按 MRV + 拓扑序 + id，因此结果与运行环境无关、可复查。
 */
import type { NormalizedConfig } from './config.ts';
import type { GraphAnalysis } from './graph.ts';
import { checkPartial, evaluateAssignment } from './constraints.ts';
import type { SolveResult } from './types.ts';

export interface SolveOptions {
  maxNodes?: number;
  /** 覆盖锁定表（诊断探针：解除某个锁定） */
  locks?: ReadonlyMap<string, string>;
  /** 覆盖约束列表（诊断探针：移除某类约束） */
  constraints?: NormalizedConfig['constraints'];
  /** 给某些房间追加可用事件（诊断探针：给缺补给的房间补补给事件） */
  domainAdditions?: ReadonlyMap<string, readonly string[]>;
}

/** 构造每个房间的域（按事件表顺序的候选 id） */
export function buildDomains(
  norm: NormalizedConfig,
  locks: ReadonlyMap<string, string>,
  additions?: ReadonlyMap<string, readonly string[]>,
): Map<string, string[]> {
  const domains = new Map<string, string[]>();
  for (const room of norm.rooms) {
    const locked = locks.get(room.id);
    if (locked) {
      domains.set(room.id, [locked]);
      continue;
    }
    const allowed = new Set(room.allowedEvents);
    for (const extra of additions?.get(room.id) ?? []) allowed.add(extra);
    // 以事件表顺序输出，保证值选择确定性
    const ordered = norm.events.map((e) => e.id).filter((eid) => allowed.has(eid));
    domains.set(room.id, ordered);
  }
  return domains;
}

export function solveAssignment(
  normInput: NormalizedConfig,
  analysis: GraphAnalysis,
  options: SolveOptions = {},
): SolveResult {
  const started = performance.now();
  const norm: NormalizedConfig = options.constraints
    ? { ...normInput, constraints: options.constraints }
    : normInput;
  const locks = options.locks ?? norm.locks;
  const maxNodes = options.maxNodes ?? norm.maxNodes;
  const domains = buildDomains(norm, locks, options.domainAdditions);

  const assigned = new Map<string, string>();
  for (const [roomId, eventId] of locks) assigned.set(roomId, eventId);

  const relevant = [...analysis.relevantRoomIds];
  const topoRank = new Map(analysis.topoOrder.map((id, i) => [id, i]));

  let nodes = 0;
  let pruned = 0;
  // 用 holder 存放叶子解，避免闭包赋值变量在调用后的控制流窄化问题
  const found: { assignment?: Record<string, string> } = {};

  type DfsOutcome = 'found' | 'limit' | 'exhausted';

  /**
   * 深度优先搜索。
   * 返回 'found'（找到可行解，结果在 found.assignment）、'limit'（节点预算耗尽）、
   * 'exhausted'（当前分支无解，可继续尝试其它取值）。
   */
  const dfs = (): DfsOutcome => {
    nodes += 1;
    if (nodes > maxNodes) {
      return 'limit';
    }

    const reasons = checkPartial(norm, analysis, assigned, domains);
    if (reasons.length > 0) {
      pruned += 1;
      return 'exhausted';
    }

    // MRV：未赋值的相关房间中域最小；并列按拓扑序、id
    let pick: string | null = null;
    let pickSize = Infinity;
    let pickRank = Infinity;
    for (const rid of relevant) {
      if (assigned.has(rid)) continue;
      const size = domains.get(rid)?.length ?? 0;
      let rank = topoRank.get(rid);
      if (rank === undefined) rank = Number.MAX_SAFE_INTEGER - 1;
      if (
        size < pickSize ||
        (size === pickSize && (rank < pickRank || (rank === pickRank && (pick === null || rid < pick))))
      ) {
        pick = rid;
        pickSize = size;
        pickRank = rank;
      }
    }

    if (pick === null) {
      // 所有路线房间已赋值：权威全量校验
      const record: Record<string, string> = {};
      for (const [rid, eid] of assigned) record[rid] = eid;
      const violations = evaluateAssignment(norm, analysis, record);
      if (violations.length === 0) {
        found.assignment = record;
        return 'found';
      }
      pruned += 1;
      return 'exhausted';
    }

    for (const eid of domains.get(pick) ?? []) {
      assigned.set(pick, eid);
      const outcome = dfs();
      assigned.delete(pick);
      if (outcome !== 'exhausted') return outcome;
    }
    return 'exhausted';
  };

  const outcome = dfs();
  const elapsedMs = Math.round(performance.now() - started);

  if (outcome === 'limit' || !found.assignment) {
    if (outcome === 'limit') {
      return { status: 'limit', nodes, pruned, elapsedMs };
    }
    return { status: 'unsat', nodes, pruned, elapsedMs };
  }

  // 补全不在任何路线上的房间（取域内首选；锁定房间已在 record 中）
  const full: Record<string, string> = { ...found.assignment };
  for (const room of norm.rooms) {
    if (full[room.id] === undefined) {
      full[room.id] = domains.get(room.id)?.[0] ?? room.allowedEvents[0]!;
    }
  }
  return { status: 'solution', assignment: full, nodes, pruned, elapsedMs };
}
