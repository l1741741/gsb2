/**
 * 有向房间图分析：
 * - 结构校验（端点、自环等）；
 * - 不支持的环：在 <=18 房间范围内枚举初等环并给出房间序列；
 * - 断开的房间：不在任何 start->exit 路线上的房间，区分「起点不可达」「到不了出口」；
 * - 无环图上枚举全部 start->exit 简单路线（18 个房间的完全 DAG 最多 2^16=65536 条）；
 * - 给出拓扑序，供种子生成与求解器使用。
 */
import type { GraphDef, RoomDef } from './types.ts';
import { MAX_ROOMS } from './config.ts';

export interface Route {
  id: string;
  /** 路线房间序列（含起点与出口） */
  roomIds: string[];
  /** 路线经过的有向边 key `from->to` */
  edgeKeys: string[];
}

export interface CycleInfo {
  id: string;
  /** 环上房间序列，首尾同 id（如 ['a','b','a']；自环为 ['a','a']） */
  roomIds: string[];
  edgeKeys: string[];
  truncated?: boolean;
}

export interface StructuralIssue {
  code: string;
  message: string;
}

export interface DisconnectedRoom {
  roomId: string;
  name: string;
  role?: RoomDef['role'];
  reachableFromStart: boolean;
  canReachExit: boolean;
  reasons: string[];
}

export interface GraphAnalysis {
  roomCount: number;
  edgeCount: number;
  maxRooms: number;
  roomLimitExceeded: boolean;
  structuralIssues: StructuralIssue[];
  /** 去重后的邻接表（按房间 id 排序，保证遍历确定性） */
  adjacency: Map<string, string[]>;
  reverseAdjacency: Map<string, string[]>;
  isDag: boolean;
  cycles: CycleInfo[];
  cyclesTruncated: boolean;
  startReachable: Set<string>;
  exitReaching: Set<string>;
  disconnected: DisconnectedRoom[];
  routes: Route[];
  routesTruncated: boolean;
  /** 出现在至少一条 start->exit 路线上的房间 */
  relevantRoomIds: Set<string>;
  /** 出现在至少一条路线上的边 key */
  relevantEdgeKeys: Set<string>;
  /** Kahn 拓扑序（零入度节点按 id 取最小）；含环时仅含已排序节点 */
  topoOrder: string[];
  noStartExitRoute: boolean;
}

export const edgeKey = (from: string, to: string): string => `${from}->${to}`;

const MAX_CYCLES_REPORT = 64;
const MAX_ROUTES = 100_000;

