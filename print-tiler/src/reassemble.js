/**
 * 数字回拼与对位校核。
 *
 * - reassembleFromSource：在源像素空间按物理位置摆回，验证覆盖完整性；
 * - verifyOverlapPairs：真正比较两页「渲染结果」在重叠区的采样，
 *   同一壁画坐标经两条页面映射路径必须得到同一个源像素值；
 * - diffRasters：整图级差异，并可注入物理位移模拟粘贴错位。
 */
import { mmToPx } from './geometry.js';
import { Raster } from './raster.js';

/**
 * 用版面几何在源像素空间回拼（不需要先渲染页面，直接从源图取样）。
 * @returns {{raster:Raster, uncoveredPixels:number}}
 */
export function reassembleFromSource(layout, source) {
  const out = new Raster(source.width, source.height, '#ffffff');
  const placed = new Uint8Array(source.width * source.height);

  for (const page of layout.pages) {
    const { crop } = page;
    for (let py = 0; py < crop.y.size; py += 1) {
      const sy = crop.y.start + py;
      for (let px = 0; px < crop.x.size; px += 1) {
        const sx = crop.x.start + px;
        const idx = sy * source.width + sx;
        if (placed[idx]) continue;
        placed[idx] = 1;
        const si = idx * 4;
        out.data[si] = source.data[si];
        out.data[si + 1] = source.data[si + 1];
        out.data[si + 2] = source.data[si + 2];
        out.data[si + 3] = source.data[si + 3];
      }
    }
  }

  let uncovered = 0;
  for (let i = 0; i < placed.length; i += 1) if (!placed[i]) uncovered += 1;
  return { raster: out, uncoveredPixels: uncovered };
}

/**
 * 校核相邻页重叠区：逐重叠像素比较两页已渲染缓冲中的实际颜色。
 * 这是对「取整误差不累积、重叠区能配对」的直接检验。
 *
 * @param {object} layout computeLayout 的结果
 * @param {Array<Raster>} pageRasters 与 layout.pages 同序的无标记页面栅格
 */
export function verifyOverlapPairs(layout, pageRasters) {
  const seams = [];
  let mismatchPixels = 0;
  let maxDelta = 0;

  const pageAt = (col, row) => pageRasters[row * layout.gridX.count + col];

  for (const rec of layout.overlapX) {
    // 找包含该接缝的页对（任意一行即可，逐行都查一遍更严格）。
    let pairMismatch = 0;
    let pairMax = 0;
    for (let row = 0; row < layout.gridY.count; row += 1) {
      const a = pageAt(rec.from, row);
      const b = pageAt(rec.to, row);
      const pageA = layout.pages[row * layout.gridX.count + rec.from];
      const pageB = layout.pages[row * layout.gridX.count + rec.to];
      const overlapW = rec.mural.size;
      const overlapH = pageA.crop.y.size;
      for (let yy = 0; yy < overlapH; yy += 1) {
        for (let xx = 0; xx < overlapW; xx += 1) {
          // A 页中重叠区起点、B 页中重叠区起点（B 的重叠从它的左边缘开始）。
          const ia = (yy * a.width + rec.inFrom.start + xx) * 4;
          const ib = (yy * b.width + rec.inTo.start + xx) * 4;
          for (let c = 0; c < 3; c += 1) {
            const d = Math.abs(a.data[ia + c] - b.data[ib + c]);
            if (d > 0) pairMismatch += 1;
            if (d > pairMax) pairMax = d;
          }
        }
      }
      void pageB;
    }
    mismatchPixels += pairMismatch;
    maxDelta = Math.max(maxDelta, pairMax);
    seams.push({
      axis: 'x', from: rec.from, to: rec.to,
      overlapPx: rec.mural.size, mismatchPixels: pairMismatch, maxDelta: pairMax,
    });
  }

  for (const rec of layout.overlapY) {
    let pairMismatch = 0;
    let pairMax = 0;
    for (let col = 0; col < layout.gridX.count; col += 1) {
      const a = pageAt(col, rec.from);
      const b = pageAt(col, rec.to);
      const overlapH = rec.mural.size;
      const overlapW = layout.pages[rec.from * layout.gridX.count + col].crop.x.size;
      for (let yy = 0; yy < overlapH; yy += 1) {
        for (let xx = 0; xx < overlapW; xx += 1) {
          const ia = ( (rec.inFrom.start + yy) * a.width + xx) * 4;
          const ib = ( (rec.inTo.start + yy) * b.width + xx) * 4;
          for (let c = 0; c < 3; c += 1) {
            const d = Math.abs(a.data[ia + c] - b.data[ib + c]);
            if (d > 0) pairMismatch += 1;
            if (d > pairMax) pairMax = d;
          }
        }
      }
    }
    mismatchPixels += pairMismatch;
    maxDelta = Math.max(maxDelta, pairMax);
    seams.push({
      axis: 'y', from: rec.from, to: rec.to,
      overlapPx: rec.mural.size, mismatchPixels: pairMismatch, maxDelta: pairMax,
    });
  }

  return {
    seams,
    mismatchPixels,
    maxDelta,
    pass: mismatchPixels === 0,
  };
}

