/**
 * 片段采样器：把解析后的文本片段变成任意时刻可求值的周期轨迹。
 *
 * 关键语义：
 *  - 片段描述一个周期。采样表包含 t=0 与 t=T 两个端点，末行承载一个周期的
 *    根位移 D 与朝向漂移 H。
 *  - 对任意（可为负、可超过周期的）片段时间 u：
 *      k = floor(u / T)，p = u - k*T ∈ [0, T)
 *      周期内插值得到 rTab(p)、hTab(p)、脚局部偏移 fTab(p)
 *      无界根   rootU(u) = rTab(p) + k * D
 *      无界朝向 headU(u) = hTab(p) + k * H
 *    因此求值跨过循环边界时根位移持续累积，不会跳回循环开头。
 */

import {
  FOOT_IDS,
  footWorld,
  lerp,
  lerpVec,
  mod,
  type FootId,
  type Vec2,
} from './math.ts';
import type { ContactInterval, MotionClip, SampleRow } from './format.ts';

export interface ClipModel {
  clip: MotionClip;
  name: string;
  T: number;
  times: number[];
  roots: Vec2[];
  /** 每行的连续无界朝向（弧度）。 */
  headings: number[];
  footLocals: Record<FootId, Vec2[]>;
  /** 一个周期的根位移（末行 - 首行）。 */
  rootDrift: Vec2;
  /** 一个周期的朝向漂移（弧度，短方向展开后的末值 - 首值）。 */
  headingDrift: number;
  contacts: ContactInterval[];
}

export interface ClipPose {
  /** 周期内相位 [0, T)。 */
  phase: number;
  /** 所在周期序号 floor(u/T)。 */
  cycleIndex: number;
  /** 累积后的根世界坐标（片段坐标系）。 */
  root: Vec2;
  /** 连续无界朝向（弧度）。 */
  heading: number;
  /** 双脚根局部偏移。 */
  footLocal: Record<FootId, Vec2>;
}

export function buildClipModel(clip: MotionClip): ClipModel {
  const rows: SampleRow[] = clip.rows;
  const times = rows.map((r) => r.t);
  const roots = rows.map((r) => ({ ...r.root }));
  const headings = rows.map((r) => r.heading);
  const footLocals = {
    L: rows.map((r) => ({ ...r.footLocal.L })),
    R: rows.map((r) => ({ ...r.footLocal.R })),
  } as Record<FootId, Vec2[]>;

  const rootDrift = {
    x: roots[roots.length - 1].x - roots[0].x,
    y: roots[roots.length - 1].y - roots[0].y,
  };
  const headingDrift = headings[headings.length - 1] - headings[0];

  return {
    clip,
    name: clip.name,
    T: clip.cycleLength,
    times,
    roots,
    headings,
    footLocals,
    rootDrift,
    headingDrift,
    contacts: clip.contacts,
  };
}

/** 找到 p 所在的采样区间 [i, i+1]，返回 i 与插值参数 alpha。 */
function locateSegment(times: number[], p: number): { i: number; alpha: number } {
  const n = times.length;
  if (p <= times[0]) return { i: 0, alpha: 0 };
  if (p >= times[n - 1]) return { i: n - 2, alpha: 1 };
  // 采样行不多（样张约 11 行），线性扫描足够；同时便于保持确定性。
  for (let i = 0; i < n - 1; i += 1) {
    if (p >= times[i] && p <= times[i + 1]) {
      const span = times[i + 1] - times[i];
      return { i, alpha: span > 0 ? (p - times[i]) / span : 0 };
    }
  }
  return { i: n - 2, alpha: 1 };
}

/** 对任意片段时间 u 求值姿态（纯函数）。 */
export function sampleClip(model: ClipModel, u: number): ClipPose {
  if (!Number.isFinite(u)) throw new RangeError('片段时间必须是有限数');
  const T = model.T;
  const cycleIndex = Math.floor(u / T);
  const phase = mod(u, T); // [0,T)，对负 u 也正确
  const { i, alpha } = locateSegment(model.times, phase);
  const j = i + 1;

  const rootTab = lerpVec(model.roots[i], model.roots[j], alpha);
  const headingTab = lerp(model.headings[i], model.headings[j], alpha);
  const footLocal = {
    L: lerpVec(model.footLocals.L[i], model.footLocals.L[j], alpha),
    R: lerpVec(model.footLocals.R[i], model.footLocals.R[j], alpha),
  } as Record<FootId, Vec2>;

  return {
    phase,
    cycleIndex,
    root: {
      x: rootTab.x + cycleIndex * model.rootDrift.x,
      y: rootTab.y + cycleIndex * model.rootDrift.y,
    },
    heading: headingTab + cycleIndex * model.headingDrift,
    footLocal,
  };
}

/** 某只脚在片段时间 u 的世界坐标（片段坐标系，含周期累积）。 */
export function sampleFootWorld(model: ClipModel, foot: FootId, u: number): Vec2 {
  const pose = sampleClip(model, u);
  return footWorld(pose.root, pose.heading, pose.footLocal[foot]);
}

/**
 * 接触是否在片段时间 u 生效。区间按周期重复：
 * 规范化后判断 u 相对区间起点的相位是否落在接触时长内。
 */