export function analyzeGraph(graph: GraphDef, maxRooms: number = MAX_ROOMS): GraphAnalysis {
  const roomIds = graph.rooms.map((r) => r.id);
  const roomSet = new Set(roomIds);
  const structuralIssues: StructuralIssue[] = [];

  if (new Set(roomIds).size !== roomIds.length) {
    structuralIssues.push({ code: 'duplicate-room', message: '房间 id 存在重复' });
  }
  for (const edge of graph.edges) {
    if (!roomSet.has(edge.from)) {
      structuralIssues.push({ code: 'missing-edge-from', message: `边 ${edgeKey(edge.from, edge.to)} 的起点房间不存在` });
    }
    if (!roomSet.has(edge.to)) {
      structuralIssues.push({ code: 'missing-edge-to', message: `边 ${edgeKey(edge.from, edge.to)} 的终点房间不存在` });
    }
    if (edge.from === edge.to) {
      structuralIssues.push({ code: 'self-loop', message: `房间 ${edge.from} 存在自环边` });
    }
  }
  if (!roomSet.has(graph.startId)) {
    structuralIssues.push({ code: 'missing-start', message: `起点 ${graph.startId} 不存在` });
  }
  if (!roomSet.has(graph.exitId)) {
    structuralIssues.push({ code: 'missing-exit', message: `出口 ${graph.exitId} 不存在` });
  }

  // 去重邻接表（保留边的确定性顺序：按终点 id 排序）
  const adjacency = new Map<string, Set<string>>();
  const reverseAdjacency = new Map<string, Set<string>>();
  for (const id of roomIds) {
    adjacency.set(id, new Set());
    reverseAdjacency.set(id, new Set());
  }
  let edgeCount = 0;
  for (const edge of graph.edges) {
    if (!roomSet.has(edge.from) || !roomSet.has(edge.to)) continue;
    const out = adjacency.get(edge.from)!;
    if (!out.has(edge.to)) {
      out.add(edge.to);
      edgeCount += 1;
    }
    reverseAdjacency.get(edge.to)!.add(edge.from);
  }
  const adj = new Map<string, string[]>();
  const radj = new Map<string, string[]>();
  for (const id of roomIds) {
    adj.set(id, [...adjacency.get(id)!].sort());
    radj.set(id, [...reverseAdjacency.get(id)!].sort());
  }

  const roomLimitExceeded = roomIds.length > maxRooms;

  // ---- 可达性（BFS，环也能正确处理） ----
  const startReachable = bfs(graph.startId, adj, roomSet);
  const exitReaching = bfs(graph.exitId, radj, roomSet);

  // ---- 拓扑 / DAG 判定 ----
  const topoOrder = topoSort(roomIds, adj);
  const isDag = topoOrder.length === roomIds.length && !structuralIssues.some((i) => i.code === 'self-loop');

  // ---- 环枚举（仅在房间数范围内尝试；超限也给出 Kahn 结论但不枚举） ----
  let cycles: CycleInfo[] = [];
  let cyclesTruncated = false;
  if (!isDag && !roomLimitExceeded && structuralIssues.length === 0) {
    const found = enumerateCycles(roomIds, adj);
    cycles = found.cycles;
    cyclesTruncated = found.truncated;
  } else if (!isDag && !roomLimitExceeded) {
    // 有结构问题（如自环已计入 issues）时补一个自环/回边提示
    cycles = collectBackEdgeCycles(roomIds, adj);
  }

  // ---- 断开房间 ----
  const nameOf = new Map(graph.rooms.map((r) => [r.id, r]));
  const disconnected: DisconnectedRoom[] = [];
  for (const id of roomIds) {
    const fromStart = startReachable.has(id);
    const toExit = exitReaching.has(id);
    if (fromStart && toExit) continue;
    const reasons: string[] = [];
    if (!fromStart) reasons.push('从起点 start 沿有向边不可达');
    if (!toExit) reasons.push('沿有向边无法到达出口 exit（死路/孤岛分支）');
    const room = nameOf.get(id);
    disconnected.push({
      roomId: id,
      name: room?.name ?? id,
      role: room?.role,
      reachableFromStart: fromStart,
      canReachExit: toExit,
      reasons,
    });
  }

  // ---- 路线枚举（仅在受支持的无环小图上） ----
  const routes: Route[] = [];
  let routesTruncated = false;
  const relevantRoomIds = new Set<string>();
  const relevantEdgeKeys = new Set<string>();
  const canEnumerate =
    isDag && !roomLimitExceeded && structuralIssues.length === 0 &&
    roomSet.has(graph.startId) && roomSet.has(graph.exitId);

  if (canEnumerate) {
    const walk = (u: string, path: string[], edgePath: string[]): boolean => {
      if (routes.length >= MAX_ROUTES) return true; // 通知截断
      if (u === graph.exitId) {
        const routeId = `route-${routes.length + 1}`;
        routes.push({ id: routeId, roomIds: [...path], edgeKeys: [...edgePath] });
        for (const rid of path) relevantRoomIds.add(rid);
        for (const k of edgePath) relevantEdgeKeys.add(k);
        return false;
      }
      for (const v of adj.get(u) ?? []) {
        if (path.includes(v)) continue; // DAG 下不会发生，保险
        path.push(v);
        edgePath.push(edgeKey(u, v));
        const stop = walk(v, path, edgePath);
        edgePath.pop();
        path.pop();
        if (stop) return true;
      }
      return false;
    };
    routesTruncated = walk(graph.startId, [graph.startId], []) === true || routes.length >= MAX_ROUTES;
  }

  const noStartExitRoute = canEnumerate && routes.length === 0;

  return {
    roomCount: roomIds.length,
    edgeCount,
    maxRooms,
    roomLimitExceeded,
    structuralIssues,
    adjacency: adj,
    reverseAdjacency: radj,
    isDag,
    cycles,
    cyclesTruncated,
    startReachable,
    exitReaching,
    disconnected,
    routes,
    routesTruncated,
    relevantRoomIds,
    relevantEdgeKeys,
    topoOrder,
    noStartExitRoute,
  };
}

