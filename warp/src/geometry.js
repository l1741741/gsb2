// 纯几何工具：折线重采样、长度、点-段距离、线段相交等。

export const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
export const lerp = (a, b, t) => a + (b - a) * t;

export function distance(a, b) {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

export function polylineLength(points) {
  let total = 0;
  for (let i = 1; i < points.length; i += 1) {
    total += distance(points[i - 1], points[i]);
  }
  return total;
}

/**
 * 按弧长把折线均匀重采样为 count 个点（含首尾）。
 * 输入点坐标原样来自标注；重采样仅用于生成约束，不覆盖原始坐标。
 */
export function resamplePolyline(points, count) {
  if (!Array.isArray(points) || points.length === 0) throw new Error('resamplePolyline: empty points');
  const target = Math.max(2, Math.floor(count));
  if (points.length === 1) {
    return Array.from({ length: target }, () => ({ x: points[0].x, y: points[0].y }));
  }
  const segments = [];
  let total = 0;
  for (let i = 1; i < points.length; i += 1) {
    const len = distance(points[i - 1], points[i]);
    segments.push({ len, start: total });
    total += len;
  }
  if (total <= 1e-9) {
    return Array.from({ length: target }, () => ({ x: points[0].x, y: points[0].y }));
  }
  const result = [];
  let segIndex = 0;
  for (let k = 0; k < target; k += 1) {
    const arc = (k / (target - 1)) * total;
    while (segIndex < segments.length - 1 && segments[segIndex].start + segments[segIndex].len < arc) {
      segIndex += 1;
    }
    const seg = segments[segIndex];
    const p0 = points[segIndex];
    const p1 = points[segIndex + 1] ?? points[segIndex];
    const local = seg.len > 1e-9 ? clamp((arc - seg.start) / seg.len, 0, 1) : 0;
    result.push({ x: lerp(p0.x, p1.x, local), y: lerp(p0.y, p1.y, local) });
  }
  return result;
}

/** 点 P 到线段 AB 的距离。 */
export function distancePointToSegment(px, py, ax, ay, bx, by) {
  const dx = bx - ax;
  const dy = by - ay;
  const len2 = dx * dx + dy * dy;
  let t = len2 > 1e-12 ? ((px - ax) * dx + (py - ay) * dy) / len2 : 0;
  t = clamp(t, 0, 1);
  const cx = ax + dx * t;
  const cy = ay + dy * t;
  return Math.hypot(px - cx, py - cy);
}

function orientation(ax, ay, bx, by, cx, cy) {
  return (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
}

function onSegment(ax, ay, bx, by, px, py) {
  return Math.min(ax, bx) - 1e-9 <= px && px <= Math.max(ax, bx) + 1e-9
    && Math.min(ay, by) - 1e-9 <= py && py <= Math.max(ay, by) + 1e-9;
}

/** 两条线段是否相交（含端点接触与共线重叠）。 */
export function segmentsIntersect(a, b, c, d) {
  return segmentIntersectionPoint(a, b, c, d) !== null;
}

/**
 * 求两条线段的交点（返回 {x,y}）。
 * 普通相交返回交点；共线重叠返回重叠段的中点（用于同族线重叠的冲突检测）；
 * 不相交返回 null。
 */
export function segmentIntersectionPoint(a, b, c, d) {
  const rx = b.x - a.x;
  const ry = b.y - a.y;
  const sx = d.x - c.x;
  const sy = d.y - c.y;
  const denom = rx * sy - ry * sx;
  const qpx = c.x - a.x;
  const qpy = c.y - a.y;
  if (Math.abs(denom) > 1e-12) {
    const t = (qpx * sy - qpy * sx) / denom;
    const u = (qpx * ry - qpy * rx) / denom;
    if (t >= -1e-9 && t <= 1 + 1e-9 && u >= -1e-9 && u <= 1 + 1e-9) {
      return { x: a.x + rx * t, y: a.y + ry * t };
    }
    return null;
  }
  // 平行：若共线，返回两线段重叠区间的中点（粗略），否则 null。
  const cross = qpx * ry - qpy * rx;
  if (Math.abs(cross) > 1e-6) return null;
  const tC = ((c.x - a.x) * rx + (c.y - a.y) * ry) / (rx * rx + ry * ry || 1);
  const tD = ((d.x - a.x) * rx + (d.y - a.y) * ry) / (rx * rx + ry * ry || 1);
  const lo = Math.max(0, Math.min(tC, tD));
  const hi = Math.min(1, Math.max(tC, tD));
  if (hi < lo - 1e-6) return null;
  const t = (lo + hi) / 2;
  return { x: a.x + rx * t, y: a.y + ry * t };
}

/** 两条折线的第一个交点（无则 null）。 */
export function firstPolylineIntersection(polyA, polyB) {
  for (let i = 0; i + 1 < polyA.length; i += 1) {
    for (let j = 0; j + 1 < polyB.length; j += 1) {
      const point = segmentIntersectionPoint(polyA[i], polyA[i + 1], polyB[j], polyB[j + 1]);
      if (point) return point;
    }
  }
  return null;
}

/** 两条折线是否有任意线段相交。 */
export function polylinesIntersect(polyA, polyB) {
  for (let i = 0; i + 1 < polyA.length; i += 1) {
    for (let j = 0; j + 1 < polyB.length; j += 1) {
      if (segmentsIntersect(polyA[i], polyA[i + 1], polyB[j], polyB[j + 1])) return true;
    }
  }
  return false;
}

export function median(values) {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

export function mean(values) {
  if (values.length === 0) return 0;
  return values.reduce((sum, v) => sum + v, 0) / values.length;
}

export function rootMeanSquare(values) {
  if (values.length === 0) return 0;
  return Math.sqrt(values.reduce((sum, v) => sum + v * v, 0) / values.length);
}

/** 折线包围盒。 */
export function polylineBounds(points) {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const p of points) {
    if (p.x < minX) minX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.x > maxX) maxX = p.x;
    if (p.y > maxY) maxY = p.y;
  }
  return { minX, minY, maxX, maxY, width: maxX - minX, height: maxY - minY };
}