export function contactActiveAt(model: ClipModel, foot: FootId, u: number, eps = 1e-7): boolean {
  for (const c of model.contacts) {
    if (c.foot !== foot) continue;
    const v = mod(u - c.start, model.T);
    if (v <= c.length + eps) return true;
  }
  return false;
}

/**
 * 返回包含片段时间 u 的那个绝对接触实例 [lo, hi]（可能落在相邻周期）。
 * 用于把切换时刻已踩住的脚映射到会话时间窗。
 */
export function contactInstanceAt(
  model: ClipModel,
  foot: FootId,
  u: number,
  eps = 1e-7,
): { interval: ContactInterval; lo: number; hi: number; cycle: number } | null {
  for (const c of model.contacts) {
    if (c.foot !== foot) continue;
    // 找到整数 k 使 [k*T + start, k*T + end] 包含 u
    const k = Math.round((u - c.start) / model.T);
    for (const kk of [k - 1, k, k + 1]) {
      const lo = kk * model.T + c.start;
      const hi = kk * model.T + c.end;
      if (u >= lo - eps && u <= hi + eps) {
        return { interval: c, lo, hi, cycle: kk };
      }
    }
  }
  return null;
}

/** 枚举与查询窗 [u0,u1] 相交的所有接触实例（用于轨迹/时间轴绘制）。 */
export function contactWindowsInRange(
  model: ClipModel,
  foot: FootId,
  u0: number,
  u1: number,
): Array<{ start: number; end: number; interval: ContactInterval }> {
  const out: Array<{ start: number; end: number; interval: ContactInterval }> = [];
  for (const c of model.contacts) {
    if (c.foot !== foot) continue;
    const kStart = Math.floor((u0 - c.end) / model.T) - 1;
    const kEnd = Math.ceil((u1 - c.start) / model.T) + 1;
    for (let k = kStart; k <= kEnd; k += 1) {
      const lo = k * model.T + c.start;
      const hi = k * model.T + c.end;
      const s = Math.max(lo, u0);
      const e = Math.min(hi, u1);
      if (e >= s - 1e-9) out.push({ start: s, end: e, interval: c });
    }
  }
  out.sort((a, b) => a.start - b.start);
  return out;
}

/**
 * 计算一个周期内“双脚同时离地”的相位区间（跑步腾空段）。
 * 把每只脚的接触区间映射到 [0,T) 的相位覆盖（跨环区间拆成两段），
 * 取两只脚覆盖的并集补集。返回相位区间数组（可能跨越 0 点，已拆段）。
 */
export function flightPhases(model: ClipModel): Array<{ start: number; end: number; wraps: boolean }> {
  const covered: Array<[number, number]> = [];
  for (const foot of FOOT_IDS) {
    for (const c of model.contacts) {
      if (c.foot !== foot) continue;
      // 区间 [start,end]（end 可能 > T），按周期切到相位轴
      let a = c.start;
      let b = c.end;
      if (b <= model.T) {
        covered.push([a, b]);
      } else {
        covered.push([a, model.T]);
        covered.push([0, b - model.T]);
      }
      // 跨环简写且 end 可能 < T 的情况不会发生（归一化保证 end>start，
      // 且 start<T；若原始 b<=a 已加 T）。
      void a;
      void b;
    }
  }
  covered.sort((p, q) => p[0] - q[0]);
  const merged: Array<[number, number]> = [];
  for (const [a, b] of covered) {
    const last = merged[merged.length - 1];
    if (last && a <= last[1] + 1e-9) {
      last[1] = Math.max(last[1], b);
    } else {
      merged.push([a, b]);
    }
  }
  const flights: Array<{ start: number; end: number; wraps: boolean }> = [];
  let cursor = 0;
  for (const [a, b] of merged) {
    if (a - cursor > 1e-6) flights.push({ start: cursor, end: a, wraps: false });
    cursor = Math.max(cursor, b);
  }
  if (model.T - cursor > 1e-6) flights.push({ start: cursor, end: model.T, wraps: false });
  // 注意：若 [0,...] 被接触覆盖且末尾也覆盖到 T，就没有腾空段；
  // 跨 0 点的腾空（末尾到开头）已被上面的两段逻辑自然表达为两段。
  return flights;
}

/** 检测采样表中跨越 ±180 接缝的相邻朝向对（用于诊断“179 -> -179”）。 */
export function headingSeamEvents(model: ClipModel): Array<{
  t0: number;
  t1: number;
  fromDeg: number;
  toDeg: number;
  shortDeltaDeg: number;
}> {
  const events = [];
  const raw = model.clip.rows.map((r) => r.headingDegRaw);
  for (let i = 1; i < raw.length; i += 1) {
    const diff = raw[i] - raw[i - 1];
    if (Math.abs(diff) > 180 + 1e-9) {
      // 短方向增量
      const short = mod(diff + 180, 360) - 180;
      events.push({
        t0: model.times[i - 1],
        t1: model.times[i],
        fromDeg: raw[i - 1],
        toDeg: raw[i],
        shortDeltaDeg: short,
      });
    }
  }
  return events;
}
