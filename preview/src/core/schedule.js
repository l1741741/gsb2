// 时间调度：把“弧长/参数坐标 x”与“时间 t（秒）”互相映射。
// 移动段内坐标匀速增长（arc 模式即实际路程匀速）；停顿段坐标保持不变，
// 因此停顿前后机位位置严格连续，拖动时间轴得到的是同一个纯函数结果。

import { clamp } from './vec3.js';

export class ScheduleError extends Error {}

export class PoseOutOfRangeError extends Error {
  constructor(requested, min, max) {
    super(
      `时间 t=${requested}s 超出方案时间范围 [${min}, ${max}]s。` +
        `可输入范围内时间，或开启循环取模（wrap）后再导出。`,
    );
    this.name = 'PoseOutOfRangeError';
    this.code = 'OUT_OF_RANGE';
    this.details = { requested, min, max };
  }
}

// 把 JSON 里的 pause.at / gaze.at 解析为当前计时坐标域下的 x。
// at 支持：
//   数字            —— 坐标域比例 0..1（arc 下即弧长比例）
//   { fraction }     —— 同上
//   { s }           —— 实际弧长（米），仅 arc 模式
//   { point }       —— 控制点下标（吸附到该控制点在坐标域中的位置）
export function resolveAt(at, track, { what = 'at' } = {}) {
  if (at === undefined || at === null) {
    throw new ScheduleError(`${what} 缺少定位（需要数字或 {fraction|s|point}）`);
  }
  const X = track.coordLength;
  if (typeof at === 'number' && Number.isFinite(at)) {
    if (at < 0 || at > 1) {
      throw new ScheduleError(`${what} 数字形式是 0..1 的比例，收到 ${at}`);
    }
    return at * X;
  }
  if (typeof at === 'object') {
    if (at.fraction !== undefined) {
      const f = at.fraction;
      if (!Number.isFinite(f) || f < 0 || f > 1) {
        throw new ScheduleError(`${what}.fraction 必须在 0..1 之间，收到 ${f}`);
      }
      return f * X;
    }
    if (at.s !== undefined) {
      if (track.timingMode !== 'arc') {
        throw new ScheduleError(`${what}.s（实际弧长）只能用于 timingMode="arc" 的方案`);
      }
      const s = at.s;
      if (!Number.isFinite(s) || s < 0 || s > track.length + 1e-6) {
        throw new ScheduleError(`${what}.s=${s} 超出轨道弧长 [0, ${track.length.toFixed(3)}]`);
      }
      return clamp(s, 0, track.length);
    }
    if (at.point !== undefined) {
      const i = at.point;
      if (!Number.isInteger(i) || i < 0 || i >= track.points.length) {
        throw new ScheduleError(`${what}.point=${i} 不是有效控制点下标（0..${track.points.length - 1}）`);
      }
      return track.timingMode === 'control' ? track.knotX[i] : track.knotS[i];
    }
  }
  throw new ScheduleError(`${what} 无法识别的定位格式: ${JSON.stringify(at)}`);
}

