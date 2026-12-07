/**
 * 约束求值：对每条 start->exit 路线独立检查全部约束，
 * 每条违规都携带完整路线房间序列、触发窗口/位置与可逐步核对的触发条件。
 *
 * 另提供 checkPartial：供 CSP 求解器在部分赋值时做可靠剪枝
 * （只在「按当前域已不可能满足」时返回违规）。
 */
import type { NormalizedConfig } from './config.ts';
import type { GraphAnalysis, Route } from './graph.ts';
import type { Violation, ViolationLocation } from './types.ts';
import { eventRef, eventSummary, roomRef, routeLabelFor, routeSequenceText } from './format.ts';

export interface ViolationCounts {
  [code: string]: number;
}

export function countViolations(violations: readonly Violation[]): ViolationCounts {
  const counts: ViolationCounts = {};
  for (const v of violations) counts[v.code] = (counts[v.code] ?? 0) + 1;
  return counts;
}

/** 对一份完整安排做全量检查 */
export function evaluateAssignment(
  norm: NormalizedConfig,
  analysis: GraphAnalysis,
  assignment: Record<string, string>,
): Violation[] {
  const violations: Violation[] = [];
  analysis.routes.forEach((route, i) => {
    evaluateRouteFull(norm, route, i, assignment, violations);
  });
  return violations;
}

function baseViolation(
  norm: NormalizedConfig,
  route: Route,
  routeIndex: number,
  code: Violation['code'],
  title: string,
  message: string,
  trigger: string,
  location: Violation['location'],
  evidence?: Record<string, unknown>,
): Violation {
  return {
    code,
    title,
    message,
    routeId: route.id,
    routeLabel: routeLabelFor(norm, route, routeIndex),
    routeRoomIds: [...route.roomIds],
    location,
    trigger,
    evidence,
  };
}

function roomEventLine(norm: NormalizedConfig, roomId: string, eventId: string | undefined): string {
  if (!eventId) return `${roomRef(norm, roomId)} = （未分配事件）`;
  return `${roomRef(norm, roomId)} = ${eventSummary(norm, eventId)}`;
}

