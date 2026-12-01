// 纯向量几何工具：点/线段/折线的度量、相交、共线重叠与最近距离。
// 不依赖 DOM，可同时被浏览器、CLI 与 Node 测试使用。

export const EPS = 1e-9;
export const MERGE_EPS = 2.0; // 弧长/端点合并容差（设计单位）

export const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

export function sub(a, b) {
  return [a[0] - b[0], a[1] - b[1]];
}

export function add(a, b) {
  return [a[0] + b[0], a[1] + b[1]];
}

export function scaleVec(a, s) {
  return [a[0] * s, a[1] * s];
}

export function dot(a, b) {
  return a[0] * b[0] + a[1] * b[1];
}

export function cross(a, b) {
  return a[0] * b[1] - a[1] * b[0];
}

export function vecLength(a) {
  return Math.hypot(a[0], a[1]);
}

export function distance(a, b) {
  return Math.hypot(a[0] - b[0], a[1] - b[1]);
}

export function lerpPoint(a, b, t) {
  return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
}

export function normalize(a) {
  const l = vecLength(a);
  return l > EPS ? [a[0] / l, a[1] / l] : [0, 0];
}

// 点到线段的最近点信息：{ distance, t(在线段上的参数 0..1), point }
export function pointSegmentInfo(p, a, b) {
  const ab = sub(b, a);
  const l2 = dot(ab, ab);
  if (l2 <= EPS) {
    return { distance: distance(p, a), t: 0, point: [...a] };
  }
  const t = clamp(dot(sub(p, a), ab) / l2, 0, 1);
  const point = lerpPoint(a, b, t);
  return { distance: distance(p, point), t, point };
}

// 点到折线的最短距离
export function pointPolylineDistance(p, points) {
  let best = { distance: Infinity, point: null, segmentIndex: -1, t: 0 };
  for (let i = 0; i < points.length - 1; i += 1) {
    const info = pointSegmentInfo(p, points[i], points[i + 1]);
    if (info.distance < best.distance) {
      best = { ...info, segmentIndex: i };
    }
  }
  return best;
}

// 两条线段的关系：
//  { type: 'cross' | 'touch', point, t, u }  （t/u 为各自线段参数）
//  { type: 'overlap', start, end, length, alongA:[t0,t1], alongB:[t0,t1] }
//  { type: 'none' }
export function segmentIntersection(a, b, c, d) {
  const r = sub(b, a);
  const s = sub(d, c);
  const denom = cross(r, s);
  const ca = sub(c, a);

  if (Math.abs(denom) > 1e-9) {
    const t = cross(ca, s) / denom;
    const u = cross(ca, r) / denom;
    const tol = 1e-9;
    if (t >= -tol && t <= 1 + tol && u >= -tol && u <= 1 + tol) {
      const tc = clamp(t, 0, 1);
      const uc = clamp(u, 0, 1);
      const point = lerpPoint(a, b, tc);
      const atEnd = tc <= 1e-6 || tc >= 1 - 1e-6 || uc <= 1e-6 || uc >= 1 - 1e-6;
      return { type: atEnd ? 'touch' : 'cross', point, t: tc, u: uc };
    }
    return { type: 'none' };
  }

  // 平行：不共线则无交点
  if (Math.abs(cross(ca, r)) > 1e-6 && Math.abs(cross(ca, s)) > 1e-6) {
    return { type: 'none' };
  }

  // 共线重叠：统一投影到 AB 方向轴
  const rLen = vecLength(r);
  const axis = rLen > EPS ? scaleVec(r, 1 / rLen) : normalize(s);
  const axisLen = rLen > EPS ? rLen : vecLength(s);
  const origin = rLen > EPS ? a : c;
  const pA0 = 0;
  const pA1 = axisLen;
  const pC = dot(sub(c, origin), axis);
  const pD = dot(sub(d, origin), axis);
  const loC = Math.min(pC, pD);
  const hiC = Math.max(pC, pD);
  const o0 = Math.max(pA0, loC);
  const o1 = Math.min(pA1, hiC);

  if (o1 - o0 <= 1e-6) {
    // 共线但仅端点相接
    if (Math.abs(o1 - o0) <= 1e-6 && o1 >= -1e-6 && o0 <= axisLen + 1e-6) {
      const p = add(origin, scaleVec(axis, clamp(o1, 0, axisLen)));
      return { type: 'touch', point: p, t: clamp(o1 / axisLen, 0, 1), u: 0 };
    }
    return { type: 'none' };
  }

  const start = add(origin, scaleVec(axis, o0));
  const end = add(origin, scaleVec(axis, o1));
  return {
    type: 'overlap',
    start,
    end,
    length: o1 - o0,
    alongA: [clamp(o0 / axisLen, 0, 1), clamp(o1 / axisLen, 0, 1)],
    axis,
    origin,
  };
}

