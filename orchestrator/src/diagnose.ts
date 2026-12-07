/**
 * 无解诊断：
 * 1. 静态扫描「无论怎么分配都不可能满足」的约束冲突（补给窗口容量、成本可行域、锁定对冲突），
 *    每个冲突给出约束规则、涉及房间（含逐房证据）与命中路线的完整序列和触发条件；
 * 2. 放松探针：逐个解除锁定 / 移除一类约束 / 给缺补给的房间补补给事件，重跑求解器，
 *    用可执行结果告诉策划「改哪里能恢复可解」。
 */
import type { NormalizedConfig } from './config.ts';
import { constraintLabel } from './config.ts';
import type { GraphAnalysis, Route } from './graph.ts';
import type { SolveResult } from './types.ts';
import { eventRef, eventSummary, roomRef, routeLabelFor, routeSequenceText } from './format.ts';
import { solveAssignment } from './solver.ts';

export interface ConflictRoom {
  roomId: string;
  name: string;
  /** 逐房核对证据 */
  detail: string;
}

export interface ConflictRouteEvidence {
  routeId: string;
  routeLabel: string;
  routeRoomIds: string[];
  trigger: string;
}

export interface Conflict {
  id: string;
  code: string;
  constraintRule: string;
  title: string;
  message: string;
  /** 冲突涉及的房间（去重） */
  rooms: ConflictRoom[];
  /** 命中的路线证据（同一窗口被多条路线共享时会有多条） */
  routes: ConflictRouteEvidence[];
  /** 面向策划的因果解释 */
  diagnosis: string;
}

export type ProbeKind = 'unlock-room' | 'relax-constraint' | 'add-supply-option';

export interface ProbeResult {
  id: string;
  kind: ProbeKind;
  target: string;
  description: string;
  resolves: boolean;
  solverStatus: SolveResult['status'];
  nodes: number;
}

export interface Diagnosis {
  conflicts: Conflict[];
  probes: ProbeResult[];
  /** 经探针验证「改了就能解」的建议，按探针顺序 */
  recommendedChanges: ProbeResult[];
  summary: string[];
}

const PROBE_MAX_NODES = 100_000;

export function diagnoseInfeasible(
  norm: NormalizedConfig,
  analysis: GraphAnalysis,
  solverResult: SolveResult,
): Diagnosis {
  const conflicts = [
    ...scanSupplyWindows(norm, analysis),
    ...scanCostRange(norm, analysis),
    ...scanLockedLocal(norm, analysis),
    ...scanConstraintShape(norm, analysis),
  ];
  conflicts.forEach((c, i) => {
    c.id = `C${i + 1}`;
  });

  const probes = runProbes(norm, analysis, conflicts);
  const recommendedChanges = probes.filter((p) => p.resolves);

  const summary: string[] = [];
  summary.push(
    solverResult.status === 'unsat'
      ? `CSP 求解器遍历 ${solverResult.nodes} 个搜索节点（剪枝 ${solverResult.pruned} 次，${solverResult.elapsedMs}ms）后证明：在当前锁定与约束下不存在可行安排。`
      : `求解器状态为 ${solverResult.status}（节点 ${solverResult.nodes}），静态诊断如下。`,
  );
  summary.push(`静态分析定位到 ${conflicts.length} 个不可满足的约束冲突。`);
  if (recommendedChanges.length > 0) {
    summary.push(`放松探针验证了 ${recommendedChanges.length} 处修改可恢复可解性，见「修改建议」。`);
  } else {
    summary.push('单点放松探针均未能恢复可解性：需要同时调整多处锁定/约束，或修改房间的事件白名单。');
  }

  return { conflicts, probes, recommendedChanges, summary };
}

// ---------------------------------------------------------------- 补给窗口

interface SupplyDraft {
  key: string;
  code: 'supply-window';
  rule: string;
  title: string;
  message: string;
  rooms: Map<string, ConflictRoom>;
  routes: ConflictRouteEvidence[];
  diagnosis: string;
}

