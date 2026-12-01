// 轨道几何：把 JSON 控制点构建成密集采样折线，并提供两套参数坐标：
//   arc 模式：x = 实际弧长 s（米），计时与速度都按路程；
//   control 模式（旧做法对照）：x = 控制点段参数 u ∈ [0, 段数]，每段均分时间。
// 两套坐标共用同一套曲线求值，保证“同一条轨道、两种计时”可以直接对比。

import { V, clamp } from './vec3.js';

const STEPS_PER_SPAN = 96;

export class TrackError extends Error {}

function toVec3(value, what) {
  if (!Array.isArray(value) || value.length !== 3 || value.some((n) => !Number.isFinite(n))) {
    throw new TrackError(`${what} 必须是包含 3 个有限数字的数组 [x, y, z]`);
  }
  return [value[0], value[1], value[2]];
}

// 均匀 Catmull-Rom 样条在段内 t∈[0,1] 的求值。
function catmullRom(p0, p1, p2, p3, t) {
  const t2 = t * t;
  const t3 = t2 * t;
  const out = [0, 0, 0];
  for (let k = 0; k < 3; k++) {
    out[k] =
      0.5 *
      (2 * p1[k] +
        (-p0[k] + p2[k]) * t +
        (2 * p0[k] - 5 * p1[k] + 4 * p2[k] - p3[k]) * t2 +
        (-p0[k] + 3 * p1[k] - 3 * p2[k] + p3[k]) * t3);
  }
  return out;
}