function evaluateRouteFull(
  norm: NormalizedConfig,
  route: Route,
  routeIndex: number,
  assignment: Record<string, string>,
  out: Violation[],
): void {
  const ids = route.roomIds;
  const events = ids.map((rid) => assignment[rid]);
  const has = (type: string) => norm.constraints.some((c) => c.type === type);

  // 未分配房间
  ids.forEach((rid, i) => {
    if (events[i] === undefined) {
      out.push(
        baseViolation(
          norm, route, routeIndex, 'missing-assignment',
          '房间未分配事件',
          `路线 ${routeLabelFor(norm, route, routeIndex)} 上的房间 ${roomRef(norm, rid)} 没有事件安排`,
          `房间序列 ${routeSequenceText(norm, ids)} 中位置 ${i + 1} 的 ${roomRef(norm, rid)} 缺少 eventId`,
          { kind: 'pair', startIndex: i, endIndex: i, roomIds: [rid] },
        ),
      );
    }
  });

  // ---- 相邻不重复 ----
  if (has('no-adjacent-repeat')) {
    for (let i = 0; i + 1 < ids.length; i += 1) {
      const a = events[i];
      const b = events[i + 1];
      if (a && b && a === b) {
        out.push(
          baseViolation(
            norm, route, routeIndex, 'no-adjacent-repeat',
            '相邻房间重复同一事件',
            `${roomRef(norm, ids[i]!)} 与 ${roomRef(norm, ids[i + 1]!)} 连续放置了 ${eventRef(norm, a)}`,
            `沿路线相邻位置 ${i + 1}-${i + 2}：${roomEventLine(norm, ids[i]!, a)}；${roomEventLine(norm, ids[i + 1]!, b)}。` +
              `「相邻房间不能重复事件」要求两个相邻房间事件类型不同。`,
            { kind: 'pair', startIndex: i, endIndex: i + 1, roomIds: [ids[i]!, ids[i + 1]!] },
            { positions: [i + 1, i + 2], eventId: a },
          ),
        );
      }
    }
  }

  // ---- 事件冷却距离 ----
  if (has('event-cooldown')) {
    const positions = new Map<string, number[]>();
    events.forEach((eid, i) => {
      if (!eid) return;
      const arr = positions.get(eid) ?? [];
      arr.push(i);
      positions.set(eid, arr);
    });
    for (const [eid, pos] of positions) {
      const def = norm.eventsById.get(eid);
      const cd = def?.cooldownDistance ?? 1;
      for (let k = 1; k < pos.length; k += 1) {
        const prev = pos[k - 1]!;
        const cur = pos[k]!;
        const gap = cur - prev;
        if (gap < cd) {
          out.push(
            baseViolation(
              norm, route, routeIndex, 'event-cooldown',
              '事件冷却距离不足',
              `${eventRef(norm, eid)} 在路线位置 ${prev + 1} 与 ${cur + 1} 重复，序号差 ${gap} < 冷却距离 ${cd}`,
              `同一事件 ${eventSummary(norm, eid)} 出现在 ${roomEventLine(norm, ids[prev]!, eid)} 与 ` +
                `${roomEventLine(norm, ids[cur]!, eid)}；按路线房间序号计算间隔为 ${gap}，要求至少 ${cd}。`,
              { kind: 'cooldown', startIndex: prev, endIndex: cur, roomIds: [ids[prev]!, ids[cur]!] },
              { eventId: eid, gap, required: cd, positions: [prev + 1, cur + 1] },
            ),
          );
        }
      }
    }
  }

  // ---- 补给窗口 ----
  for (const c of norm.constraints) {
    if (c.type !== 'supply-window') continue;
    const w = c.windowSize;
    if (w > ids.length) {
      out.push(
        baseViolation(
          norm, route, routeIndex, 'supply-window',
          '补给窗口大于路线长度',
          `窗口大小 ${w} 超过该路线房间数 ${ids.length}，任何安排都无法满足`,
          `路线只有 ${ids.length} 个房间：${routeSequenceText(norm, ids)}；约束要求任意连续 ${w} 个房间至少 ${c.minSupply} 份补给。`,
          { kind: 'window', startIndex: 0, endIndex: ids.length - 1, roomIds: [...ids] },
        ),
      );
      continue;
    }
    for (let start = 0; start + w <= ids.length; start += 1) {
      const winIds = ids.slice(start, start + w);
      let supplyCount = 0;
      const lines: string[] = [];
      for (const rid of winIds) {
        const eid = assignment[rid];
        const def = eid ? norm.eventsById.get(eid) : undefined;
        const isSupply = def?.providesSupply === true;
        if (isSupply) supplyCount += 1;
        lines.push(`${roomRef(norm, rid)}=${eid ? eventRef(norm, eid) : '未分配'}${isSupply ? '〔补给〕' : ''}`);
      }
      if (supplyCount < c.minSupply) {
        out.push(
          baseViolation(
            norm, route, routeIndex, 'supply-window',
            '连续房间补给不足',
            `位置 ${start + 1}-${start + w} 的连续 ${w} 个房间只有 ${supplyCount} 份补给（要求至少 ${c.minSupply}）`,
            `窗口房间序列：${winIds.map((id) => roomRef(norm, id)).join(' → ')}。` +
              `逐房核对：${lines.join('；')}。该窗口内没有足够的补给事件（providesSupply=true）。`,
            { kind: 'window', startIndex: start, endIndex: start + w - 1, roomIds: winIds },
            { windowSize: w, minSupply: c.minSupply, supplyCount, rooms: lines },
          ),
        );
      }
    }
  }

  // ---- 全程成本区间 ----
  const costC = norm.constraints.find((c): c is Extract<(typeof norm.constraints)[number], { type: 'cost-range' }> => c.type === 'cost-range');
  if (costC) {
    let total = 0;
    const lines: string[] = [];
    ids.forEach((rid, i) => {
      const eid = events[i];
      const cost = eid ? norm.eventsById.get(eid)?.cost ?? 0 : 0;
      total += cost;
      lines.push(`${roomRef(norm, rid)}=${eid ? eventRef(norm, eid) : '未分配'}（成本${cost}）`);
    });
    if (total < costC.min || total > costC.max) {
      const dir = total < costC.min ? '低于下限' : '高于上限';
      out.push(
        baseViolation(
          norm, route, routeIndex, 'cost-range',
          '路线总成本超出区间',
          `路线总成本 ${total} ${dir} [${costC.min}, ${costC.max}]`,
          `逐房成本相加：${lines.join(' + ')} = ${total}；约束要求全程成本落在 [${costC.min}, ${costC.max}]。`,
          { kind: 'cost', startIndex: 0, endIndex: ids.length - 1, roomIds: [...ids] },
          { total, min: costC.min, max: costC.max, breakdown: lines },
        ),
      );
    }
  }
}

/**
 * 部分赋值下的可靠剪枝检查。
 * @param assigned 已确定的 roomId -> eventId（含锁定房间）
 * @param domains 每个房间当前可用事件 id 列表（用于判断未分配房间是否还能满足约束）
 * @returns 剪枝原因违规列表；为空表示当前部分状态仍可能可行
 */