function scanSupplyWindows(norm: NormalizedConfig, analysis: GraphAnalysis): Conflict[] {
  const drafts = new Map<string, SupplyDraft>();

  for (const c of norm.constraints) {
    if (c.type !== 'supply-window') continue;
    const rule = constraintLabel(c);

    analysis.routes.forEach((route: Route, ri: number) => {
      const ids = route.roomIds;
      const w = c.windowSize;
      if (w > ids.length) return; // 形状问题由 scanConstraintShape 报告

      for (let start = 0; start + w <= ids.length; start += 1) {
        const win = ids.slice(start, start + w);
        let supplyCapacity = 0;
        let lockedCount = 0;
        let lockedNonSupplyCount = 0;
        let unlockedNoSupplyDomainCount = 0;
        const roomEvidence: string[] = [];
        const roomMap = new Map<string, ConflictRoom>();

        for (const rid of win) {
          const room = norm.roomsById.get(rid)!;
          const lockEid = norm.locks.get(rid);
          if (lockEid) {
            lockedCount += 1;
            const def = norm.eventsById.get(lockEid)!;
            if (def.providesSupply) supplyCapacity += 1;
            else lockedNonSupplyCount += 1;
            const detail = `已锁定为 ${eventSummary(norm, lockEid)}`;
            roomEvidence.push(`${roomRef(norm, rid)}：${detail}`);
            roomMap.set(rid, { roomId: rid, name: room.name, detail });
          } else {
            const supplyOptions = room.allowedEvents.filter((eid) => norm.eventsById.get(eid)?.providesSupply);
            if (supplyOptions.length > 0) {
              supplyCapacity += 1;
              const detail = `未锁定；可放补给事件 ${supplyOptions.map((e) => eventRef(norm, e)).join('、')}`;
              roomEvidence.push(`${roomRef(norm, rid)}：${detail}`);
              roomMap.set(rid, { roomId: rid, name: room.name, detail });
            } else {
              unlockedNoSupplyDomainCount += 1;
              const detail = `未锁定，但 allowedEvents（${room.allowedEvents.map((e) => eventRef(norm, e)).join('、')}）中没有任何补给类事件`;
              roomEvidence.push(`${roomRef(norm, rid)}：${detail}`);
              roomMap.set(rid, { roomId: rid, name: room.name, detail });
            }
          }
        }

        if (supplyCapacity >= c.minSupply) continue;

        const key = `supply-window:${win.join('|')}`;
        const trigger =
          `${routeLabelFor(norm, route, ri)} 的连续窗口（位置 ${start + 1}-${start + w}）：` +
          `${win.map((id) => roomRef(norm, id)).join(' → ')}。` +
          `要求至少 ${c.minSupply} 份补给；该窗口内最多能出现 ${supplyCapacity} 份补给。逐房核对：${roomEvidence.join('；')}。`;

        let diagnosis: string;
        if (lockedCount === w && lockedNonSupplyCount === w) {
          diagnosis =
            `窗口 ${w} 个房间全部被锁定，且锁定的事件全部 providesSupply=false；` +
            `其它房间的安排无法影响这个窗口，因此「任意连续 ${w} 房至少 ${c.minSupply} 份补给」在该路线上必然失败。`;
        } else if (lockedNonSupplyCount > 0 && unlockedNoSupplyDomainCount > 0) {
          diagnosis =
            `窗口内 ${lockedNonSupplyCount} 个房间被锁定为非补给事件，另有 ${unlockedNoSupplyDomainCount} 个未锁定房间的事件白名单不含补给类事件，` +
            `剩余可提供补给的房间数不足以达到 minSupply=${c.minSupply}。需要解锁/改锁、给相关房间增加补给事件，或放宽窗口约束。`;
        } else {
          diagnosis =
            `该窗口在当前锁定与房间事件白名单下，补给容量 ${supplyCapacity} < 要求 ${c.minSupply}；` +
            `即使求解器为所有未锁定房间选择最优事件也无法满足。`;
        }

        const existing = drafts.get(key);
        if (existing) {
          existing.routes.push({
            routeId: route.id,
            routeLabel: routeLabelFor(norm, route, ri),
            routeRoomIds: [...route.roomIds],
            trigger,
          });
          for (const [rid, cr] of roomMap) existing.rooms.set(rid, cr);
        } else {
          drafts.set(key, {
            key,
            code: 'supply-window',
            rule,
            title: '补给窗口存在无法填补的空缺',
            message: `窗口 [${win.map((id) => norm.roomsById.get(id)?.name ?? id).join(', ')}] 补给容量不足（${supplyCapacity}<${c.minSupply}）`,
            rooms: roomMap,
            routes: [{
              routeId: route.id,
              routeLabel: routeLabelFor(norm, route, ri),
              routeRoomIds: [...route.roomIds],
              trigger,
            }],
            diagnosis,
          });
        }
      }
    });
  }

  return [...drafts.values()].map((d) => ({
    id: '',
    code: d.code,
    constraintRule: d.rule,
    title: d.title,
    message: d.message,
    rooms: [...d.rooms.values()],
    routes: d.routes,
    diagnosis: d.diagnosis,
  }));
}

