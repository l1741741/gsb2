/**
 * 几何层：把「带宽度的采样控制点点列」变成稳定的填充轮廓。
 *
 * 稳定 Ribbon 管线（默认）：
 *   控制点点列 → 去重合并 → 向心 Catmull-Rom 密化（穿过全部原始点，
 *   对稀疏采样和慢转弯都平滑、不过冲）→ 逐点法线左右偏移 →
 *   端帽用半圆折线补全 → 单个闭合多边形一次填充。
 * 因为整条笔是「一个填充路径」，内部没有逐段接缝，放大后慢转弯不会
 * 冒出尖角，也不会有 Butt 接头缝隙；输出分辨率变化时几何等比缩放。
 *
 * 对照管线 segments：逐段 Butt 四边形，保留朴素实现的尖角/接缝特征，
 * 仅供校样页 A/B 对照与问题定位。
 */

import { lerp, smoothstep } from './types.js';

/** 文档像素坐标 + 该点笔宽（文档像素） */
export interface DocPoint {
  x: number;
  y: number;
  w: number;
}

export interface Vec2 {
  x: number;
  y: number;
}

/** 与 CanvasRenderingContext2D / Path2D 共同结构的路径接收端 */
export interface PathSink {
  moveTo(x: number, y: number): void;
  lineTo(x: number, y: number): void;
  closePath(): void;
}

const EPS_POS = 1e-6;

/** 合并连续重合点（停顿/重复采集），宽度取均值，避免零长度段与法线退化 */
export function dedupeConsecutive(points: DocPoint[]): DocPoint[] {
  const out: DocPoint[] = [];
  for (const p of points) {
    const last = out[out.length - 1];
    if (last && Math.hypot(p.x - last.x, p.y - last.y) <= EPS_POS) {
      // 位置视为同一点；宽度按样本数平均，稳定宽度跳变
      const count = (last as DocPoint & { _n?: number })._n ?? 1;
      const n = count + 1;
      last.w = (last.w * count + p.w) / n;
      (last as DocPoint & { _n?: number })._n = n;
    } else {
      out.push({ x: p.x, y: p.y, w: p.w });
    }
  }
  return out.map((p) => ({ x: p.x, y: p.y, w: p.w }));
}

function lerpVec(a: Vec2, b: Vec2, u: number): Vec2 {
  return { x: lerp(a.x, b.x, u), y: lerp(a.y, b.y, u) };
}

/** 向心 Catmull-Rom 插值（alpha=0.5），避免稀疏点处过冲 */
function centripetalCR(p0: Vec2, p1: Vec2, p2: Vec2, p3: Vec2, u: number): Vec2 {
  const knot = (a: Vec2, b: Vec2, t: number): number => {
    const d = Math.hypot(b.x - a.x, b.y - a.y);
    return t + Math.pow(d, 0.5);
  };
  const t0 = 0;
  const t1 = knot(p0, p1, t0);
  const t2 = knot(p1, p2, t1);
  const t3 = knot(p2, p3, t2);
  const t = t1 + (t2 - t1) * u;

  const d01 = t1 - t0 || 1;
  const d12 = t2 - t1 || 1;
  const d23 = t3 - t2 || 1;
  const d02 = t2 - t0 || 1;
  const d13 = t3 - t1 || 1;

  const a1 = lerpVec(p0, p1, (t - t0) / d01);
  const a2 = lerpVec(p1, p2, (t - t1) / d12);
  const a3 = lerpVec(p2, p3, (t - t2) / d23);
  const b1 = lerpVec(a1, a2, (t - t0) / d02);
  const b2 = lerpVec(a2, a3, (t - t1) / d13);
  return lerpVec(b1, b2, (t - t1) / d12);
}

export interface DensifyOptions {
  /** 密化目标间距（文档像素） */
  spacing?: number;
  /** 单段最多采样数，防止异常长段爆炸 */
  maxPerSegment?: number;
  /** 端帽/圆弧细分段数 */
  capSegments?: number;
}

/**
 * 把控制点点列密化为平滑中心线，宽度沿曲线 smoothstep 插值。
 * 输出点的 w 即该处完整笔宽。
 */
