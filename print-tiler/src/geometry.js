/**
 * 分幅几何：所有计算都在物理坐标（毫米）中进行。
 *
 * 关键原则（对应策展拼合要求）：
 * 1. 网格步长固定 = 页跨 - 重叠量；任意页的起点都由 step * i 一次算出，
 *    绝不用「上一页起点再加一步」，因此取整误差不会逐页累积。
 * 2. 末页锚定在总长度上（start = total - spanLast），自然形成短边页，
 *    且与前一页的重叠量恰好等于声明重叠量，而不是回退产生的大重叠。
 * 3. 像素边界统一由「绝对物理坐标 × 统一比例」取整，每页独立换算。
 */

/** 浮点噪声清理：保留 6 位小数（纳米级），避免 -0 和 1.9999999 之类的残差。 */
export function roundMm(value) {
  const cleaned = Math.abs(value) < 5e-7 ? 0 : value;
  return Math.round(cleaned * 1e6) / 1e6;
}

function finitePositive(value, name) {
  if (!Number.isFinite(value) || value <= 0) {
    throw new RangeError(`${name} 必须是正数，收到 ${value}`);
  }
  return value;
}

function finiteNonNegative(value, name) {
  if (!Number.isFinite(value) || value < 0) {
    throw new RangeError(`${name} 必须是非负数，收到 ${value}`);
  }
  return value;
}

/**
 * 计算一个方向上的分幅网格。
 *
 * @param {number} total 该方向的壁画总长度（mm）
 * @param {number} span  单页可铺内容长度（mm，即可打印区域扣除标记带后）
 * @param {number} overlap 相邻页重叠长度（mm），0 表示不重叠
 * @returns {{count:number, step:number, span:number, overlap:number, total:number,
 *            pages:Array<{index:number,start:number,span:number,short:boolean}>,
 *            seams:Array<{index:number,position:number,from:number,to:number}>}}
 */
export function axisGrid(total, span, overlap) {
  finitePositive(total, 'total');
  finitePositive(span, 'span');
  finiteNonNegative(overlap, 'overlap');
  if (span > total) {
    // 单页即可容纳：直接返回一页，避免任何外推。
    return {
      total: roundMm(total), span: roundMm(span), overlap: roundMm(overlap),
      count: 1, step: 0,
      pages: [{ index: 0, start: 0, span: roundMm(total), short: true }],
      seams: [],
    };
  }
  if (overlap >= span) {
    throw new RangeError(`重叠量 ${overlap}mm 必须小于单页长度 ${span}mm`);
  }

  const step = span - overlap;
  // 网格步数：覆盖总长所需的最小整数步（带 1e-9 容差吸收浮点误差，整除时不多出一页）。
  const steps = Math.max(1, Math.ceil((total - span) / step - 1e-9));
  const count = steps + 1;
  const pages = [];
  for (let i = 0; i < count; i += 1) {
    let start;
    if (i === count - 1) {
      // 末页起点仍在固定步长网格上（step * steps），只是页跨截短到 total，
      // 因此它与前一页的重叠恰好等于声明重叠，而不是回退产生的大重叠。
      const gridStart = step * steps;
      start = Math.max(0, Math.min(gridStart, total - 1));
    } else {
      start = step * i; // 固定步长，一次乘法
    }
    const pageSpan = Math.min(span, total - start);
    if (start < -1e-9 || pageSpan <= 0) {
      throw new Error(`第 ${i} 页分幅参数异常：起点 ${start}，页跨 ${pageSpan}`);
    }
    pages.push({
      index: i,
      start: roundMm(Math.max(0, start)),
      span: roundMm(pageSpan),
      short: roundMm(pageSpan) < span - 1e-6,
    });
  }

  // 接缝 = 后一页的起点（前一页在此处修剪）。全部由绝对位置给出。
  const seams = [];
  for (let i = 0; i < pages.length - 1; i += 1) {
    const position = pages[i + 1].start;
    seams.push({
      index: i,
      position: roundMm(position),
      from: i,
      to: i + 1,
    });
  }
  return {
    total: roundMm(total), span: roundMm(span),
    overlap: roundMm(overlap), step: roundMm(step), count, pages, seams,
  };
}

/**
 * 由统一的 mm→px 比例，把任意绝对物理坐标换算成像素索引。
 * 同一物理坐标在任何页上都得到同一个像素值——这是重叠区能字节配对的基础。
 */
export function mmToPx(physicalMm, scale) {
  return Math.round(physicalMm * scale);
}

/**
 * 计算一页在源图像素空间中的裁剪矩形（左闭右开）。
 * 坐标 0 和 total 对齐到 0 与图像尺寸，其余边界独立取整。
 */
export function pixelCrop(startMm, spanMm, totalMm, pixelsOnAxis, scale) {
  const start = startMm <= 0 ? 0 : mmToPx(startMm, scale);
  const end = startMm + spanMm >= totalMm - 1e-9
    ? pixelsOnAxis
    : mmToPx(startMm + spanMm, scale);
  return { start, end, size: end - start };
}

/**
 * 相邻两页在像素空间中的重叠区间（两页各自的裁剪坐标，左闭右开）。
 * 因为共享同一比例与同一绝对坐标，两侧像素索引天然一致。
 */
export function overlapPixels(grid, axis, totalMm, pixelsOnAxis, scale) {
  const result = [];
  for (let i = 0; i < grid.pages.length - 1; i += 1) {
    const a = grid.pages[i];
    const b = grid.pages[i + 1];
    const startMm = b.start;
    const endMm = a.start + a.span;
    const pxStart = mmToPx(startMm, scale);
    const pxEnd = endMm >= totalMm - 1e-9 ? pixelsOnAxis : mmToPx(endMm, scale);
    result.push({
      axis,
      from: a.index,
      to: b.index,
      // 在 A 页裁剪坐标中的位置
      inFrom: { start: pxStart - mmToPx(a.start, scale), end: pxEnd - mmToPx(a.start, scale) },
      // 在 B 页裁剪坐标中的位置
      inTo: { start: 0, end: pxEnd - pxStart },
      mural: { start: pxStart, end: pxEnd, size: pxEnd - pxStart },
    });
  }
  return result;
}
