// 横/纵辅助线模型：标注坐标（源 PNG 像素）原样保留，目标规范坐标可编辑。
// orientation 'h'：该线在矫正后的海报中是水平线 -> 固定规范 v = target，沿 u 展开。
// orientation 'v'：该线在矫正后的海报中是竖直线 -> 固定规范 u = target，沿 v 展开。
import {
  clamp, polylineBounds, polylineLength, polylinesIntersect, median, resamplePolyline,
} from './geometry.js';
import { nextId } from './project.js';

export const GUIDE_COLORS = [
  '#ff5d5d', '#ffb020', '#22d3ee', '#a3e635', '#c084fc',
  '#f472b6', '#facc15', '#34d399', '#60a5fa', '#fb923c',
  '#f87171', '#2dd4bf',
];

let colorCursor = 0;
export function pickGuideColor() {
  const color = GUIDE_COLORS[colorCursor % GUIDE_COLORS.length];
  colorCursor += 1;
  return color;
}

export function createGuide(orientation, points, options = {}) {
  if (orientation !== 'h' && orientation !== 'v') {
    throw new TypeError(`guide orientation must be 'h' or 'v', got ${orientation}`);
  }
  const cleanPoints = (points ?? []).map((p) => ({ x: Number(p.x), y: Number(p.y) }));
  return {
    id: options.id ?? nextId(orientation.toUpperCase()),
    orientation,
    // 关键：标注坐标只做数值化拷贝，之后任何求解/渲染都不写回。
    points: cleanPoints,
    target: clamp(Number(options.target ?? 0.5), 0, 1),
    span: Array.isArray(options.span)
      ? [clamp(Number(options.span[0] ?? 0), 0, 1), clamp(Number(options.span[1] ?? 1), 0, 1)]
      : [0, 1],
    color: options.color ?? pickGuideColor(),
    name: options.name ?? `${orientation.toUpperCase()}`,
  };
}

/**
 * 新增一条线时给一个不与已有目标过度重叠的默认 target：
 * 按标注在主方向上的中位坐标排序，取空间相邻目标的中点。
 */
export function defaultTargetFor(existingGuides, orientation, newPoints) {
  const same = existingGuides.filter((g) => g.orientation === orientation);
  const key = orientation === 'h'
    ? median(newPoints.map((p) => p.y))
    : median(newPoints.map((p) => p.x));
  if (same.length === 0) return 0.5;
  const sorted = [...same].sort((a, b) => {
    const ka = orientation === 'h' ? median(a.points.map((p) => p.y)) : median(a.points.map((p) => p.x));
    const kb = orientation === 'h' ? median(b.points.map((p) => p.y)) : median(b.points.map((p) => p.x));
    return ka - kb;
  });
  let predecessor = null;
  let successor = null;
  for (const g of sorted) {
    const gKey = orientation === 'h' ? median(g.points.map((p) => p.y)) : median(g.points.map((p) => p.x));
    if (gKey <= key) predecessor = g;
    if (gKey > key && !successor) successor = g;
  }
  if (predecessor && successor) return clamp((predecessor.target + successor.target) / 2, 0.02, 0.98);
  if (predecessor) return clamp(predecessor.target + 0.12, 0.02, 0.98);
  if (successor) return clamp(successor.target - 0.12, 0.02, 0.98);
  return 0.5;
}

/**
 * 校验标注的几何合理性。返回 { errors: string[], warnings: string[] }。
 * 这里只做“能从标注本身判定”的冲突；求解后的残差/折叠在 solve.evaluateSolution 中。
 */
