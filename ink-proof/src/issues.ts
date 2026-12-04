/**
 * 笔迹体检：在原始采样折线（文档像素坐标）上定位
 * 慢转弯/折角、极稀疏段、同笔自交、两笔相接，以及停顿/重复点/零压力等
 * 数据特征。
 *
 * 检测使用原始数据，与渲染管线无关——稳定 Ribbon 修好的是「呈现」，
 * 体检帮助用户在放大时回到「问题出在哪个采样位置」。
 *
 * 输出分两层：
 * - stats：原始检测计数（供数据体检栏）；
 * - markers：按类型做空间聚类后的「热点标记」，避免一圈 30° 采样点
 *   产生几十个重叠标记；每个聚类保留最严重的代表点与时间。
 */

import type { InkFile, InkStroke } from './types.js';
import {
  segmentIntersection,
  pointSegmentDistance,
  type Vec2,
} from './geometry.js';

export type IssueKind = 'corner' | 'sparse' | 'cross' | 'junction' | 'data';

export interface IssueMarker {
  kind: IssueKind;
  /** 文档像素坐标（聚类代表点） */
  x: number;
  y: number;
  /** 该位置对应的时间（用于回放过滤与点击跳转） */
  t: number;
  strokeIds: string[];
  label: string;
  detail: string;
  /** 严重度（越大越优先作为聚类代表） */
  score?: number;
  /** 该聚类合并了多少个原始特征 */
  merged?: number;
}

export interface FileStats {
  strokes: number;
  points: number;
  durationMs: number;
  duplicatePoints: number;
  zeroPressurePoints: number;
  sparseSegments: number;
  longPauses: number;
  sharpTurns: number;
  selfCrossings: number;
  junctions: number;
}

export interface FileAnalysis {
  markers: IssueMarker[];
  stats: FileStats;
}

interface RawSeg {
  a: Vec2;
  b: Vec2;
  t0: number;
  t1: number;
  strokeId: string;
  index: number;
}

const SHARP_ANGLE = 0.7; // 单顶点转向 ≈ 40°
const WINDOW_TURN = 1.1; // ±3 顶点窗口累计转向 ≈ 63°（捕捉缓慢大转弯）
const WINDOW_HALF = 3;
const SPARSE_LEN = 24; // 文档像素
const SPARSE_TURN = 0.45; // 长段相邻端点转向 ≈ 26°
const JUNCTION_DIST = 4; // 文档像素

/** 各类型聚类半径（文档像素） */
const CLUSTER_RADIUS: Record<IssueKind, number> = {
  corner: 58,
  sparse: 46,
  cross: 12,
  junction: 12,
  data: 40,
};

function heading(a: Vec2, b: Vec2): number {
  return Math.atan2(b.y - a.y, b.x - a.x);
}

function angleDelta(a: number, b: number): number {
  let d = b - a;
  while (d > Math.PI) d -= Math.PI * 2;
  while (d < -Math.PI) d += Math.PI * 2;
  return Math.abs(d);
}

/**
 * 同类型标记按空间距离做连通聚类（并查集），每簇保留 score 最高的代表。
 * 这样圆周上一串 30° 采样折角会合并成一个「转弯区域」标记。
 */
function clusterMarkers(markers: IssueMarker[]): IssueMarker[] {
  const parent = markers.map((_, i) => i);
  const find = (i: number): number => {
    while (parent[i] !== i) {
      parent[i] = parent[parent[i]!]!;
      i = parent[i]!;
    }
    return i;
  };
  const union = (a: number, b: number) => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent[rb] = ra;
  };

  for (let i = 0; i < markers.length; i++) {
    for (let j = i + 1; j < markers.length; j++) {
      const a = markers[i]!;
      const b = markers[j]!;
      if (a.kind !== b.kind) continue;
      const r = CLUSTER_RADIUS[a.kind];
      if (Math.hypot(a.x - b.x, a.y - b.y) <= r) union(i, j);
    }
  }

  const clusters = new Map<number, number[]>();
  markers.forEach((_, i) => {
    const root = find(i);
    if (!clusters.has(root)) clusters.set(root, []);
    clusters.get(root)!.push(i);
  });

  const out: IssueMarker[] = [];
  for (const ids of clusters.values()) {
    const members = ids.map((i) => markers[i]!);
    let rep = members[0]!;
    for (const m of members.slice(1)) {
      if ((m.score ?? 0) > (rep.score ?? 0)) rep = m;
    }
    const strokeIds = [...new Set(members.flatMap((m) => m.strokeIds))];
    out.push({
      ...rep,
      strokeIds,
      merged: members.length,
      detail:
        members.length > 1
          ? `${rep.detail}（区域内合并 ${members.length} 个检测特征）`
          : rep.detail,
    });
  }
  return out;
}