export function densifySpline(controls: DocPoint[], opts: DensifyOptions = {}): DocPoint[] {
  const spacing = opts.spacing ?? 1.1;
  const maxPerSegment = opts.maxPerSegment ?? 160;
  const pts = dedupeConsecutive(controls);
  if (pts.length === 0) return [];
  if (pts.length === 1) return [{ ...pts[0] }];

  const out: DocPoint[] = [];
  const push = (p: Vec2, w: number) => out.push({ x: p.x, y: p.y, w });

  if (pts.length === 2) {
    const [a, b] = pts;
    const len = Math.hypot(b.x - a.x, b.y - a.y);
    const n = Math.min(maxPerSegment, Math.max(2, Math.ceil(len / spacing)));
    for (let k = 0; k <= n; k++) {
      const u = k / n;
      push(lerpVec(a, b, u), lerp(a.w, b.w, smoothstep(u)));
    }
    return out;
  }

  for (let i = 0; i < pts.length - 1; i++) {
    const p0 = pts[i - 1] ?? pts[i];
    const p1 = pts[i];
    const p2 = pts[i + 1];
    const p3 = pts[i + 2] ?? pts[i + 1];
    const len = Math.hypot(p2.x - p1.x, p2.y - p1.y);
    const n = Math.min(maxPerSegment, Math.max(2, Math.ceil(len / spacing)));
    // 每段都包含起点；最后一段额外包含终点，避免重复点
    const startK = i === 0 ? 0 : 1;
    for (let k = startK; k <= n; k++) {
      const u = k / n;
      const pos = centripetalCR(p0, p1, p2, p3, u);
      push(pos, lerp(p1.w, p2.w, smoothstep(u)));
    }
  }
  return out;
}

function rotateVec(v: Vec2, angle: number): Vec2 {
  const c = Math.cos(angle);
  const s = Math.sin(angle);
  return { x: v.x * c - v.y * s, y: v.x * s + v.y * c };
}

/** 选择半圆扫向：使 k=K/2 处的方向最接近 want */
function capArcPoints(center: DocPoint, fromOffset: Vec2, want: Vec2, segments: number): Vec2[] {
  const r = Math.hypot(fromOffset.x, fromOffset.y);
  if (r <= EPS_POS) return [{ x: center.x, y: center.y }];
  const midPlus = rotateVec(fromOffset, Math.PI / 2);
  const dotPlus = midPlus.x * want.x + midPlus.y * want.y;
  const sign = dotPlus >= 0 ? 1 : -1;
  const arc: Vec2[] = [];
  for (let k = 1; k < segments; k++) {
    const a = (sign * Math.PI * k) / segments;
    const o = rotateVec(fromOffset, a);
    arc.push({ x: center.x + o.x, y: center.y + o.y });
  }
  return arc;
}

/**
 * 构建整条 Ribbon 的闭合轮廓顶点（含圆端帽）。
 * 返回的点序可直接 moveTo + lineTo 串成一个多边形。
 */
export function buildRibbonOutline(center: DocPoint[], capSegments = 14): Vec2[] {
  const q = center;
  if (q.length === 0) return [];
  if (q.length === 1) {
    // 单点（点按 / 全重复）：画圆斑
    const r = Math.max(0, q[0].w / 2);
    const circle: Vec2[] = [];
    const K = Math.max(12, capSegments * 2);
    for (let k = 0; k < K; k++) {
      const a = (Math.PI * 2 * k) / K;
      circle.push({ x: q[0].x + Math.cos(a) * r, y: q[0].y + Math.sin(a) * r });
    }
    return circle;
  }

  const m = q.length;
  const tangents: Vec2[] = new Array(m);
  const normals: Vec2[] = new Array(m);
  for (let j = 0; j < m; j++) {
    let t: Vec2;
    if (j === 0) t = { x: q[1].x - q[0].x, y: q[1].y - q[0].y };
    else if (j === m - 1) t = { x: q[m - 1].x - q[m - 2].x, y: q[m - 1].y - q[m - 2].y };
    else t = { x: q[j + 1].x - q[j - 1].x, y: q[j + 1].y - q[j - 1].y };
    let len = Math.hypot(t.x, t.y);
    if (len <= EPS_POS) {
      t = j > 0 ? tangents[j - 1] ?? { x: 1, y: 0 } : { x: 1, y: 0 };
      len = Math.hypot(t.x, t.y) || 1;
    }
    tangents[j] = { x: t.x / len, y: t.y / len };
    normals[j] = { x: -tangents[j].y, y: tangents[j].x };
  }

  const left: Vec2[] = q.map((p, j) => ({
    x: p.x + normals[j].x * (p.w / 2),
    y: p.y + normals[j].y * (p.w / 2),
  }));
  const right: Vec2[] = q.map((p, j) => ({
    x: p.x - normals[j].x * (p.w / 2),
    y: p.y - normals[j].y * (p.w / 2),
  }));

  const outline: Vec2[] = [];
  // 起点：右侧起点
  outline.push(right[0]);
  // 起点圆帽：从 R0 绕向后退方向(-t0)到 L0
  const startFrom: Vec2 = { x: right[0].x - q[0].x, y: right[0].y - q[0].y };
  const backDir: Vec2 = { x: -tangents[0].x, y: -tangents[0].y };
  outline.push(...capArcPoints(q[0], startFrom, backDir, capSegments));
  outline.push(left[0]);
  // 左侧 → 末端
  for (let j = 1; j < m; j++) outline.push(left[j]);
  // 末端圆帽：从 Llast 绕向前进方向(+t)到 Rlast
  const endFrom: Vec2 = { x: left[m - 1].x - q[m - 1].x, y: left[m - 1].y - q[m - 1].y };
  outline.push(...capArcPoints(q[m - 1], endFrom, tangents[m - 1]!, capSegments));
  outline.push(right[m - 1]);
  // 右侧反向回到起点
  for (let j = m - 2; j >= 1; j--) outline.push(right[j]);
  return outline;
}