export function validateGuides(guides, imageSize = { width: Infinity, height: Infinity }) {
  const errors = [];
  const warnings = [];
  const list = Array.isArray(guides) ? guides : [];

  for (const g of list) {
    const label = g.orientation === 'h' ? '横向' : '纵向';
    if (!g.points || g.points.length < 2) {
      errors.push(`${g.id}（${label}线）：至少需要 2 个标注点`);
      continue;
    }
    if (g.points.some((p) => !Number.isFinite(p.x) || !Number.isFinite(p.y))) {
      errors.push(`${g.id}（${label}线）：存在非有限坐标`);
      continue;
    }
    if (polylineLength(g.points) < 8) {
      warnings.push(`${g.id}（${label}线）：标注过短（<8px），约束可能不稳`);
    }
    const bounds = polylineBounds(g.points);
    const outOfImage = g.points.some((p) => p.x < -2 || p.y < -2
      || p.x > imageSize.width + 2 || p.y > imageSize.height + 2);
    if (outOfImage) warnings.push(`${g.id}（${label}线）：部分标注点超出图像范围`);
    // 走向与方向标签明显矛盾（例如把一条竖直曲线标成横线）。
    if (g.orientation === 'h' && bounds.height > bounds.width * 1.15) {
      errors.push(`${g.id}：标记为横线，但标注走向以竖直为主（高 ${bounds.height.toFixed(0)}px > 宽 ${bounds.width.toFixed(0)}px），方向可能标反`);
    }
    if (g.orientation === 'v' && bounds.width > bounds.height * 1.15) {
      errors.push(`${g.id}：标记为竖线，但标注走向以水平为主（宽 ${bounds.width.toFixed(0)}px > 高 ${bounds.height.toFixed(0)}px），方向可能标反`);
    }
    if (g.target < 0 || g.target > 1) errors.push(`${g.id}：目标位置 ${g.target} 超出 [0,1]`);
    if (!Array.isArray(g.span) || g.span[0] >= g.span[1]) {
      errors.push(`${g.id}：沿线范围 span 无效`);
    }
  }

  for (const orientation of ['h', 'v']) {
    const group = list.filter((g) => g.orientation === orientation);
    const label = orientation === 'h' ? '横向' : '纵向';
    // 相同目标位置。
    const byTarget = new Map();
    for (const g of group) {
      const key = g.target.toFixed(4);
      if (byTarget.has(key)) {
        errors.push(`${label}辅助线 ${byTarget.get(key).id} 与 ${g.id} 的目标位置相同（v/u=${g.target}），两条线不能重合为不同约束`);
      } else {
        byTarget.set(key, g);
      }
    }
    // 同方向折线相交 / 重叠：真实海报的同族直线在照片中不应交叉。
    for (let i = 0; i < group.length; i += 1) {
      for (let j = i + 1; j < group.length; j += 1) {
        const a = group[i];
        const b = group[j];
        if (polylinesIntersect(a.points, b.points)) {
          errors.push(`${label}辅助线 ${a.id} 与 ${b.id} 在图中相交或重叠：同族直线不应交叉，标注相互冲突（或其中一条描错了线）`);
        }
      }
    }
  }

  if (list.length === 0) warnings.push('尚未标注任何辅助线：将输出恒等网格，边缘不会被校正');
  return { errors, warnings };
}

/** 规范域中该辅助线对应的目标直线段（用于覆盖场与输出叠加）。 */
export function guideCanonicalSegment(g) {
  const [s0, s1] = g.span ?? [0, 1];
  if (g.orientation === 'h') {
    return {
      a: { u: s0, v: g.target },
      b: { u: s1, v: g.target },
    };
  }
  return {
    a: { u: g.target, v: s0 },
    b: { u: g.target, v: s1 },
  };
}

/** 辅助线外框裁切矩形（规范分数坐标）。缺少某一方向时该轴保留 [0,1]。 */
export function frameCropRect(guides, margin = 0) {
  let u0 = 1;
  let u1 = 0;
  let v0 = 1;
  let v1 = 0;
  let hasV = false; // 竖线固定 u
  let hasH = false; // 横线固定 v
  for (const g of guides) {
    if (g.orientation === 'h') {
      v0 = Math.min(v0, g.target);
      v1 = Math.max(v1, g.target);
      hasH = true;
    } else {
      u0 = Math.min(u0, g.target);
      u1 = Math.max(u1, g.target);
      hasV = true;
    }
  }
  if (!hasV) { u0 = 0; u1 = 1; }
  if (!hasH) { v0 = 0; v1 = 1; }
  const mu = hasV ? margin * (u1 - u0) : 0;
  const mv = hasH ? margin * (v1 - v0) : 0;
  return {
    u0: clamp(u0 - mu, 0, 1),
    u1: clamp(u1 + mu, 0, 1),
    v0: clamp(v0 - mv, 0, 1),
    v1: clamp(v1 + mv, 0, 1),
    hasH,
    hasV,
  };
}

/**
 * 把一条标注折线转换成初始求解约束采样（弧长参数化，仅用于 ICP 前的初解）。
 * 按弧长均匀取 count 个点保证约束密度均匀；规范沿线坐标暂取弧长分数，
 * 之后 solveMesh 的 ICP 最近对应迭代会用当前网格重新确定对应关系，
 * 因此这里不依赖“弧长 == 海报坐标”的强假设。
 * 返回 [{ x, y, u, v }]：x/y 是源像素目标点，u/v 是规范坐标。
 */
export function sampleGuideConstraints(guide, count = 96) {
  const poly = guide.points ?? [];
  if (poly.length < 2) return [];
  const resampled = resamplePolyline(poly, count);
  const [span0, span1] = Array.isArray(guide.span) && guide.span.length === 2
    ? guide.span : [0, 1];
  return resampled.map((p, k) => {
    const arcT = resampled.length === 1 ? 0 : k / (resampled.length - 1);
    const along = span0 + arcT * (span1 - span0);
    const u = guide.orientation === 'h' ? along : guide.target;
    const v = guide.orientation === 'h' ? guide.target : along;
    return { x: p.x, y: p.y, u, v };
  });
}