function strokeSegs(stroke: InkStroke, canvas: { width: number; height: number }): RawSeg[] {
  const segs: RawSeg[] = [];
  const pts = stroke.points.map((p) => ({ x: p.x * canvas.width, y: p.y * canvas.height }));
  for (let i = 0; i < pts.length - 1; i++) {
    segs.push({
      a: pts[i]!,
      b: pts[i + 1]!,
      t0: stroke.points[i]!.t,
      t1: stroke.points[i + 1]!.t,
      strokeId: stroke.id ?? 'stroke',
      index: i,
    });
  }
  return segs;
}

export function analyzeFile(file: InkFile): FileAnalysis {
  const raw: IssueMarker[] = [];
  const stats: FileStats = {
    strokes: file.strokes.length,
    points: 0,
    durationMs: 0,
    duplicatePoints: 0,
    zeroPressurePoints: 0,
    sparseSegments: 0,
    longPauses: 0,
    sharpTurns: 0,
    selfCrossings: 0,
    junctions: 0,
  };

  const allTimes = file.strokes.flatMap((s) => s.points.map((p) => p.t));
  const rangeStart = Math.min(...allTimes, 0);
  const rangeEnd = Math.max(...allTimes, 0);
  stats.durationMs = Math.max(0, rangeEnd - rangeStart);

  for (const stroke of file.strokes) {
    stats.points += stroke.points.length;
    const canvas = file.canvas;
    const sid = stroke.id ?? 'stroke';
    const pts = stroke.points.map((p) => ({
      x: p.x * canvas.width,
      y: p.y * canvas.height,
      t: p.t,
      p: p.p,
    }));
    // 几何分析使用「连续重合点合并」后的点列（与渲染器 dedupeConsecutive 一致）：
    // 停顿/重复簇合并为一个点后，到达段与离开段成为相邻段，
    // 不会把同一停顿簇误报成自交或 180° 尖角。
    const geo: { x: number; y: number; t: number }[] = [];
    for (const p of pts) {
      const last = geo[geo.length - 1];
      if (last && Math.hypot(p.x - last.x, p.y - last.y) <= 0.01) continue;
      geo.push({ x: p.x, y: p.y, t: p.t });
    }
    const segs: RawSeg[] = [];
    for (let i = 0; i < geo.length - 1; i++) {
      segs.push({
        a: { x: geo[i]!.x, y: geo[i]!.y },
        b: { x: geo[i + 1]!.x, y: geo[i + 1]!.y },
        t0: geo[i]!.t,
        t1: geo[i + 1]!.t,
        strokeId: sid,
        index: i,
      });
    }

    // ---- 数据特征统计 ----
    for (const p of pts) {
      if (p.p <= 0.001) stats.zeroPressurePoints++;
    }
    for (let i = 1; i < pts.length; i++) {
      const d = Math.hypot(pts[i]!.x - pts[i - 1]!.x, pts[i]!.y - pts[i - 1]!.y);
      if (d <= 0.01) stats.duplicatePoints++;
      const dt = pts[i]!.t - pts[i - 1]!.t;
      if (dt >= 400 && d < 3) {
        stats.longPauses++;
        raw.push({
          kind: 'data',
          x: pts[i]!.x,
          y: pts[i]!.y,
          t: pts[i]!.t,
          strokeIds: [sid],
          label: '停顿',
          detail: `${Math.round(dt)}ms 近乎静止（位移 ${d.toFixed(2)}px）；停顿簇不得与下一笔误连`,
          score: 2,
        });
      }
    }

    // ---- 顶点转向角（零长度重复段不参与，避免把重合点误判成 180° 尖角）----
    const headings: (number | null)[] = segs.map((s) => {
      const len = Math.hypot(s.b.x - s.a.x, s.b.y - s.a.y);
      return len > 1e-6 ? heading(s.a, s.b) : null;
    });
    const turnAt = new Array<number>(geo.length).fill(0);
    for (let i = 1; i < geo.length - 1; i++) {
      const hPrev = headings[i - 1];
      const hNext = headings[i];
      if (hPrev !== null && hNext !== null) turnAt[i] = angleDelta(hPrev, hNext);
    }
    // 按顶点窗口累计转向：慢转弯每个采样点转角都小，窗口求和后仍显著
    const windowTurn = new Array<number>(geo.length).fill(0);
    for (let i = 1; i < geo.length - 1; i++) {
      let acc = 0;
      for (let k = Math.max(1, i - WINDOW_HALF); k <= Math.min(geo.length - 2, i + WINDOW_HALF); k++) {
        acc += turnAt[k]!;
      }
      windowTurn[i] = acc;
    }

    // ---- 转弯 / 折角候选 ----
    for (let i = 1; i < geo.length - 1; i++) {
      const sharp = turnAt[i]! >= SHARP_ANGLE;
      const cumulative = windowTurn[i]! >= WINDOW_TURN;
      if (!sharp && !cumulative) continue;
      stats.sharpTurns++;
      const angle = Math.max(turnAt[i]!, windowTurn[i]!);
      raw.push({
        kind: 'corner',
        x: geo[i]!.x,
        y: geo[i]!.y,
        t: geo[i]!.t,
        strokeIds: [sid],
        label: sharp ? '尖锐折角' : '慢转弯',
        detail: `采样点 #${i} 附近转向约 ${(angle * 180 / Math.PI).toFixed(0)}°；放大后朴素渲染易冒尖角/接缝`,
        score: angle,
      });
    }

    // ---- 极稀疏段：长段且相邻处有明显方向变化（长弦切弯）----
    for (const seg of segs) {
      const len = Math.hypot(seg.b.x - seg.a.x, seg.b.y - seg.a.y);
      if (len < SPARSE_LEN) continue;
      const turnHere = Math.max(turnAt[seg.index] ?? 0, turnAt[seg.index + 1] ?? 0);
      if (turnHere < SPARSE_TURN) continue;
      stats.sparseSegments++;
      raw.push({
        kind: 'sparse',
        x: (seg.a.x + seg.b.x) / 2,
        y: (seg.a.y + seg.b.y) / 2,
        t: (seg.t0 + seg.t1) / 2,
        strokeIds: [sid],
        label: '极稀疏采样',
        detail: `相邻采样点间距 ${len.toFixed(1)}px，且端部转向 ${(turnHere * 180 / Math.PI).toFixed(0)}°；朴素折线会露出直边`,
        score: len,
      });
    }

    // ---- 同笔自交（非相邻段）----
    for (let i = 0; i < segs.length; i++) {
      for (let j = i + 2; j < segs.length; j++) {
        const s1 = segs[i]!;
        const s2 = segs[j]!;
        const hit = segmentIntersection(s1.a, s1.b, s2.a, s2.b);
        if (!hit) continue;
        stats.selfCrossings++;
        raw.push({
          kind: 'cross',
          x: hit.x,
          y: hit.y,
          t: s2.t0,
          strokeIds: [sid],
          label: '同笔自交',
          detail: `第 ${i + 1} 段与第 ${j + 1} 段相交；稳定管线在同一图层内填满且不重复加深`,
          score: 1,
        });
      }
    }
  }

  // ---- 两笔相接 / 端点落段相盖 ----
  for (let a = 0; a < file.strokes.length; a++) {
    for (let b = a + 1; b < file.strokes.length; b++) {
      const sa = file.strokes[a]!;
      const sb = file.strokes[b]!;
      const ca = sa.points.map((p) => ({ x: p.x * file.canvas.width, y: p.y * file.canvas.height }));
      const cb = sb.points.map((p) => ({ x: p.x * file.canvas.width, y: p.y * file.canvas.height }));
      const endsA = [ca[0]!, ca[ca.length - 1]!];
      const endsB = [cb[0]!, cb[cb.length - 1]!];
      let best: { p: Vec2; d: number } | null = null;
      const consider = (p: Vec2, q: Vec2) => {
        const d = Math.hypot(p.x - q.x, p.y - q.y);
        if (!best || d < best.d) best = { p: { x: (p.x + q.x) / 2, y: (p.y + q.y) / 2 }, d };
      };
      for (const ea of endsA) for (const eb of endsB) consider(ea, eb);
      for (const ea of endsA) {
        for (const seg of strokeSegs(sb, file.canvas)) {
          const d = pointSegmentDistance(ea, seg.a, seg.b);
          if (d < JUNCTION_DIST && (!best || d < best.d)) best = { p: ea, d };
        }
      }
      for (const eb of endsB) {
        for (const seg of strokeSegs(sa, file.canvas)) {
          const d = pointSegmentDistance(eb, seg.a, seg.b);
          if (d < JUNCTION_DIST && (!best || d < best.d)) best = { p: eb, d };
        }
      }
      if (best && best.d <= JUNCTION_DIST) {
        stats.junctions++;
        raw.push({
          kind: 'junction',
          x: best.p.x,
          y: best.p.y,
          t: sb.points[0]!.t,
          strokeIds: [sa.id ?? `stroke-${a + 1}`, sb.id ?? `stroke-${b + 1}`],
          label: '两笔相接',
          detail: `独立笔画间距 ${best.d.toFixed(1)}px；按绘制顺序分层叠加，保留叠墨效果`,
          score: 2,
        });
      }
    }
  }

  const markers = clusterMarkers(raw).sort((m1, m2) => m1.t - m2.t);
  return { markers, stats };
}

/** 标记颜色（屏幕叠加与图例共用） */
export const ISSUE_COLORS: Record<IssueKind, string> = {
  corner: '#e0524d',
  sparse: '#d98a1f',
  cross: '#8b5cf6',
  junction: '#2563eb',
  data: '#0d9488',
};

export const ISSUE_LABELS: Record<IssueKind, string> = {
  corner: '转弯/折角',
  sparse: '稀疏采样',
  cross: '同笔自交',
  junction: '两笔相接',
  data: '数据特征',
};
