/**
 * 把搜索结果整理成报告诊断：被挡路段分组、最后可达时空位置、
 * 可达足迹采样、路线等待段。所有点位都来自 BFS 真实访问的状态或
 * 真实发生的被挡转移，不做“靠近出口即通过”的几何猜测。
 */

import { FIXED_SCALE } from './types.js';
import type {
  BlockedGroup,
  BlockedSegment,
  Frame,
  ReachPoint,
  ResolvedLevel,
  WaitSegment,
} from './types.js';
import { distanceToExitPx, type BlockedRecord, type SearchOutcome } from './search.js';
import { stateKey } from './physics.js';

const Q = FIXED_SCALE;
const px = (q: number): number => q / Q;

function toBlockedSegment(r: BlockedRecord, input: ResolvedLevel): BlockedSegment {
  const barrier = input.barriers.find((b) => b.id === r.barrierId);
  return {
    barrierId: r.barrierId,
    tick: r.tick,
    t: r.tick * input.dt,
    action: r.action,
    from: { x: px(r.x0), y: px(r.y0) },
    to: { x: px(r.x1), y: px(r.y1) },
    barrierRect: barrier
      ? { x: px(barrier.rect.x), y: px(barrier.rect.y), w: px(barrier.rect.w), h: px(barrier.rect.h) }
      : { x: 0, y: 0, w: 0, h: 0 },
  };
}

/** 按记录在时间序上均匀采样，保证一组里既有最早也有最晚的实际路段 */
function spreadSample<T>(items: T[], cap: number): T[] {
  if (items.length <= cap) return items;
  const out: T[] = [];
  const last = items.length - 1;
  for (let i = 0; i < cap; i++) {
    out.push(items[Math.round((i * last) / (cap - 1))]!);
  }
  return out;
}

export function buildBlockedGroups(
  input: ResolvedLevel,
  outcome: SearchOutcome,
  segmentCap = 16,
): BlockedGroup[] {
  const groups: BlockedGroup[] = [];
  for (const b of input.barriers) {
    const count = outcome.blockedCountByBarrier[b.id] ?? 0;
    if (count === 0) continue;
    const fl = outcome.blockedFirstLast[b.id]!;
    const recs = outcome.blockedRecords.filter((r) => r.barrierId === b.id);
    groups.push({
      barrierId: b.id,
      count,
      firstTick: fl.firstTick,
      lastTick: fl.lastTick,
      segments: spreadSample(recs, segmentCap).map((r) => toBlockedSegment(r, input)),
    });
  }
  // 被挡尝试最多的挡板排前面
  groups.sort((a, b) => b.count - a.count);
  return groups;
}

function toReachPoint(
  s: SearchOutcome['visitedStates'][number],
  input: ResolvedLevel,
  outcome: SearchOutcome,
): ReachPoint {
  return {
    tick: s.tick,
    t: s.tick * input.dt,
    x: px(s.x),
    y: px(s.y),
    cx: px(s.x + Math.floor(input.character.w / 2)),
    feetY: px(s.y + input.character.h),
    grounded: s.grounded,
    support: s.support,
    blockedAttempts: outcome.blockedByStateKey[stateKey(s)] ?? 0,
    distanceToExit: distanceToExitPx(s, input),
  };
}

/** 聚类去重：时空上足够接近的点只保留一个 */
function clusterSelect(points: ReachPoint[], max: number, spatialPx = 20, tickSpan = 10): ReachPoint[] {
  const accepted: ReachPoint[] = [];
  for (const p of points) {
    const duplicate = accepted.some(
      (a) =>
        Math.abs(a.x - p.x) < spatialPx &&
        Math.abs(a.y - p.y) < spatialPx &&
        Math.abs(a.tick - p.tick) <= tickSpan,
    );
    if (!duplicate) accepted.push(p);
    if (accepted.length >= max) break;
  }
  return accepted;
}