/** 把闭合多边形 trace 到任意 PathSink */
export function tracePolygon(sink: PathSink, pts: Vec2[]): void {
  if (pts.length === 0) return;
  sink.moveTo(pts[0]!.x, pts[0]!.y);
  for (let i = 1; i < pts.length; i++) sink.lineTo(pts[i]!.x, pts[i]!.y);
  sink.closePath();
}

export interface Quad {
  a: Vec2;
  b: Vec2;
  c: Vec2;
  d: Vec2;
}

/**
 * 对照模式：为每段控制点点列生成独立 Butt 四边形（宽度按端点分别取）。
 * 相邻四边形不共享斜边，转弯处自然出现尖角/缝隙，叠加时 alpha 会累积。
 */
export function buildSegmentQuads(controls: DocPoint[]): Quad[] {
  const pts = dedupeConsecutive(controls);
  const quads: Quad[] = [];
  for (let i = 0; i < pts.length - 1; i++) {
    const p0 = pts[i]!;
    const p1 = pts[i + 1]!;
    const dx = p1.x - p0.x;
    const dy = p1.y - p0.y;
    const len = Math.hypot(dx, dy);
    if (len <= EPS_POS) continue;
    const nx = -dy / len;
    const ny = dx / len;
    const h0 = p0.w / 2;
    const h1 = p1.w / 2;
    quads.push({
      a: { x: p0.x + nx * h0, y: p0.y + ny * h0 },
      b: { x: p1.x + nx * h1, y: p1.y + ny * h1 },
      c: { x: p1.x - nx * h1, y: p1.y - ny * h1 },
      d: { x: p0.x - nx * h0, y: p0.y - ny * h0 },
    });
  }
  return quads;
}

export function traceQuad(sink: PathSink, q: Quad): void {
  sink.moveTo(q.a.x, q.a.y);
  sink.lineTo(q.b.x, q.b.y);
  sink.lineTo(q.c.x, q.c.y);
  sink.lineTo(q.d.x, q.d.y);
  sink.closePath();
}

/** 点到线段距离（用于标记/检测） */
export function pointSegmentDistance(p: Vec2, a: Vec2, b: Vec2): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const len2 = dx * dx + dy * dy;
  if (len2 <= EPS_POS) return Math.hypot(p.x - a.x, p.y - a.y);
  let u = ((p.x - a.x) * dx + (p.y - a.y) * dy) / len2;
  u = Math.max(0, Math.min(1, u));
  return Math.hypot(p.x - (a.x + u * dx), p.y - (a.y + u * dy));
}

/** 两线段是否相交（含端点），返回交点或 null。坐标为文档像素。 */
export function segmentIntersection(a: Vec2, b: Vec2, c: Vec2, d: Vec2): Vec2 | null {
  const rX = b.x - a.x;
  const rY = b.y - a.y;
  const sX = d.x - c.x;
  const sY = d.y - c.y;
  const denom = rX * sY - rY * sX;
  if (Math.abs(denom) < 1e-12) return null; // 平行/共线不在此处理
  const qpX = c.x - a.x;
  const qpY = c.y - a.y;
  const t = (qpX * sY - qpY * sX) / denom;
  const u = (qpX * rY - qpY * rX) / denom;
  if (t < -1e-9 || t > 1 + 1e-9 || u < -1e-9 || u > 1 + 1e-9) return null;
  return { x: a.x + t * rX, y: a.y + t * rY };
}
