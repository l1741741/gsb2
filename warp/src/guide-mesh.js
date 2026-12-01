// 辅助线对齐的非均匀结构化网格系统。
//
// 思路：把用户标注的横/纵辅助线直接变成网格的行/列坐标线——
//   * 网格规范坐标 uCoords/vCoords 包含每条辅助线的目标位置（横線固定 v、竖线固定 u），
//     相邻固定坐标之间再细分 guideSubdiv 段，保证曲线有足够自由度；
//   * 每条辅助线对应的整行/整列节点都是【直接锚点】：目标点取标注折线上的点，
//     相邻“垂直辅助线交点”之间按区间内弧长定位，避免整条弧长参数与海报参数的尺度偏差；
//   * 横纵折线的实际交点是同一个网格节点，用交点坐标做强锚点（两族共享同一目标），
//     从结构上消除双向约束在交点处的矛盾与折叠；
//   * 非引导线上的内部节点没有锚点，由曲率正则 + 单位先验在最小二乘中平滑填充。
//
// 输出的行系统与 solve.js 的 CG 求解器兼容（行 = { entries:[{k,w}], b }）。

import {
  clamp, lerp, firstPolylineIntersection,
} from './geometry.js';
import { DEFAULT_SETTINGS } from './project.js';

/** 构造严格递增的规范坐标：包含 fixedValues（辅助线目标）与 0/1，区间内细分。 */
export function buildCanonicalCoords(fixedValues, subdiv, fallbackCount) {
  const fixed = [...new Set(
    (fixedValues ?? [])
      .map((v) => Number(v))
      .filter((v) => Number.isFinite(v))
      .map((v) => clamp(v, 0, 1)),
  )].sort((a, b) => a - b);
  if (fixed.length === 0) {
    return Array.from({ length: fallbackCount + 1 }, (_, i) => i / fallbackCount);
  }
  const sorted = [...new Set([0, 1, ...fixed])].sort((a, b) => a - b);
  const n = Math.max(1, Math.floor(subdiv));
  const coords = [];
  for (let k = 0; k < sorted.length - 1; k += 1) {
    const a = sorted[k];
    const b = sorted[k + 1];
    for (let s = 0; s < n; s += 1) coords.push(a + ((b - a) * s) / n);
  }
  coords.push(1);
  return coords;
}

export function nearestCoordIndex(coords, value) {
  let best = 0;
  let bestDist = Infinity;
  for (let i = 0; i < coords.length; i += 1) {
    const d = Math.abs(coords[i] - value);
    if (d < bestDist) {
      bestDist = d;
      best = i;
    }
  }
  return best;
}

function arcTable(poly) {
  const segments = [];
  let total = 0;
  for (let i = 1; i < poly.length; i += 1) {
    const len = Math.hypot(poly[i].x - poly[i - 1].x, poly[i].y - poly[i - 1].y);
    segments.push({ index: i, len, start: total });
    total += len;
  }
  return { segments, total };
}

/** 折线上某点（位于某条线段上）对应的累计弧长。 */
function arcDistanceOfPoint(poly, table, point) {
  let best = null;
  for (const seg of table.segments) {
    const a = poly[seg.index - 1];
    const b = poly[seg.index];
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const len2 = dx * dx + dy * dy;
    let t = len2 > 1e-12 ? ((point.x - a.x) * dx + (point.y - a.y) * dy) / len2 : 0;
    t = clamp(t, 0, 1);
    const px = a.x + dx * t;
    const py = a.y + dy * t;
    const dist = Math.hypot(point.x - px, point.y - py);
    if (!best || dist < best.dist) best = { dist, arc: seg.start + t * seg.len };
  }
  return best ? best.arc : 0;
}

/** 按累计弧长取折线上的点。 */
function pointAtArcDistance(poly, table, distance) {
  const target = clamp(distance, 0, table.total || 0);
  const segs = table.segments;
  let si = 0;
  while (si < segs.length - 1 && segs[si].start + segs[si].len < target) si += 1;
  const seg = segs[si];
  const p0 = poly[seg.index - 1];
  const p1 = poly[seg.index];
  const f = seg.len > 1e-9 ? clamp((target - seg.start) / seg.len, 0, 1) : 0;
  return { x: lerp(p0.x, p1.x, f), y: lerp(p0.y, p1.y, f) };
}