export function buildLastReachable(
  input: ResolvedLevel,
  outcome: SearchOutcome,
): ReachPoint[] {
  const all = outcome.visitedStates.map((s) => toReachPoint(s, input, outcome));
  const result: ReachPoint[] = [];
  const picked = new Set<string>();
  const keyOf = (p: ReachPoint): string => `${p.tick}:${Math.round(p.x)}:${Math.round(p.y)}`;
  const push = (p: ReachPoint): void => {
    const k = keyOf(p);
    if (picked.has(k)) return;
    picked.add(k);
    result.push(p);
  };

  // 1) 真正在挡板前被挡住的可达状态优先——这是“实际被卡”的时空位置
  const blocked = clusterSelect(
    all
      .filter((p) => p.blockedAttempts > 0)
      .sort((a, b) => b.blockedAttempts - a.blockedAttempts || a.distanceToExit - b.distanceToExit),
    8,
  );
  blocked.forEach(push);

  // 2) 再补几何上最接近出口的真实可达状态（聚类去重）
  const closest = clusterSelect(
    [...all].sort((a, b) => a.distanceToExit - b.distanceToExit || b.tick - a.tick),
    8,
  );
  for (const p of closest) {
    if (result.length >= 12) break;
    push(p);
  }
  return result.slice(0, 12);
}

/** 可达足迹分层抽样（确定性，供浏览器画点） */
export function buildReachableSample(input: ResolvedLevel, outcome: SearchOutcome, cap = 500): ReachPoint[] {
  const states = outcome.visitedStates;
  const mapPoint = (s: SearchOutcome['visitedStates'][number]): ReachPoint => ({
    tick: s.tick,
    t: s.tick * input.dt,
    x: px(s.x),
    y: px(s.y),
    cx: px(s.x + Math.floor(input.character.w / 2)),
    feetY: px(s.y + input.character.h),
    grounded: s.grounded,
    support: s.support,
    blockedAttempts: outcome.blockedByStateKey[stateKey(s)] ?? 0,
    distanceToExit: distanceToExitPx(s, input),
  });
  if (states.length <= cap) return states.map(mapPoint);
  const stride = Math.ceil(states.length / cap);
  const sample: ReachPoint[] = [];
  for (let i = 0; i < states.length; i += stride) {
    sample.push(mapPoint(states[i]!));
  }
  return sample.slice(0, cap);
}

/** 从回放帧与动作中提取“原地等待/随动等待”段 */
export function computeWaitSegments(
  actions: readonly { dir: number; jump: number }[],
  frames: Frame[],
  input: ResolvedLevel,
): WaitSegment[] {
  const result: WaitSegment[] = [];
  let runStart = -1;
  let runCount = 0;
  let runSupport: string | null = null;

  const closeRun = (endActionIndexExclusive: number): void => {
    if (runStart < 0) return;
    const endTick = runStart + runCount; // 动作区间 [runStart, endActionIndexExclusive)
    const supportId = runSupport ?? 'unknown';
    const platform = input.platforms.find((p) => p.id === supportId);
    result.push({
      startTick: runStart,
      endTick,
      duration: (endTick - runStart) * input.dt,
      supportId,
      onMovingPlatform: platform?.motion !== null && platform?.motion !== undefined,
    });
    void endActionIndexExclusive;
    runStart = -1;
    runCount = 0;
    runSupport = null;
  };

  for (let i = 0; i < actions.length; i++) {
    const a = actions[i]!;
    const frameAfter = frames[i + 1];
    const isWait =
      a.dir === 0 && a.jump === 0 && frameAfter !== undefined && frameAfter.grounded && frameAfter.support !== null;
    if (isWait && frameAfter) {
      if (runStart < 0) {
        runStart = i;
        runSupport = frameAfter.support;
        runCount = 1;
      } else if (frameAfter.support === runSupport) {
        runCount++;
      } else {
        closeRun(i);
        runStart = i;
        runSupport = frameAfter.support;
        runCount = 1;
      }
    } else {
      closeRun(i);
    }
  }
  closeRun(actions.length);
  return result.filter((seg) => seg.endTick > seg.startTick);
}
