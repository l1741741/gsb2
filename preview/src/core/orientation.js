// 朝向求解：
// 1) 凝视轨道 gaze：关键帧之间对目标点做 smoothstep 插值，关键时刻精确命中；
// 2) 相机框架用“最短弧旋转传播”（twist-minimal / 平行传输）逐采样推进，
//    穿过“视线平行于上方向”的奇点时不会像固定 up 的 lookAt 那样瞬间翻转 180°；
// 3) 关注点与机位重合（方向不可定义）时保持上一帧朝向；
// 4) 对不可靠采样合并成区段，供 UI 红色标注与导出标记。
// 另导出 naiveLookAtFrames 作为旧做法对照（测试与诊断用）。

import { V, clamp, smoothstep, frameFromForward, rotateRodrigues, basisToQuat, quatAngleDeg, slerpVec } from './vec3.js';

export const DEFAULT_COINCIDE_DISTANCE = 0.5; // 米：机位与关注点小于该距离视为重合
export const DEFAULT_UP_ANGLE_DEG = 10; // 视线与 up 夹角小于该值视为上方向退化

export class OrientationError extends Error {}

// ---------- 凝视关键帧轨道 ----------

export function buildGazeTrack(gazeKeys = [], { targetsById, track, schedule }) {
  const keys = [];
  for (let i = 0; i < gazeKeys.length; i++) {
    const raw = gazeKeys[i];
    if (!raw || typeof raw !== 'object') {
      throw new OrientationError(`gaze[${i}] 必须是对象`);
    }
    let time = null;
    if (raw.time !== undefined) {
      time = raw.time;
      if (!Number.isFinite(time) || time < 0 || time > schedule.duration + 1e-9) {
        throw new OrientationError(
          `gaze[${i}].time=${raw.time} 超出方案时长 [0, ${schedule.duration}]`,
        );
      }
      time = clamp(time, 0, schedule.duration);
    } else if (raw.at !== undefined) {
      const x = resolveGazeAt(raw.at, track);
      time = xToTimeSafe(schedule, x);
    } else {
      throw new OrientationError(`gaze[${i}] 必须提供 time 或 at 定位`);
    }
    const target = resolveTargetRef(raw.target ?? raw.lookAt, targetsById, i);
    keys.push({ time, target, index: i });
  }
  keys.sort((a, b) => a.time - b.time || a.index - b.index);
  return {
    keys,
    eval(t) {
      if (keys.length === 0) return null;
      if (t <= keys[0].time) return V.clone(keys[0].target);
      const last = keys[keys.length - 1];
      if (t >= last.time) return V.clone(last.target);
      for (let i = 0; i < keys.length - 1; i++) {
        const a = keys[i];
        const b = keys[i + 1];
        if (t >= a.time && t <= b.time) {
          const span = b.time - a.time;
          const k = span > 1e-9 ? smoothstep((t - a.time) / span) : 1;
          return V.lerp(a.target, b.target, k);
        }
      }
      return V.clone(last.target);
    },
  };
}

function resolveGazeAt(at, track) {
  // 复用 schedule.resolveAt 的语义，但避免循环依赖：此处直接内联轻量解析。
  const X = track.coordLength;
  if (typeof at === 'number' && Number.isFinite(at)) return clamp(at, 0, 1) * X;
  if (at && typeof at === 'object') {
    if (at.fraction !== undefined) return clamp(at.fraction, 0, 1) * X;
    if (at.s !== undefined) return clamp(at.s, 0, track.length);
    if (at.point !== undefined) {
      const i = at.point;
      if (!Number.isInteger(i) || i < 0 || i >= track.points.length) {
        throw new OrientationError(`gaze.at.point=${i} 不是有效控制点下标`);
      }
      return track.timingMode === 'control' ? track.knotX[i] : track.knotS[i];
    }
  }
  throw new OrientationError(`gaze.at 格式无法识别: ${JSON.stringify(at)}`);
}