export function checkPartial(
  norm: NormalizedConfig,
  analysis: GraphAnalysis,
  assigned: ReadonlyMap<string, string>,
  domains: ReadonlyMap<string, readonly string[]>,
): Violation[] {
  const reasons: Violation[] = [];
  analysis.routes.forEach((route, i) => {
    const ids = route.roomIds;
    const evs = ids.map((rid) => assigned.get(rid));
    const has = (type: string) => norm.constraints.some((c) => c.type === type);

    if (has('no-adjacent-repeat')) {
      for (let k = 0; k + 1 < ids.length; k += 1) {
        const a = evs[k];
        const b = evs[k + 1];
        if (a && b && a === b) {
          reasons.push(partialReason(norm, route, i, 'no-adjacent-repeat',
            `已确定相邻重复 ${roomRef(norm, ids[k]!)}=${eventRef(norm, a)}`,
            { kind: 'pair', startIndex: k, endIndex: k + 1, roomIds: [ids[k]!, ids[k + 1]!] }));
        }
      }
    }

    if (has('event-cooldown')) {
      const positions = new Map<string, number[]>();
      evs.forEach((eid, idx) => {
        if (!eid) return;
        const arr = positions.get(eid) ?? [];
        arr.push(idx);
        positions.set(eid, arr);
      });
      for (const [eid, pos] of positions) {
        const cd = norm.eventsById.get(eid)?.cooldownDistance ?? 1;
        for (let k = 1; k < pos.length; k += 1) {
          const gap = pos[k]! - pos[k - 1]!;
          if (gap < cd) {
            reasons.push(partialReason(norm, route, i, 'event-cooldown',
              `已确定冷却冲突 ${eventRef(norm, eid)} 序号差 ${gap}<${cd}`,
              { kind: 'cooldown', startIndex: pos[k - 1], endIndex: pos[k], roomIds: [ids[pos[k - 1]!]!, ids[pos[k]!]!] }));
          }
        }
      }
    }

    for (const c of norm.constraints) {
      if (c.type !== 'supply-window') continue;
      const w = c.windowSize;
      if (w > ids.length) {
        reasons.push(partialReason(norm, route, i, 'supply-window',
          `窗口 ${w} 大于路线长度 ${ids.length}`, { kind: 'window', roomIds: [...ids] }));
        continue;
      }
      for (let start = 0; start + w <= ids.length; start += 1) {
        const win = ids.slice(start, start + w);
        let fixedSupply = 0;
        let possibleSupply = 0;
        for (const rid of win) {
          const eid = assigned.get(rid);
          if (eid) {
            if (norm.eventsById.get(eid)?.providesSupply) fixedSupply += 1;
          } else {
            const dom = domains.get(rid) ?? [];
            if (dom.some((x) => norm.eventsById.get(x)?.providesSupply)) possibleSupply += 1;
          }
        }
        if (fixedSupply + possibleSupply < c.minSupply) {
          reasons.push(partialReason(norm, route, i, 'supply-window',
            `窗口位置 ${start + 1}-${start + w} 已确定补给 ${fixedSupply}，未分配房间最多再提供 ${possibleSupply}，仍不足 ${c.minSupply}`,
            { kind: 'window', startIndex: start, endIndex: start + w - 1, roomIds: win }));
        }
      }
    }

    const costC = norm.constraints.find((c): c is Extract<(typeof norm.constraints)[number], { type: 'cost-range' }> => c.type === 'cost-range');
    if (costC) {
      let fixed = 0;
      let minRest = 0;
      let maxRest = 0;
      for (const rid of ids) {
        const eid = assigned.get(rid);
        if (eid) {
          fixed += norm.eventsById.get(eid)?.cost ?? 0;
        } else {
          const costs = (domains.get(rid) ?? [])
            .map((x) => norm.eventsById.get(x)?.cost ?? 0);
          if (costs.length === 0) continue;
          minRest += Math.min(...costs);
          maxRest += Math.max(...costs);
        }
      }
      if (fixed + minRest > costC.max || fixed + maxRest < costC.min) {
        reasons.push(partialReason(norm, route, i, 'cost-range',
          `成本可行区间 [${fixed + minRest}, ${fixed + maxRest}] 与约束 [${costC.min}, ${costC.max}] 不相交`,
          { kind: 'cost', roomIds: [...ids] }));
      }
    }
  });
  return reasons;
}

function partialReason(
  norm: NormalizedConfig,
  route: Route,
  routeIndex: number,
  code: Violation['code'],
  message: string,
  location: ViolationLocation,
): Violation {
  return baseViolation(norm, route, routeIndex, code, '部分赋值剪枝', message, message, location);
}