/**
 * 一条辅助线沿自身方向的边界记录：span 端点 + 与每条反向辅助线的实际交点。
 * canon 是该边界在【沿线规范轴】上的坐标（h 线为 u，v 线为 v）。
 */
function guideBoundaryRecords(guide, perpendicular) {
  const span = Array.isArray(guide.span) && guide.span.length === 2 ? guide.span : [0, 1];
  const records = [
    { canon: span[0], point: guide.points[0], kind: 'end' },
    { canon: span[1], point: guide.points[guide.points.length - 1], kind: 'end' },
  ];
  for (const other of perpendicular) {
    const point = firstPolylineIntersection(guide.points, other.points);
    if (point) {
      records.push({ canon: other.target, point, kind: 'cross', otherId: other.id });
    }
  }
  records.sort((a, b) => a.canon - b.canon);
  // 合并 canonical 几乎重合的记录（保留交点记录）。
  const merged = [];
  for (const rec of records) {
    const last = merged[merged.length - 1];
    if (last && Math.abs(last.canon - rec.canon) < 1e-6) {
      if (rec.kind === 'cross') merged[merged.length - 1] = rec;
      continue;
    }
    merged.push(rec);
  }
  return merged;
}

/**
 * 构建引导对齐网格的最小二乘行系统。
 * 返回 { rows, n, cols, rows: gridRows, uCoords, vCoords, anchorCount, crossingCount }。
 */