/**
 * 把已渲染的无标记页面按页摆放到一张大画布（源像素坐标 1:1，
 * 重叠区取先放置的页），验证渲染管线的回拼结果。
 */
export function reassemblePlainPages(layout, pageRasters) {
  const out = new Raster(layout.image.width, layout.image.height, '#ffffff');
  const placed = new Uint8Array(layout.image.width * layout.image.height);
  for (let p = 0; p < layout.pages.length; p += 1) {
    const page = layout.pages[p];
    const tile = pageRasters[p];
    for (let py = 0; py < page.crop.y.size; py += 1) {
      for (let px = 0; px < page.crop.x.size; px += 1) {
        const dx = page.crop.x.start + px;
        const dy = page.crop.y.start + py;
        const idx = dy * layout.image.width + dx;
        if (placed[idx]) continue;
        placed[idx] = 1;
        const si = (py * tile.width + px) * 4;
        const di = idx * 4;
        out.data[di] = tile.data[si];
        out.data[di + 1] = tile.data[si + 1];
        out.data[di + 2] = tile.data[si + 2];
        out.data[di + 3] = tile.data[si + 3];
      }
    }
  }
  let uncovered = 0;
  for (let i = 0; i < placed.length; i += 1) if (!placed[i]) uncovered += 1;
  return { raster: out, uncoveredPixels: uncovered };
}

/**
 * 逐像素比较两张同尺寸栅格，返回差异统计与差异可视化栅格
 * （白底，差异处红色加深，可直接输出成预检图）。
 * @param {{shiftX?:number, shiftY?:number}} [shift] 让 B 相对 A 位移后再比
 */
export function diffRasters(a, b, shift = {}) {
  if (a.width !== b.width || a.height !== b.height) {
    throw new RangeError('差异比较要求两张栅格尺寸相同');
  }
  const sx = shift.shiftX ?? 0;
  const sy = shift.shiftY ?? 0;
  const diff = new Raster(a.width, a.height, '#ffffff');
  let mismatchPixels = 0;
  let maxDelta = 0;
  let sumDelta = 0;
  for (let y = 0; y < a.height; y += 1) {
    for (let x = 0; x < a.width; x += 1) {
      const bx = x - sx;
      const by = y - sy;
      let d = 255;
      if (bx >= 0 && by >= 0 && bx < a.width && by < a.height) {
        const ia = (y * a.width + x) * 4;
        const ib = (by * b.width + bx) * 4;
        d = Math.max(
          Math.abs(a.data[ia] - b.data[ib]),
          Math.abs(a.data[ia + 1] - b.data[ib + 1]),
          Math.abs(a.data[ia + 2] - b.data[ib + 2]),
        );
      }
      if (d > 0) {
        mismatchPixels += 1;
        sumDelta += d;
        if (d > maxDelta) maxDelta = d;
        const intensity = Math.min(255, d * 3);
        const di = (y * a.width + x) * 4;
        diff.data[di] = 255;
        diff.data[di + 1] = 255 - intensity;
        diff.data[di + 2] = 255 - intensity;
        diff.data[di + 3] = 255;
      }
    }
  }
  return {
    raster: diff,
    mismatchPixels,
    maxDelta,
    meanDelta: mismatchPixels ? sumDelta / mismatchPixels : 0,
    shift: { x: sx, y: sy },
  };
}

/** 把物理位移（mm）换算成源像素位移，用于模拟「粘歪了」的对位差异演示。 */
export function physicalShiftToPx(layout, shiftMmX, shiftMmY) {
  return {
    shiftX: mmToPx(shiftMmX, layout.scalePxPerMm),
    shiftY: mmToPx(shiftMmY, layout.scalePxPerMm),
  };
}