// ---------------------------------------------------------------- 成本区间

function scanCostRange(norm: NormalizedConfig, analysis: GraphAnalysis): Conflict[] {
  const costC = norm.constraints.find((c) => c.type === 'cost-range');
  if (!costC || costC.type !== 'cost-range') return [];
  const conflicts: Conflict[] = [];

  analysis.routes.forEach((route, ri) => {
    let minPossible = 0;
    let maxPossible = 0;
    const roomDetails: ConflictRoom[] = [];
    for (const rid of route.roomIds) {
      const room = norm.roomsById.get(rid)!;
      const lockEid = norm.locks.get(rid);
      if (lockEid) {
        const cost = norm.eventsById.get(lockEid)?.cost ?? 0;
        minPossible += cost;
        maxPossible += cost;
        roomDetails.push({ roomId: rid, name: room.name, detail: `锁定 ${eventRef(norm, lockEid)}，成本固定 ${cost}` });
      } else {
        const costs = room.allowedEvents.map((eid) => norm.eventsById.get(eid)?.cost ?? 0);
        const lo = Math.min(...costs);
        const hi = Math.max(...costs);
        minPossible += lo;
        maxPossible += hi;
        roomDetails.push({
          roomId: rid,
          name: room.name,
          detail: `成本可行域 [${lo}, ${hi}]（候选 ${room.allowedEvents.map((e) => eventRef(norm, e)).join('、')}）`,
        });
      }
    }
    if (minPossible <= costC.max && maxPossible >= costC.min) return; // 区间相交，存在可能

    const below = maxPossible < costC.min;
    const trigger =
      `${routeLabelFor(norm, route, ri)}（${routeSequenceText(norm, route.roomIds)}）在所有房间取最优/最劣成本时，` +
      `总成本可行区间为 [${minPossible}, ${maxPossible}]，与约束区间 [${costC.min}, ${costC.max}] 不相交` +
      `（${below ? `即使全部取最高成本 ${maxPossible} 仍低于下限 ${costC.min}` : `即使全部取最低成本 ${minPossible} 仍高于上限 ${costC.max}`}）。`;

    conflicts.push({
      id: '',
      code: 'cost-range',
      constraintRule: constraintLabel(costC),
      title: below ? '路线成本无论如何都低于区间下限' : '路线成本无论如何都高于区间上限',
      message: `路线 ${route.id} 成本可行域 [${minPossible},${maxPossible}] 与 [${costC.min},${costC.max}] 不相交`,
      rooms: roomDetails,
      routes: [{
        routeId: route.id,
        routeLabel: routeLabelFor(norm, route, ri),
        routeRoomIds: [...route.roomIds],
        trigger,
      }],
      diagnosis: below
        ? '锁定的低成本事件过多/成本区间下限过高：需要提高部分事件成本、放宽下限，或解除相关锁定。'
        : '锁定的高成本事件过多/成本区间上限过低：需要降低部分事件成本、放宽上限，或解除相关锁定。',
    });
  });
  return conflicts;
}

// ---------------------------------------------------------------- 锁定对冲突