function xToTimeSafe(schedule, x) {
  // 延迟引用避免循环：schedule 模块无反向依赖，直接内联同样逻辑。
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

function resolveTargetRef(ref, targetsById, index) {
  if (typeof ref === 'string') {
    const t = targetsById.get(ref);
    if (!t) throw new OrientationError(`gaze[${index}] 引用了不存在的关注点 id: "${ref}"`);
    return V.clone(t.position);
  }
  if (Array.isArray(ref) && ref.length === 3 && ref.every(Number.isFinite)) {
    return [ref[0], ref[1], ref[2]];
  }
  if (ref && typeof ref === 'object' && Array.isArray(ref.position)) {
    return resolveTargetRef(ref.position, targetsById, index);
  }
  throw new OrientationError(`gaze[${index}].target 必须是关注点 id、[x,y,z] 或 {position:[x,y,z]}`);
}

// ---------- 框架传播 ----------

// 朴素固定 up 的 lookAt：每帧独立构造。用于对照证明奇点处会翻转。
export function naiveLookAtFrames(samplePoses, upRef) {
  return samplePoses.map(({ pos, target }) => {
    if (!target) {
      const f = V.norm(V.sub(samplePoses[0].tangent ?? [0, 0, -1], [0, 0, 0]));
      return frameFromForward(f, upRef);
    }
    const f = V.norm(V.sub(target, pos));
    if (V.len(f) < 1e-9) return frameFromForward([0, 0, -1], upRef);
    return frameFromForward(f, upRef);
  });
}

function transportFrame(prev, fNew) {
  const d = clamp(V.dot(prev.f, fNew), -1, 1);
  let r = prev.r;
  let u = prev.u;
  if (d < 1 - 1e-10) {
    let axis = V.cross(prev.f, fNew);
    if (V.len(axis) < 1e-9) {
      // 两方向恰好反向：绕任意垂直轴转 180°。
      axis = V.norm(V.cross(prev.f, Math.abs(prev.f[1]) < 0.9 ? [0, 1, 0] : [1, 0, 0]));
    } else {
      axis = V.norm(axis);
    }
    const angle = Math.acos(d);
    r = rotateRodrigues(prev.r, axis, angle);
    u = rotateRodrigues(prev.u, axis, angle);
  }
  // 重新正交化，消除数值误差。
  r = V.norm(V.sub(r, V.scale(fNew, V.dot(r, fNew))));
  if (V.len(r) < 1e-8) {
    return frameFromForward(fNew, prev.u);
  }
  u = V.cross(r, fNew);
  return { f: fNew, r, u: V.norm(u) };
}

// ---------- 方向采样轨道 ----------

export function buildOrientationTrack({ track, schedule, gaze, plan }) {
  const upRef = V.norm(plan.up && plan.up.length === 3 ? plan.up : [0, 1, 0]);
  const deg = plan.degeneracy ?? {};
  const coincideEps = Number.isFinite(deg.coincideDistance) ? deg.coincideDistance : DEFAULT_COINCIDE_DISTANCE;
  const upAngleDeg = Number.isFinite(deg.upAngleDeg) ? deg.upAngleDeg : DEFAULT_UP_ANGLE_DEG;
  const upCos = Math.cos((upAngleDeg * Math.PI) / 180);

  const duration = schedule.duration;
  const count = Math.min(2400, Math.max(600, Math.round(duration * 60)));

  // ---- Pass A：逐采样求几何视线方向与风险标记。重合时方向不可定义（g=null）。 ----
  const raw = [];
  for (let i = 0; i <= count; i++) {
    const t = (duration * i) / count;
    const located = locateSafe(schedule, t);
    const pos = track.pointAtX(located.x, track.timingMode);
    const target = gaze ? gaze.eval(t) : null;

    const reasons = [];
    let targetDist = null;
    let g = null;

    if (target) {
      const to = V.sub(target, pos);
      targetDist = V.len(to);
      if (targetDist < coincideEps) {
        reasons.push('coincident');
      } else {
        g = V.scale(to, 1 / targetDist);
      }
    } else {
      g = track.tangentAtX(located.x, track.timingMode);
    }

    raw.push({ t, pos, target, g, reasons, targetDist });
  }

  // ---- Pass B：把重合造成的方向缺口用两侧有效方向做球面桥接，
  //      保证送给框架传播器的前向序列处处连续（不会冻结后再追赶跳变）。 ----
  const forward = raw.map((r) => (r.g ? V.clone(r.g) : null));
  let i = 0;
  while (i < raw.length) {
    if (forward[i]) {
      i++;
      continue;
    }
    let j = i;
    while (j + 1 < raw.length && !forward[j + 1]) j++;
    const fallback = track.tangentAtX(
      locateSafe(schedule, raw[i].t).x,
      track.timingMode,
    );
    const gBefore = i > 0 && forward[i - 1] ? forward[i - 1] : fallback;
    const gAfter = j + 1 < raw.length && forward[j + 1] ? forward[j + 1] : gBefore;
    const len = j - i + 1;
    for (let k = i; k <= j; k++) {
      const u = (k - i + 1) / (len + 1);
      forward[k] = slerpVec(gBefore, gAfter, u);
    }
    i = j + 1;
  }

  // ---- Pass C：扭最小传播构建连续相机基；穿过上方向奇点也不翻转。 ----
  const samples = [];
  let prevFrame = null;
  for (let k = 0; k < raw.length; k++) {
    const r = raw[k];
    const fDesired = forward[k];
    let frame;
    if (!prevFrame) {
      frame = frameFromForward(fDesired, upRef);
    } else {
      frame = transportFrame(prevFrame, fDesired);
    }
    const upAlign = Math.abs(V.dot(frame.f, upRef));
    if (upAlign > upCos) r.reasons.push('up-parallel');

    samples.push({
      t: r.t,
      pos: r.pos,
      target: r.target,
      f: frame.f,
      r: frame.r,
      u: frame.u,
      reliable: r.reasons.length === 0,
      reasons: r.reasons,
      targetDist: r.targetDist,
      upAlign,
    });
    prevFrame = frame;
  }

  // ---- Pass D：join 接合循环做首尾滚转闭合，把传播累积的整体滚转误差
  //      沿时间线性分摊，使循环点朝向严格一致（位置由闭合轨道保证）。 ----
  let seamClosureDeg = 0;
  if (plan.loop?.wrap === 'join' && track.closed && plan.loop.enabled !== false) {
    seamClosureDeg = applySeamRollClosure(samples);
  }

  const intervals = mergeUnreliable(samples);

  const first = samples[0];
  const last = samples[samples.length - 1];
  const seamAngleDeg = quatAngleDeg(basisToQuat(first), basisToQuat(last));
  const seamPosDistance = V.dist(first.pos, last.pos);

  let maxStepDeg = 0;
  let maxStepIndex = 0;
  for (let k = 1; k < samples.length; k++) {
    const ang = quatAngleDeg(basisToQuat(samples[k - 1]), basisToQuat(samples[k]));
    if (ang > maxStepDeg) {
      maxStepDeg = ang;
      maxStepIndex = k;
    }
  }

  return {
    samples,
    intervals,
    upRef,
    thresholds: { coincideDistance: coincideEps, upAngleDeg, upCos },
    seam: { angleDeg: seamAngleDeg, positionDistance: seamPosDistance, rollClosureDeg: seamClosureDeg },
    maxStepDeg,
    maxStepIndex,
    sampleDt: duration / count,
  };
}

// 将最后一帧绕公共前向的滚转残差按 i/(N-1) 线性补偿到全部采样。
function applySeamRollClosure(samples) {
  const first = samples[0];
  const last = samples[samples.length - 1];
  const f = V.norm(first.f);
  if (V.dot(first.f, last.f) < 0.995) return 0; // 首尾朝向差异太大，不做滚转闭合
  let rLast = V.sub(last.r, V.scale(f, V.dot(last.r, f)));
  if (V.len(rLast) < 1e-8) return 0;
  rLast = V.norm(rLast);
  const rFirst = V.norm(V.sub(first.r, V.scale(f, V.dot(first.r, f))));
  const theta = Math.atan2(V.dot(V.cross(rLast, rFirst), f), V.dot(rLast, rFirst));
  if (Math.abs(theta) < 1e-5) return 0;
  const n = samples.length - 1;
  for (let i = 0; i < samples.length; i++) {
    const corr = theta * (i / n);
    if (Math.abs(corr) < 1e-12) continue;
    const rr = rotateRodrigues(samples[i].r, samples[i].f, corr);
    const uu = rotateRodrigues(samples[i].u, samples[i].f, corr);
    samples[i].r = V.norm(rr);
    samples[i].u = V.norm(V.cross(samples[i].r, samples[i].f));
  }
  return (theta * 180) / Math.PI;
}

function locateSafe(schedule, t) {
  // 与 schedule.locate 相同的轻量实现，避免循环导入顾虑（schedule 不导入本模块）。
  const ivs = schedule.intervals;
  let lo = 0;
  let hi = ivs.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (ivs[mid].t0 <= t + 1e-12) lo = mid;
    else hi = mid - 1;
  }
  const iv = ivs[lo];
  if (iv.kind === 'hold') return { x: iv.x, phase: 'hold', pause: iv.pause };
  if (t >= iv.t1 - 1e-12) return { x: iv.x1, phase: 'move' };
  const k = (t - iv.t0) / (iv.t1 - iv.t0);
  return { x: iv.x0 + (iv.x1 - iv.x0) * k, phase: 'move' };
}