// 折线弧长度量
export function polylineMetrics(points) {
  const lengths = [];
  const cum = [0];
  let total = 0;
  for (let i = 0; i < points.length - 1; i += 1) {
    const l = distance(points[i], points[i + 1]);
    lengths.push(l);
    total += l;
    cum.push(total);
  }
  return { lengths, cum, total };
}

// 按弧长取点
export function pointAtLength(points, metrics, length) {
  const L = clamp(length, 0, metrics.total);
  for (let i = 0; i < metrics.lengths.length; i += 1) {
    if (L <= metrics.cum[i + 1] + EPS || i === metrics.lengths.length - 1) {
      const segLen = metrics.lengths[i] || 1;
      const t = clamp((L - metrics.cum[i]) / segLen, 0, 1);
      return lerpPoint(points[i], points[i + 1], t);
    }
  }
  return [...points[points.length - 1]];
}

// 按弧长取切线方向（单位向量）
export function tangentAtLength(points, metrics, length) {
  const L = clamp(length, 0, metrics.total);
  for (let i = 0; i < metrics.lengths.length; i += 1) {
    if (L <= metrics.cum[i + 1] + EPS || i === metrics.lengths.length - 1) {
      return normalize(sub(points[i + 1], points[i]));
    }
  }
  return [1, 0];
}

function arcRangeOnSegment(metrics, segmentIndex, t0, t1) {
  const segLen = metrics.lengths[segmentIndex];
  const a = metrics.cum[segmentIndex] + Math.min(t0, t1) * segLen;
  const b = metrics.cum[segmentIndex] + Math.max(t0, t1) * segLen;
  return [a, b];
}

// 找两条折线之间的全部“真正共享路段”（连续共线重叠合并为 run）。
// 返回 run：{ aId,bId,aRange:[弧长起,止],bRange,start,end,length,direction }
export function findSharedRuns(routeA, routeB, { minLength = 20 } = {}) {
  const mA = polylineMetrics(routeA.points);
  const mB = polylineMetrics(routeB.points);
  const records = [];

  for (let i = 0; i < routeA.points.length - 1; i += 1) {
    for (let j = 0; j < routeB.points.length - 1; j += 1) {
      const hit = segmentIntersection(
        routeA.points[i], routeA.points[i + 1],
        routeB.points[j], routeB.points[j + 1],
      );
      if (hit.type !== 'overlap' || hit.length < 1e-6) continue;

      const aRange = arcRangeOnSegment(mA, i, hit.alongA[0], hit.alongA[1]);
      // 重叠端点映射到 B 的弧长区间
      const tB0 = pointSegmentInfo(hit.start, routeB.points[j], routeB.points[j + 1]).t;
      const tB1 = pointSegmentInfo(hit.end, routeB.points[j], routeB.points[j + 1]).t;
      const bRange = arcRangeOnSegment(mB, j, tB0, tB1);
      const dirA = normalize(sub(routeA.points[i + 1], routeA.points[i]));
      const dirB = normalize(sub(routeB.points[j + 1], routeB.points[j]));

      records.push({
        ai: i, bi: j,
        aRange, bRange,
        start: hit.start, end: hit.end,
        length: hit.length,
        dirDot: dot(dirA, dirB),
        dirA,
      });
    }
  }

  if (records.length === 0) return [];
  records.sort((r1, r2) => r1.aRange[0] - r2.aRange[0]);

  const runs = [];
  let current = null;
  for (const rec of records) {
    if (
      current &&
      rec.aRange[0] <= current.aRange[1] + MERGE_EPS &&
      rec.bRange[0] <= current.bRange[1] + MERGE_EPS &&
      rec.dirDot > 0.995 &&
      distance(rec.start, current.end) <= MERGE_EPS * 2 + 4
    ) {
      current.aRange = [current.aRange[0], Math.max(current.aRange[1], rec.aRange[1])];
      current.bRange = [current.bRange[0], Math.max(current.bRange[1], rec.bRange[1])];
      current.end = rec.end;
      current.length = current.aRange[1] - current.aRange[0];
      current.records += 1;
    } else {
      if (current) runs.push(current);
      current = {
        aId: routeA.id, bId: routeB.id,
        aRange: [...rec.aRange], bRange: [...rec.bRange],
        start: [...rec.start], end: [...rec.end],
        length: rec.length, records: 1,
      };
    }
  }
  if (current) runs.push(current);

  return runs
    .filter((r) => r.length >= minLength)
    .map((r, idx) => ({ ...r, id: `RUN-${routeA.id}-${routeB.id}-${idx + 1}` }));
}