function scanLockedLocal(norm: NormalizedConfig, analysis: GraphAnalysis): Conflict[] {
  const conflicts: Conflict[] = [];
  const wantAdjacent = norm.constraints.some((c) => c.type === 'no-adjacent-repeat');
  const wantCooldown = norm.constraints.some((c) => c.type === 'event-cooldown');

  analysis.routes.forEach((route, ri) => {
    const ids = route.roomIds;
    const lockedAt = ids.map((rid) => norm.locks.get(rid));

    if (wantAdjacent) {
      for (let k = 0; k + 1 < ids.length; k += 1) {
        const a = lockedAt[k];
        const b = lockedAt[k + 1];
        if (a && b && a === b) {
          conflicts.push({
            id: '',
            code: 'no-adjacent-repeat',
            constraintRule: constraintLabel({ type: 'no-adjacent-repeat' }),
            title: '两个相邻锁定房间是同一事件',
            message: `${roomRef(norm, ids[k]!)} 与 ${roomRef(norm, ids[k + 1]!)} 均锁定为 ${eventRef(norm, a)}`,
            rooms: [
              { roomId: ids[k]!, name: norm.roomsById.get(ids[k]!)!.name, detail: `锁定 ${eventSummary(norm, a)}` },
              { roomId: ids[k + 1]!, name: norm.roomsById.get(ids[k + 1]!)!.name, detail: `锁定 ${eventSummary(norm, b)}` },
            ],
            routes: [{
              routeId: route.id,
              routeLabel: routeLabelFor(norm, route, ri),
              routeRoomIds: [...ids],
              trigger: `相邻位置 ${k + 1}-${k + 2} 的两个房间都被锁定为 ${eventSummary(norm, a)}，直接违反相邻不重复约束，无解。`,
            }],
            diagnosis: '解除其中一个房间的锁定或改锁为其它事件即可消除该硬冲突。',
          });
        }
      }
    }

    if (wantCooldown) {
      const positions = new Map<string, number[]>();
      lockedAt.forEach((eid, idx) => {
        if (!eid) return;
        const arr = positions.get(eid) ?? [];
        arr.push(idx);
        positions.set(eid, arr);
      });
      for (const [eid, pos] of positions) {
        const cd = norm.eventsById.get(eid)?.cooldownDistance ?? 1;
        for (let k = 1; k < pos.length; k += 1) {
          const prev = pos[k - 1]!;
          const cur = pos[k]!;
          const gap = cur - prev;
          if (gap >= cd) continue;
          conflicts.push({
            id: '',
            code: 'event-cooldown',
            constraintRule: `事件冷却距离（${eventRef(norm, eid)} 要求序号差 >= ${cd}）`,
            title: '锁定事件的冷却距离不足',
            message: `${eventRef(norm, eid)} 在 ${roomRef(norm, ids[prev]!)} 与 ${roomRef(norm, ids[cur]!)} 间序号差 ${gap}<${cd}`,
            rooms: [
              { roomId: ids[prev]!, name: norm.roomsById.get(ids[prev]!)!.name, detail: `锁定 ${eventSummary(norm, eid)}` },
              { roomId: ids[cur]!, name: norm.roomsById.get(ids[cur]!)!.name, detail: `锁定 ${eventSummary(norm, eid)}` },
            ],
            routes: [{
              routeId: route.id,
              routeLabel: routeLabelFor(norm, route, ri),
              routeRoomIds: [...ids],
              trigger: `同一路线上 ${eventSummary(norm, eid)} 出现在位置 ${prev + 1} 与 ${cur + 1}，间隔 ${gap} 小于冷却距离 ${cd}；这些房间均为锁定，无法通过重排规避。`,
            }],
            diagnosis: '解除其中一处锁定、改锁其它事件，或调大/调小事件冷却参数（需策划确认）。',
          });
        }
      }
    }
  });
  return conflicts;
}

// ---------------------------------------------------------------- 约束形状