function mergeUnreliable(samples) {
  const intervals = [];
  let start = -1;
  let reasonSet = new Set();
  for (let i = 0; i < samples.length; i++) {
    const s = samples[i];
    if (!s.reliable) {
      if (start < 0) {
        start = i;
        reasonSet = new Set(s.reasons);
      } else {
        s.reasons.forEach((r) => reasonSet.add(r));
      }
    } else if (start >= 0) {
      intervals.push(makeInterval(samples, start, i - 1, reasonSet));
      start = -1;
    }
  }
  if (start >= 0) intervals.push(makeInterval(samples, start, samples.length - 1, reasonSet));
  return intervals;
}

function makeInterval(samples, i0, i1, reasonSet) {
  return {
    t0: samples[i0].t,
    t1: samples[i1].t,
    index0: i0,
    index1: i1,
    reasons: [...reasonSet],
    // 区段内最严重的上方向对齐程度。
    maxUpAlign: Math.max(...samples.slice(i0, i1 + 1).map((s) => s.upAlign)),
    minTargetDistance: Math.min(
      ...samples.slice(i0, i1 + 1).map((s) => (s.targetDist === null ? Infinity : s.targetDist)),
    ),
  };
}

// 任意时刻从采样轨道插值出连续相机基（位置由调度器精确给出，这里只插值朝向）。
export function interpolateFrame(orient, t) {
  const s = orient.samples;
  if (t <= s[0].t) return { f: V.clone(s[0].f), r: V.clone(s[0].r), u: V.clone(s[0].u) };
  const last = s[s.length - 1];
  if (t >= last.t) return { f: V.clone(last.f), r: V.clone(last.r), u: V.clone(last.u) };
  // 均匀时间采样，直接定位。
  const dt = orient.sampleDt;
  const i = clamp(Math.floor(t / dt), 0, s.length - 2);
  const a = s[i];
  const b = s[i + 1];
  const k = clamp((t - a.t) / (b.t - a.t), 0, 1);
  let f = V.norm(V.lerp(a.f, b.f, k));
  let r = V.lerp(a.r, b.r, k);
  r = V.norm(V.sub(r, V.scale(f, V.dot(r, f))));
  if (V.len(r) < 1e-8) return { f, r: V.clone(a.r), u: V.clone(a.u) };
  const u = V.cross(r, f);
  return { f, r, u: V.norm(u) };
}