export function buildGuideSystem(guides, imageWidth, imageHeight, settings = {}) {
  const s = { ...DEFAULT_SETTINGS, ...settings };
  const list = Array.isArray(guides) ? guides : [];
  const horizontal = list.filter((g) => g.orientation === 'h' && g.points?.length >= 2);
  const vertical = list.filter((g) => g.orientation === 'v' && g.points?.length >= 2);

  const uCoords = buildCanonicalCoords(
    vertical.map((g) => g.target), s.guideSubdiv ?? 5, s.meshCols ?? 40,
  );
  const vCoords = buildCanonicalCoords(
    horizontal.map((g) => g.target), s.guideSubdiv ?? 5, s.meshRows ?? 30,
  );
  const cols = uCoords.length - 1;
  const gridRows = vCoords.length - 1;
  const stride = cols + 1;
  const nodeCount = (gridRows + 1) * stride;
  const n = 2 * nodeCount;

  const anchors = new Map(); // nodeId -> { x, y, w }
  const addAnchor = (id, point, weight) => {
    const existing = anchors.get(id);
    if (!existing || weight > existing.w) {
      anchors.set(id, { x: point.x, y: point.y, w: weight });
    }
  };

  const anchorWeight = s.anchorWeight ?? 2;
  const crossWeight = s.crossWeight ?? 8;
  let crossingCount = 0;

  // 横线 -> 网格行：行节点按所在 canonical 区间，在相邻边界点之间沿弧长定位。
  for (const g of horizontal) {
    const rowIndex = nearestCoordIndex(vCoords, g.target);
    const records = guideBoundaryRecords(g, vertical);
    const table = arcTable(g.points);
    const arcOf = records.map((rec) => arcDistanceOfPoint(g.points, table, rec.point));
    const span = Array.isArray(g.span) && g.span.length === 2 ? g.span : [0, 1];
    for (let ci = 0; ci <= cols; ci += 1) {
      const canon = uCoords[ci];
      if (canon < span[0] - 1e-9 || canon > span[1] + 1e-9) continue;
      let k = 0;
      while (k < records.length - 2 && canon > records[k + 1].canon + 1e-12) k += 1;
      const a = records[k];
      const b = records[k + 1] ?? records[k];
      const denom = b.canon - a.canon;
      const f = denom > 1e-12 ? clamp((canon - a.canon) / denom, 0, 1) : 0;
      const arc = lerp(arcOf[k], arcOf[k + 1] ?? arcOf[k], f);
      const point = pointAtArcDistance(g.points, table, arc);
      addAnchor(rowIndex * stride + ci, point, anchorWeight);
    }
  }

  // 竖线 -> 网格列（对称）。
  for (const g of vertical) {
    const colIndex = nearestCoordIndex(uCoords, g.target);
    const records = guideBoundaryRecords(g, horizontal);
    const table = arcTable(g.points);
    const arcOf = records.map((rec) => arcDistanceOfPoint(g.points, table, rec.point));
    const span = Array.isArray(g.span) && g.span.length === 2 ? g.span : [0, 1];
    for (let rj = 0; rj <= gridRows; rj += 1) {
      const canon = vCoords[rj];
      if (canon < span[0] - 1e-9 || canon > span[1] + 1e-9) continue;
      let k = 0;
      while (k < records.length - 2 && canon > records[k + 1].canon + 1e-12) k += 1;
      const a = records[k];
      const b = records[k + 1] ?? records[k];
      const denom = b.canon - a.canon;
      const f = denom > 1e-12 ? clamp((canon - a.canon) / denom, 0, 1) : 0;
      const arc = lerp(arcOf[k], arcOf[k + 1] ?? arcOf[k], f);
      const point = pointAtArcDistance(g.points, table, arc);
      addAnchor(rj * stride + colIndex, point, anchorWeight);
    }
  }

  // 横纵实际交点 -> 共享网格节点的强锚点（两族同一目标）。
  for (const h of horizontal) {
    for (const v of vertical) {
      const point = firstPolylineIntersection(h.points, v.points);
      if (!point) continue;
      const rowIndex = nearestCoordIndex(vCoords, h.target);
      const colIndex = nearestCoordIndex(uCoords, v.target);
      addAnchor(rowIndex * stride + colIndex, point, crossWeight);
      crossingCount += 1;
    }
  }

  const rows = [];
  for (const [id, anchor] of anchors) {
    rows.push({ entries: [{ k: 2 * id, w: anchor.w }], b: anchor.x * anchor.w });
    rows.push({ entries: [{ k: 2 * id + 1, w: anchor.w }], b: anchor.y * anchor.w });
  }

  // 曲率正则：索引域二阶差分（对均匀索引下的仿射映射为 0；坐标间隔变化平缓）。
  const lambda = s.smoothness ?? 0.06;
  if (lambda > 0) {
    for (let rj = 0; rj <= gridRows; rj += 1) {
      for (let ci = 1; ci < cols; ci += 1) {
        const ids = [rj * stride + ci - 1, rj * stride + ci, rj * stride + ci + 1];
        const coeffs = [lambda, -2 * lambda, lambda];
        for (const offset of [0, 1]) {
          rows.push({ entries: ids.map((id, k) => ({ k: 2 * id + offset, w: coeffs[k] })), b: 0 });
        }
      }
    }
    for (let rj = 1; rj < gridRows; rj += 1) {
      for (let ci = 0; ci <= cols; ci += 1) {
        const ids = [(rj - 1) * stride + ci, rj * stride + ci, (rj + 1) * stride + ci];
        const coeffs = [lambda, -2 * lambda, lambda];
        for (const offset of [0, 1]) {
          rows.push({ entries: ids.map((id, k) => ({ k: 2 * id + offset, w: coeffs[k] })), b: 0 });
        }
      }
    }
  }

  // 单位映射先验（弱）：无引导的方向/区域退化为恒等。
  const mu = s.identityWeight ?? 0.02;
  if (mu > 0) {
    for (let rj = 0; rj <= gridRows; rj += 1) {
      for (let ci = 0; ci <= cols; ci += 1) {
        const id = rj * stride + ci;
        rows.push({ entries: [{ k: 2 * id, w: mu }], b: mu * uCoords[ci] * imageWidth });
        rows.push({ entries: [{ k: 2 * id + 1, w: mu }], b: mu * vCoords[rj] * imageHeight });
      }
    }
  }

  return {
    rows,
    n,
    cols,
    gridRows,
    uCoords,
    vCoords,
    anchorCount: anchors.size,
    crossingCount,
  };
}