function scanConstraintShape(norm: NormalizedConfig, analysis: GraphAnalysis): Conflict[] {
  const conflicts: Conflict[] = [];
  for (const c of norm.constraints) {
    if (c.type !== 'supply-window') continue;
    const shortest = analysis.routes.reduce((m, r) => Math.min(m, r.roomIds.length), Number.POSITIVE_INFINITY);
    if (Number.isFinite(shortest) && c.windowSize > shortest) {
      conflicts.push({
        id: '',
        code: 'supply-window',
        constraintRule: constraintLabel(c),
        title: '补给窗口比最短路线还长',
        message: `windowSize=${c.windowSize} > 最短路线房间数 ${shortest}`,
        rooms: [],
        routes: analysis.routes
          .filter((r) => r.roomIds.length < c.windowSize)
          .map((r) => ({
            routeId: r.id,
            routeLabel: routeLabelFor(norm, r, analysis.routes.indexOf(r)),
            routeRoomIds: [...r.roomIds],
            trigger: `路线只有 ${r.roomIds.length} 个房间：${routeSequenceText(norm, r.roomIds)}；窗口大小 ${c.windowSize} 无法在该路线上取到。`,
          })),
        diagnosis: '把 windowSize 调整为不超过最短路线长度，或在图中补充房间使路线变长。',
      });
    }
  }
  return conflicts;
}

// ---------------------------------------------------------------- 放松探针

function runProbes(norm: NormalizedConfig, analysis: GraphAnalysis, conflicts: Conflict[]): ProbeResult[] {
  const probes: ProbeResult[] = [];
  let seq = 0;
  const nextId = (prefix: string) => `P${++seq}-${prefix}`;

  // 1) 逐个解除锁定
  for (const [roomId, eventId] of norm.locks) {
    const locks = new Map(norm.locks);
    locks.delete(roomId);
    const r = solveAssignment(norm, analysis, { locks, maxNodes: PROBE_MAX_NODES });
    probes.push({
      id: nextId('unlock'),
      kind: 'unlock-room',
      target: roomId,
      description: `解除房间「${norm.roomsById.get(roomId)?.name ?? roomId}」的固定事件 ${eventRef(norm, eventId)} 锁定`,
      resolves: r.status === 'solution',
      solverStatus: r.status,
      nodes: r.nodes,
    });
  }

  // 2) 逐类移除约束
  const types = [...new Set(norm.constraints.map((c) => c.type))];
  for (const type of types) {
    const remaining = norm.constraints.filter((c) => c.type !== type);
    const r = solveAssignment(norm, analysis, { constraints: remaining, maxNodes: PROBE_MAX_NODES });
    const rule = norm.constraints.find((c) => c.type === type);
    probes.push({
      id: nextId('relax'),
      kind: 'relax-constraint',
      target: type,
      description: `移除约束「${rule ? constraintLabel(rule) : type}」后重新求解`,
      resolves: r.status === 'solution',
      solverStatus: r.status,
      nodes: r.nodes,
    });
  }

  // 3) 给补给冲突涉及、且白名单不含补给的未锁定房间追加一个补给事件
  const supplyEvent = norm.events.find((e) => e.providesSupply) ?? norm.events.find((e) => e.id === 'supply');
  if (supplyEvent) {
    const candidateRooms = new Set<string>();
    for (const c of conflicts) {
      if (c.code !== 'supply-window') continue;
      for (const room of c.rooms) candidateRooms.add(room.roomId);
    }
    for (const roomId of candidateRooms) {
      const room = norm.roomsById.get(roomId);
      if (!room || norm.locks.has(roomId)) continue;
      const hasSupply = room.allowedEvents.some((eid) => norm.eventsById.get(eid)?.providesSupply);
      if (hasSupply) continue;
      const additions = new Map<string, string[]>([[roomId, [supplyEvent.id]]]);
      const r = solveAssignment(norm, analysis, { domainAdditions: additions, maxNodes: PROBE_MAX_NODES });
      probes.push({
        id: nextId('add-supply'),
        kind: 'add-supply-option',
        target: roomId,
        description: `给房间「${room.name}」的可放事件追加补给类事件 ${eventRef(norm, supplyEvent.id)}`,
        resolves: r.status === 'solution',
        solverStatus: r.status,
        nodes: r.nodes,
      });
    }
  }

  return probes;
}