// 构建完整时间线。pauses 为 schema 归一化后的数组（含 at/hold/id/label）。
export function buildSchedule({ track, pauses = [], duration }) {
  if (!Number.isFinite(duration) || duration <= 0) {
    throw new ScheduleError('duration 必须是正数（走完路线的总秒数，含停顿）');
  }
  const X = track.coordLength;

  const resolved = pauses.map((p, i) => {
    const x = resolveAt(p.at, track, { what: `pauses[${i}].at` });
    const hold = p.hold ?? 0;
    if (!Number.isFinite(hold) || hold < 0) {
      throw new ScheduleError(`pauses[${i}].hold 必须是非负秒数，收到 ${p.hold}`);
    }
    return {
      id: p.id ?? `pause-${i + 1}`,
      label: p.label ?? `停顿 ${i + 1}`,
      hold,
      x,
      at: p.at,
      tStart: 0,
      tEnd: 0,
      index: i,
    };
  });

  resolved.sort((a, b) => a.x - b.x || a.index - b.index);

  // 同一位置的多个停顿合并时长（位置仍连续）。
  const merged = [];
  for (const p of resolved) {
    const last = merged[merged.length - 1];
    if (last && Math.abs(last.x - p.x) < 1e-7) {
      last.hold += p.hold;
      last.labels.push(p.label);
      last.ids.push(p.id);
    } else {
      merged.push({ ...p, labels: [p.label], ids: [p.id] });
    }
  }

  const totalHold = merged.reduce((sum, p) => sum + p.hold, 0);
  const movingTime = duration - totalHold;
  if (movingTime <= 1e-9) {
    throw new ScheduleError(
      `停顿总时长 ${totalHold.toFixed(2)}s 必须小于 duration=${duration}s，至少要留下移动时间`,
    );
  }
  const speedX = X / movingTime; // 坐标单位/秒；arc 模式即米/秒，且全程恒定。

  const intervals = [];
  let t = 0;
  let xCur = 0;

  function pushMove(xTarget) {
    const dx = xTarget - xCur;
    if (Math.abs(dx) <= 1e-9) return;
    const dt = dx / speedX;
    intervals.push({
      kind: 'move',
      t0: t,
      t1: t + dt,
      x0: xCur,
      x1: xTarget,
      speedX,
    });
    t += dt;
    xCur = xTarget;
  }

  for (const p of merged) {
    pushMove(p.x);
    p.tStart = t;
    p.tEnd = t + p.hold;
    if (p.hold > 1e-9) {
      intervals.push({
        kind: 'hold',
        t0: t,
        t1: p.tEnd,
        x: p.x,
        pause: p,
      });
    }
    t = p.tEnd;
  }
  pushMove(X);

  // 数值上 t 应恰好等于 duration。
  if (Math.abs(t - duration) > 1e-6) {
    throw new ScheduleError(`时间线构建异常：结束时刻 ${t} 与 duration ${duration} 不一致`);
  }

  return {
    duration,
    coordLength: X,
    totalHold,
    movingTime,
    speedX,
    intervals,
    pauses: merged,
    // 供 UI 使用的原始停顿（按时间顺序）。
    pauseSpans: merged.slice().sort((a, b) => a.tStart - b.tStart),
  };
}

// 定位 t 所在区间。调用方需先做范围检查（或使用 resolveQueryTime）。
export function locate(schedule, t) {
  const ivs = schedule.intervals;
  if (ivs.length === 0) {
    return { x: 0, phase: 'move', interval: null, pause: null };
  }
  let lo = 0;
  let hi = ivs.length - 1;
  // 找最后一个 t0 <= t 的区间。
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (ivs[mid].t0 <= t + 1e-12) lo = mid;
    else hi = mid - 1;
  }
  const iv = ivs[lo];
  if (t >= iv.t1 - 1e-12) {
    if (iv.kind === 'move') return { x: iv.x1, phase: 'move', interval: iv, pause: null };
    return { x: iv.x, phase: 'hold', interval: iv, pause: iv.pause };
  }
  if (iv.kind === 'hold') {
    return { x: iv.x, phase: 'hold', interval: iv, pause: iv.pause };
  }
  const k = (t - iv.t0) / (iv.t1 - iv.t0);
  return { x: iv.x0 + (iv.x1 - iv.x0) * k, phase: 'move', interval: iv, pause: null };
}

// x（路径坐标）→ 时间；用于 gaze 关键帧用 at 定位。
export function xToTime(schedule, x) {
  for (const iv of schedule.intervals) {
    if (iv.kind === 'move' && x >= iv.x0 - 1e-9 && x <= iv.x1 + 1e-9) {
      const k = (x - iv.x0) / (iv.x1 - iv.x0);
      return iv.t0 + k * (iv.t1 - iv.t0);
    }
  }
  for (const p of schedule.pauses) {
    if (Math.abs(p.x - x) < 1e-7) return p.tStart;
  }
  return clamp((x / schedule.coordLength) * schedule.duration, 0, schedule.duration);
}

// 导出/查询时的时间解析：严格范围检查；wrap 模式按周期取模。
export function resolveQueryTime(schedule, t, { wrap = false } = {}) {
  if (typeof t !== 'number' || !Number.isFinite(t)) {
    throw new ScheduleError(`时间必须是有限数字，收到 ${String(t)}`);
  }
  const max = schedule.duration;
  if (t < -1e-9 || t > max + 1e-9) {
    if (wrap) {
      const period = max;
      const tt = ((t % period) + period) % period;
      return { time: clamp(tt, 0, max), wrapped: true, requested: t };
    }
    throw new PoseOutOfRangeError(t, 0, max);
  }
  return { time: clamp(t, 0, max), wrapped: false, requested: t };
}