export function buildTrack(pathSpec = {}) {
  if (!pathSpec || typeof pathSpec !== 'object') {
    throw new TrackError('path 必须是对象');
  }
  const kind = normalizeKind(pathSpec.kind);
  const closed = !!pathSpec.closed;
  const rawPoints = pathSpec.points;
  if (!Array.isArray(rawPoints) || rawPoints.length < 2) {
    throw new TrackError('path.points 至少需要 2 个控制点');
  }
  if (closed && kind === 'catmullrom' && rawPoints.length < 3) {
    throw new TrackError('闭合 Catmull-Rom 轨道至少需要 3 个控制点');
  }
  const points = rawPoints.map((p, i) => toVec3(p, `path.points[${i}]`));
  const n = points.length;
  const spanCount = closed ? n : n - 1;
  const mode = pathSpec.timingMode === 'control' ? 'control' : 'arc';

  // 密集采样折线 + 累计弧长。
  const samples = [];
  const cum = [0];
  const spanArcLengths = new Array(spanCount).fill(0);

  function pushSample(p, spanIndex) {
    if (samples.length === 0) {
      samples.push(V.clone(p));
      return;
    }
    const prev = samples[samples.length - 1];
    const d = V.dist(prev, p);
    cum.push(cum[cum.length - 1] + d);
    samples.push(V.clone(p));
    if (spanIndex >= 0) spanArcLengths[spanIndex] += d;
  }

  const knotS = new Array(n).fill(0);

  if (kind === 'polyline') {
    for (let i = 0; i < n; i++) {
      pushSample(points[i], i < spanCount ? i : -1);
      knotS[i] = cum[cum.length - 1];
    }
    if (closed) {
      pushSample(points[0], n - 1);
    }
  } else {
    for (let i = 0; i < spanCount; i++) {
      const p1 = points[i % n];
      if (i === 0) {
        pushSample(p1, 0);
        knotS[0] = 0;
      } else {
        // 上一段的终点就是本控制点。
        knotS[i] = cum[cum.length - 1];
      }
      const p2 = points[(i + 1) % n];
      const p0 = closed ? points[(i - 1 + n) % n] : i === 0 ? points[0] : points[i - 1];
      const p3 = closed ? points[(i + 2) % n] : i + 2 <= n - 1 ? points[i + 2] : points[n - 1];
      for (let k = 1; k <= STEPS_PER_SPAN; k++) {
        const t = k / STEPS_PER_SPAN;
        pushSample(catmullRom(p0, p1, p2, p3, t), i);
      }
    }
    if (!closed) knotS[n - 1] = cum[cum.length - 1];
  }

  const length = cum[cum.length - 1];
  const knotX = points.map((_, i) => i); // 控制点在参数坐标里的位置就是下标

  const bounds = computeBounds(samples);

  function pointAtS(s) {
    const x = clamp(s, 0, length);
    if (x <= 0) return V.clone(samples[0]);
    if (x >= length) return V.clone(samples[samples.length - 1]);
    // 二分查找 cum[i] <= x < cum[i+1]。
    let lo = 0;
    let hi = cum.length - 1;
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (cum[mid] <= x) lo = mid;
      else hi = mid;
    }
    const segLen = cum[hi] - cum[lo];
    const t = segLen > 1e-12 ? (x - cum[lo]) / segLen : 0;
    return V.lerp(samples[lo], samples[hi], t);
  }

  function spanControl(i, t) {
    const idx = ((i % spanCount) + spanCount) % spanCount;
    if (kind === 'polyline') {
      const p1 = points[idx % n];
      const p2 = closed ? points[(idx + 1) % n] : points[idx + 1];
      return V.lerp(p1, p2, t);
    }
    const p1 = points[idx % n];
    const p2 = points[(idx + 1) % n];
    const p0 = closed ? points[(idx - 1 + n) % n] : idx === 0 ? points[0] : points[idx - 1];
    const p3 = closed ? points[(idx + 2) % n] : idx + 2 <= n - 1 ? points[idx + 2] : points[n - 1];
    return catmullRom(p0, p1, p2, p3, t);
  }

  function pointAtParam(u) {
    const x = clamp(u, 0, spanCount);
    if (x >= spanCount) return V.clone(closed ? points[0] : points[n - 1]);
    const i = Math.floor(x);
    const t = x - i;
    return spanControl(i, t);
  }

  function pointAtX(x, timingMode = mode) {
    return timingMode === 'control' ? pointAtParam(x) : pointAtS(x);
  }

  // 路径切向（用于无关注点时的朝向，以及速度诊断）。
  function tangentAtX(x, timingMode = mode) {
    const delta = timingMode === 'control' ? 0.01 : Math.max(0.05, length * 1e-4);
    const a = pointAtX(x - delta, timingMode);
    const b = pointAtX(x + delta, timingMode);
    const t = V.sub(b, a);
    if (V.len(t) < 1e-9) return [0, 0, -1];
    return V.norm(t);
  }

  return {
    kind,
    closed,
    timingMode: mode,
    points,
    samples,
    cum,
    length,
    spanCount,
    knotS,
    knotX,
    spanArcLengths,
    bounds,
    coordLength: mode === 'control' ? spanCount : length,
    pointAtS,
    pointAtParam,
    pointAtX,
    tangentAtX,
  };
}

export function normalizeKind(kind) {
  if (kind === undefined || kind === null) return 'catmullrom';
  const k = String(kind).toLowerCase().replace(/[\s_-]+/g, '');
  if (k === 'polyline' || k === 'line' || k === 'linear' || k === 'segment') return 'polyline';
  if (k === 'catmullrom' || k === 'catmull' || k === 'cr' || k === 'spline') return 'catmullrom';
  throw new TrackError(`不支持的 path.kind: ${kind}（可选 catmullrom / polyline）`);
}

function computeBounds(samples) {
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  for (const p of samples) {
    for (let k = 0; k < 3; k++) {
      if (p[k] < min[k]) min[k] = p[k];
      if (p[k] > max[k]) max[k] = p[k];
    }
  }
  const center = [(min[0] + max[0]) / 2, (min[1] + max[1]) / 2, (min[2] + max[2]) / 2];
  let radius = 0;
  for (const p of samples) radius = Math.max(radius, V.dist(p, center));
  return { min, max, center, radius: Math.max(radius, 1) };
}