function bfs(start: string, adj: Map<string, string[]>, roomSet: Set<string>): Set<string> {
  const seen = new Set<string>();
  if (!roomSet.has(start)) return seen;
  const queue = [start];
  seen.add(start);
  while (queue.length > 0) {
    const u = queue.shift()!;
    for (const v of adj.get(u) ?? []) {
      if (!seen.has(v)) {
        seen.add(v);
        queue.push(v);
      }
    }
  }
  return seen;
}

/** Kahn 拓扑排序；零入度节点按 id 字典序取，保证确定性 */
function topoSort(ids: string[], adj: Map<string, string[]>): string[] {
  const indeg = new Map<string, number>();
  for (const id of ids) indeg.set(id, 0);
  for (const u of ids) {
    for (const v of adj.get(u) ?? []) indeg.set(v, (indeg.get(v) ?? 0) + 1);
  }
  const zero = ids.filter((id) => (indeg.get(id) ?? 0) === 0).sort();
  const order: string[] = [];
  while (zero.length > 0) {
    const u = zero.shift()!;
    order.push(u);
    for (const v of adj.get(u) ?? []) {
      const d = (indeg.get(v) ?? 0) - 1;
      indeg.set(v, d);
      if (d === 0) {
        zero.push(v);
        zero.sort();
      }
    }
  }
  return order;
}

/**
 * 枚举初等环：以环中最小下标节点为根，只走下标不小于根的节点，
 * 每个初等环恰好报告一次。数量超过上限即截断。
 */
function enumerateCycles(
  ids: string[],
  adj: Map<string, string[]>,
): { cycles: CycleInfo[]; truncated: boolean } {
  const index = new Map(ids.map((id, i) => [id, i]));
  const cycles: CycleInfo[] = [];
  let truncated = false;

  for (let rootIdx = 0; rootIdx < ids.length && !truncated; rootIdx += 1) {
    const root = ids[rootIdx]!;
    const path: string[] = [root];
    const onPath = new Set<string>([root]);

    const record = (closing: string) => {
      const cycleRooms = [...path, closing];
      const keys: string[] = [];
      for (let i = 0; i < path.length; i += 1) {
        keys.push(edgeKey(path[i]!, path[i + 1] ?? closing));
      }
      cycles.push({ id: `cycle-${cycles.length + 1}`, roomIds: cycleRooms, edgeKeys: keys });
      if (cycles.length >= MAX_CYCLES_REPORT) truncated = true;
    };

    const dfs = (u: string): void => {
      if (truncated) return;
      for (const v of adj.get(u) ?? []) {
        const vi = index.get(v);
        if (vi === undefined || vi < rootIdx) continue; //  canonical：只保留 >= 根下标的顶点
        if (v === root) {
          if (path.length >= 1) record(root); // 自环 path=[root] 也成立
          if (truncated) return;
        } else if (!onPath.has(v)) {
          onPath.add(v);
          path.push(v);
          dfs(v);
          path.pop();
          onPath.delete(v);
          if (truncated) return;
        }
      }
    };
    dfs(root);
  }
  return { cycles, truncated };
}

/** 结构不完整时的兜底环提示：找任意回边 */
function collectBackEdgeCycles(ids: string[], adj: Map<string, string[]>): CycleInfo[] {
  const cycles: CycleInfo[] = [];
  const color = new Map<string, 0 | 1 | 2>(ids.map((id) => [id, 0]));
  const stack: string[] = [];
  const dfs = (u: string): void => {
    color.set(u, 1);
    stack.push(u);
    for (const v of adj.get(u) ?? []) {
      if (!color.has(v)) continue;
      if (color.get(v) === 1) {
        const idx = stack.indexOf(v);
        const rooms = stack.slice(idx).concat(v);
        const keys: string[] = [];
        for (let i = idx; i < stack.length; i += 1) {
          keys.push(edgeKey(stack[i]!, stack[i + 1] ?? v));
        }
        cycles.push({ id: `cycle-${cycles.length + 1}`, roomIds: rooms, edgeKeys: keys });
        if (cycles.length >= MAX_CYCLES_REPORT) return;
      } else if (color.get(v) === 0) {
        dfs(v);
      }
    }
    stack.pop();
    color.set(u, 2);
  };
  for (const id of ids) {
    if (color.get(id) === 0) dfs(id);
    if (cycles.length >= MAX_CYCLES_REPORT) break;
  }
  return cycles;
}
