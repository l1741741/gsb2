// 纯几何工具：轮廓面积/包围盒、90° 整数倍旋转的顶点对应变换、点在多边形内判定。
// 约定：所有排样坐标使用图集像素坐标系，x 向右、y 向下（Canvas 惯例）。
// 数据里的局部轮廓坐标单位为米，y 轴方向不影响面积/排样，预览按原样绘制。

export const ROTATIONS = Object.freeze([0, 90, 180, 270]);

export function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

/** 鞋带公式求有向面积（米² / 像素²，取决于传入坐标单位）。 */
export function polygonSignedArea(points) {
  if (!Array.isArray(points) || points.length < 3) return 0;
  let twice = 0;
  for (let i = 0; i < points.length; i += 1) {
    const [x1, y1] = points[i];
    const [x2, y2] = points[(i + 1) % points.length];
    twice += x1 * y2 - x2 * y1;
  }
  return twice / 2;
}

export function polygonArea(points) {
  return Math.abs(polygonSignedArea(points));
}

/** 轴对齐包围盒。返回 {minX,minY,maxX,maxY,width,height}。 */
export function boundingBox(points) {
  if (!Array.isArray(points) || points.length === 0) {
    return { minX: 0, minY: 0, maxX: 0, maxY: 0, width: 0, height: 0 };
  }
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const [x, y] of points) {
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
  }
  return {
    minX,
    minY,
    maxX,
    maxY,
    width: maxX - minX,
    height: maxY - minY,
  };
}

/**
 * 把规范像素盒（宽 w、高 h，y 向下）内的点按顺时针旋转 deg 度。
 * 旋转后点落在尺寸为 rotatedWidth × rotatedHeight 的新盒内。
 * 关键：这是对每个轮廓顶点做同一刚体变换，顶点顺序与对应关系保持不变。
 */
export function rotatePointInBox(x, y, w, h, deg) {
  switch (((deg % 360) + 360) % 360) {
    case 0:
      return [x, y];
    case 90: // 顺时针 90°：(0,0)->(h,0)，(w,h)->(0,w)
      return [h - y, x];
    case 180:
      return [w - x, h - y];
    case 270: // 顺时针 270°（= 逆时针 90°）
      return [y, w - x];
    default:
      throw new RangeError(`unsupported rotation degrees: ${deg}`);
  }
}

/** 旋转后占用的内容盒尺寸。0/180 不变，90/270 宽高互换。 */
export function rotatedBoxSize(width, height, deg) {
  const d = ((deg % 360) + 360) % 360;
  if (d === 90 || d === 270) return { width: height, height: width };
  return { width, height };
}

/**
 * 对一条轮廓（点数组）整体施加「盒内旋转 + 平移到图集原点」。
 * 返回每个点旋转后的图集像素坐标以及旋转盒尺寸。
 */
export function transformContourToAtlas(canonicalPoints, contentRect, packRotationDeg, place) {
  const { width: cw, height: ch } = contentRect;
  const { width: rw, height: rh } = rotatedBoxSize(cw, ch, packRotationDeg);
  const atlasPoints = canonicalPoints.map(([x, y]) => {
    const [rx, ry] = rotatePointInBox(x, y, cw, ch, packRotationDeg);
    return [place.x + rx, place.y + ry];
  });
  return { atlasPoints, rotatedRect: { x: place.x, y: place.y, width: rw, height: rh } };
}

/** 射线法点在多边形内判定（边界按内含处理），用于预览点击命中斜边轮廓。 */
export function pointInPolygon(px, py, polygon) {
  if (!Array.isArray(polygon) || polygon.length < 3) return false;
  let inside = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i, i += 1) {
    const [xi, yi] = polygon[i];
    const [xj, yj] = polygon[j];
    const intersect =
      yi > py !== yj > py &&
      px < ((xj - xi) * (py - yi)) / (yj - yi === 0 ? Number.EPSILON : yj - yi) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

/** 矩形包含判定（点落在矩形内）。 */
export function pointInRect(px, py, rect) {
  return (
    px >= rect.x &&
    px <= rect.x + rect.width &&
    py >= rect.y &&
    py <= rect.y + rect.height
  );
}

/** 稳定的字符串哈希 → [0,1)，用于给同一模块分配稳定配色。 */
export function stableHash01(text) {
  let h = 2166136261;
  const s = String(text);
  for (let i = 0; i < s.length; i += 1) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return ((h >>> 0) % 100000) / 100000;
}