// 两条折线的全部点相交事件（cross/touch），不去重
export function findPointEvents(routeA, routeB) {
  const events = [];
  for (let i = 0; i < routeA.points.length - 1; i += 1) {
    for (let j = 0; j < routeB.points.length - 1; j += 1) {
      const hit = segmentIntersection(
        routeA.points[i], routeA.points[i + 1],
        routeB.points[j], routeB.points[j + 1],
      );
      if (hit.type === 'cross' || hit.type === 'touch') {
        events.push({
          x: hit.point[0], y: hit.point[1],
          kind: hit.type,
          aId: routeA.id, bId: routeB.id,
        });
      }
    }
  }
  return events;
}

// 两条不相交（或相交）折线之间的最小距离
export function pairMinimumDistance(routeA, routeB) {
  let best = { distance: Infinity, pa: null, pb: null };
  for (let i = 0; i < routeA.points.length - 1; i += 1) {
    const a0 = routeA.points[i];
    const a1 = routeA.points[i + 1];
    for (let j = 0; j < routeB.points.length - 1; j += 1) {
      const b0 = routeB.points[j];
      const b1 = routeB.points[j + 1];
      const hit = segmentIntersection(a0, a1, b0, b1);
      if (hit.type === 'cross' || hit.type === 'touch' || hit.type === 'overlap') {
        return { distance: 0, pa: hit.point ? [...hit.point] : [...a0], pb: hit.point ? [...hit.point] : [...b0] };
      }
      const candidates = [
        { info: pointSegmentInfo(a0, b0, b1), p: a0, q: null },
        { info: pointSegmentInfo(a1, b0, b1), p: a1, q: null },
        { info: pointSegmentInfo(b0, a0, a1), p: null, q: b0 },
        { info: pointSegmentInfo(b1, a0, a1), p: null, q: b1 },
      ];
      for (const c of candidates) {
        if (c.info.distance < best.distance) {
          best = {
            distance: c.info.distance,
            pa: c.p ?? c.info.point,
            pb: c.q ?? c.info.point,
          };
        }
      }
    }
  }
  return best;
}

// 沿 A 采样，统计与 B 距离 <= threshold 的连续近似长度
export function closeStretchLength(routeA, routeB, threshold, step = 4) {
  const mA = polylineMetrics(routeA.points);
  let closeLength = 0;
  for (let L = 0; L <= mA.total; L += step) {
    const p = pointAtLength(routeA.points, mA, L);
    if (pointPolylineDistance(p, routeB.points).distance <= threshold) {
      closeLength += Math.min(step, mA.total - L + step);
    }
  }
  return closeLength;
}

export function pathFromPoints(points, digits = 2) {
  if (points.length === 0) return '';
  const f = (n) => {
    const v = Number(n.toFixed(digits));
    return Object.is(v, -0) ? '0' : String(v);
  };
  return points.map((p, i) => `${i === 0 ? 'M' : 'L'} ${f(p[0])} ${f(p[1])}`).join(' ');
}
