// 合成与露空分析：浏览器预览、路径检测、Node CLI 导出全部调用这里。
//
// 输出三套同尺寸缓冲（均为取景框像素 W×H）：
// - composite：所有可见图层按从远到近 source-over 合成到不透明 backdrop 上；
// - diagnostic：在 composite 上把露空像素按分类着色，并叠加各层有效画布框；
// - 分析数据：coverage / gap / gapClass 掩码与分类计数、露空包围盒。
//
// 露空分类（gapClass）：
//   1 = outside-bottom：该框像素映射回最底层（layers[0]）有效画布后，
//       落在底层 canvas 矩形之外（挪出了底层画布/留边）；
//   2 = bottom-empty：映射在底层 canvas 内，但底层 PNG 该像素 alpha 不足
//       （底层图自身的透明空像素）。
// 前景透明孔下方只要任一层有有效像素，coverage=1，不算露空。

import {
  layerFrameRect,
  framePixelToSource,
  clampView,
} from './geometry.js';
import { createRgba, cloneRgba, fillRect, strokeRect, drawLine } from './raster.js';

export const GAP_NONE = 0;
export const GAP_OUTSIDE_BOTTOM = 1;
export const GAP_BOTTOM_EMPTY = 2;

export const GAP_COLORS = {
  [GAP_OUTSIDE_BOTTOM]: [255, 59, 48, 255],   // 红：出了底层画布
  [GAP_BOTTOM_EMPTY]: [255, 149, 0, 255],      // 橙：底层自身空像素
};

// imageMap: Map<layerId, { width, height, data: Uint8Array|Uint8ClampedArray }>
export function analyzeCoverage(project, imageMap, rawView) {
  const view = clampView(project, rawView);
  const { frame, layers, coverageAlpha } = project;
  const W = frame.width;
  const H = frame.height;
  const pixelCount = W * H;

  const coverage = new Uint8Array(pixelCount);
  const layerRects = [];

  for (const layer of layers) {
    const rect = layerFrameRect(layer, frame, view);
    layerRects.push({ id: layer.id, name: layer.name, color: layer.guideColor, ...rect });
    if (!layer.visible) continue;
    const image = imageMap.get(layer.id);
    if (!image) continue;
    const canvas = layer.canvas;
    const imgData = image.data;
    const imgW = image.width;

    // 与框求交的整数像素范围（连续判定 + 源索引二次校验）。
    const pxStart = Math.max(0, Math.ceil(rect.x));
    const pxEnd = Math.min(W, Math.ceil(rect.x + rect.width));
    const pyStart = Math.max(0, Math.ceil(rect.y));
    const pyEnd = Math.min(H, Math.ceil(rect.y + rect.height));

    for (let py = pyStart; py < pyEnd; py += 1) {
      const srcYFloat = canvas.y + (py - rect.y);
      const sy = Math.floor(srcYFloat);
      if (sy < canvas.y || sy >= canvas.y + canvas.height) continue;
      const rowOffset = sy * imgW * 4;
      for (let px = pxStart; px < pxEnd; px += 1) {
        const srcXFloat = canvas.x + (px - rect.x);
        const sx = Math.floor(srcXFloat);
        if (sx < canvas.x || sx >= canvas.x + canvas.width) continue;
        const alpha = imgData[rowOffset + sx * 4 + 3];
        if (alpha >= coverageAlpha) coverage[py * W + px] = 1;
      }
    }
  }

  const gap = new Uint8Array(pixelCount);
  const gapClass = new Uint8Array(pixelCount);
  let outsideCount = 0;
  let bottomEmptyCount = 0;
  let gapCount = 0;
  let minX = W; let minY = H; let maxX = -1; let maxY = -1;

  const bottom = layers[0];
  const bottomImage = imageMap.get(bottom.id);
  const bottomRect = layerFrameRect(bottom, frame, view);
  const bottomCanvas = bottom.canvas;

  for (let py = 0; py < H; py += 1) {
    for (let px = 0; px < W; px += 1) {
      const idx = py * W + px;
      if (coverage[idx]) continue;
      gap[idx] = 1;
      gapCount += 1;
      if (px < minX) minX = px;
      if (px > maxX) maxX = px;
      if (py < minY) minY = py;
      if (py > maxY) maxY = py;

      let cls = GAP_OUTSIDE_BOTTOM;
      if (bottomImage && bottomCanvas) {
        const { sx, sy } = framePixelToSource(bottom, frame, view, px, py);
        const six = Math.floor(sx);
        const siy = Math.floor(sy);
        const insideCanvas = six >= bottomCanvas.x && six < bottomCanvas.x + bottomCanvas.width &&
          siy >= bottomCanvas.y && siy < bottomCanvas.y + bottomCanvas.height;
        if (!insideCanvas) {
          cls = GAP_OUTSIDE_BOTTOM;
          outsideCount += 1;
        } else {
          const alpha = bottomImage.data[(siy * bottomImage.width + six) * 4 + 3];
          cls = alpha >= coverageAlpha ? GAP_NONE : GAP_BOTTOM_EMPTY;
          if (cls === GAP_BOTTOM_EMPTY) bottomEmptyCount += 1;
          // 理论上 coverage 已含底层；若阈值/映射不一致导致底层有覆盖，
          // 该像素不应算露空，回滚计数。
          if (cls === GAP_NONE) {
            gap[idx] = 0;
            gapCount -= 1;
            // 包围盒稍后重算代价高；直接标记并在末尾重算。
          }
        }
      } else {
        outsideCount += 1;
      }
      gapClass[idx] = cls;
    }
  }

  let gapBounds = null;
  if (gapCount > 0) {
    // 分类回滚过的情况下重算包围盒。
    if (bottomEmptyCount + outsideCount !== gapCount) {
      minX = W; minY = H; maxX = -1; maxY = -1;
      for (let py = 0; py < H; py += 1) {
        for (let px = 0; px < W; px += 1) {
          if (gap[py * W + px]) {
            if (px < minX) minX = px;
            if (px > maxX) maxX = px;
            if (py < minY) minY = py;
            if (py > maxY) maxY = py;
          }
        }
      }
    }
    gapBounds = { minX, minY, maxX, maxY, width: maxX - minX + 1, height: maxY - minY + 1 };
  }

  return {
    view,
    width: W,
    height: H,
    coverage,
    gap,
    gapClass,
    gapCount,
    outsideCount,
    bottomEmptyCount,
    gapBounds,
    layerRects,
    bottom: { id: bottom.id, rect: bottomRect, canvas: bottomCanvas },
  };
}

// 完整渲染：合成缓冲 + 诊断缓冲 + 分析结果。
export function renderFrame(project, imageMap, rawView, options = {}) {
  const analysis = analyzeCoverage(project, imageMap, rawView);
  const { width: W, height: H } = analysis;
  const view = analysis.view;
  const [br, bg, bb] = project.backdropRgb;

  const composite = createRgba(W, H, [br, bg, bb, 255]);
  const cdata = composite.data;

  // 从远到近逐层 source-over（backdrop 不透明，结果 alpha 恒为 255）。
  for (const layer of project.layers) {
    if (!layer.visible) continue;
    const image = imageMap.get(layer.id);
    if (!image) continue;
    const rect = layerFrameRect(layer, project.frame, view);
    const canvas = layer.canvas;
    const imgData = image.data;
    const imgW = image.width;

    const pxStart = Math.max(0, Math.ceil(rect.x));
    const pxEnd = Math.min(W, Math.ceil(rect.x + rect.width));
    const pyStart = Math.max(0, Math.ceil(rect.y));
    const pyEnd = Math.min(H, Math.ceil(rect.y + rect.height));

    for (let py = pyStart; py < pyEnd; py += 1) {
      const sy = Math.floor(canvas.y + (py - rect.y));
      if (sy < canvas.y || sy >= canvas.y + canvas.height) continue;
      const srcRow = sy * imgW * 4;
      const dstRow = py * W * 4;
      for (let px = pxStart; px < pxEnd; px += 1) {
        const sx = Math.floor(canvas.x + (px - rect.x));
        if (sx < canvas.x || sx >= canvas.x + canvas.width) continue;
        const so = srcRow + sx * 4;
        const a = imgData[so + 3];
        if (a === 0) continue;
        const d = dstRow + px * 4;
        if (a === 255) {
          cdata[d] = imgData[so];
          cdata[d + 1] = imgData[so + 1];
          cdata[d + 2] = imgData[so + 2];
          // alpha 已是 255
          continue;
        }
        const af = a / 255;
        const inv = 1 - af;
        cdata[d] = Math.round(imgData[so] * af + cdata[d] * inv);
        cdata[d + 1] = Math.round(imgData[so + 1] * af + cdata[d + 1] * inv);
        cdata[d + 2] = Math.round(imgData[so + 2] * af + cdata[d + 2] * inv);
      }
    }
  }

  const diagnostic = buildDiagnostic(composite, analysis, project, options);

  return { ...analysis, composite, diagnostic };
}

// 诊断图：合成底图 + 露空分类色 + 取景框/图层画布框/露空包围盒。
export function buildDiagnostic(composite, analysis, project, options = {}) {
  const diag = cloneRgba(composite);
  const { width: W, height: H, gap, gapClass } = analysis;

  // 绘制顺序：框线在下、露空着色在上——贴边的 1px 露空不能被取景框描边吞掉。
  // 各层有效画布映射框（细 1px，用图层标识色）。
  for (const rect of analysis.layerRects) {
    strokeRect(diag, rect.x, rect.y, rect.width, rect.height, hexToRgba(rect.color, 230));
  }

  // 取景框边界（青色）；属于露空的边框像素稍后会被分类色覆盖。
  strokeRect(diag, 0, 0, W, H, [56, 225, 255, 255]);

  // 露空像素覆盖分类色（直接着色，保证 1px 露空也可见）。
  for (let i = 0; i < gap.length; i += 1) {
    if (!gap[i]) continue;
    const color = GAP_COLORS[gapClass[i]] ?? GAP_COLORS[GAP_OUTSIDE_BOTTOM];
    const o = i * 4;
    diag.data[o] = color[0];
    diag.data[o + 1] = color[1];
    diag.data[o + 2] = color[2];
    diag.data[o + 3] = 255;
  }

  // 露空包围盒（白色），并在包围盒左上角画十字标记。
  if (analysis.gapBounds) {
    const b = analysis.gapBounds;
    strokeRect(diag, b.minX - 1, b.minY - 1, b.width + 2, b.height + 2, [255, 255, 255, 255]);
    const cx = Math.max(0, Math.min(W - 1, b.minX));
    const cy = Math.max(0, Math.min(H - 1, b.minY));
    drawLine(diag, cx - 6, cy, cx + 6, cy, [255, 255, 255, 255]);
    drawLine(diag, cx, cy - 6, cx, cy + 6, [255, 255, 255, 255]);
  }

  if (options.extraMarkers) {
    for (const m of options.extraMarkers) {
      if (m.type === 'cross') {
        drawLine(diag, m.x - 8, m.y, m.x + 8, m.y, m.color ?? [255, 255, 255, 255]);
        drawLine(diag, m.x, m.y - 8, m.x, m.y + 8, m.color ?? [255, 255, 255, 255]);
      }
    }
  }
  return diag;
}

function hexToRgba(hex, alpha = 255) {
  const h = hex.replace('#', '');
  const full = h.length === 3 ? h.split('').map((c) => c + c).join('') : h;
  return [
    parseInt(full.slice(0, 2), 16),
    parseInt(full.slice(2, 4), 16),
    parseInt(full.slice(4, 6), 16),
    alpha,
  ];
}

// 只渲染某一个图层到透明的框尺寸缓冲（图层面板的「每层偏移」缩略图用）。
// 映射与 renderFrame 完全一致，直接拷贝最近邻源像素（含 alpha）。
export function renderLayerBuffer(project, imageMap, rawView, layerId) {
  const view = clampView(project, rawView);
  const layer = project.layers.find((item) => item.id === layerId);
  if (!layer) throw new Error(`未知图层 id：${layerId}`);
  const { width: W, height: H } = project.frame;
  const buffer = createRgba(W, H, [0, 0, 0, 0]);
  const image = imageMap.get(layer.id);
  if (!image) return buffer;
  const rect = layerFrameRect(layer, project.frame, view);
  const canvas = layer.canvas;
  const imgData = image.data;
  const imgW = image.width;
  const data = buffer.data;

  const pxStart = Math.max(0, Math.ceil(rect.x));
  const pxEnd = Math.min(W, Math.ceil(rect.x + rect.width));
  const pyStart = Math.max(0, Math.ceil(rect.y));
  const pyEnd = Math.min(H, Math.ceil(rect.y + rect.height));
  for (let py = pyStart; py < pyEnd; py += 1) {
    const sy = Math.floor(canvas.y + (py - rect.y));
    if (sy < canvas.y || sy >= canvas.y + canvas.height) continue;
    const srcRow = sy * imgW * 4;
    const dstRow = py * W * 4;
    for (let px = pxStart; px < pxEnd; px += 1) {
      const sx = Math.floor(canvas.x + (px - rect.x));
      if (sx < canvas.x || sx >= canvas.x + canvas.width) continue;
      const so = srcRow + sx * 4;
      const d = dstRow + px * 4;
      data[d] = imgData[so];
      data[d + 1] = imgData[so + 1];
      data[d + 2] = imgData[so + 2];
      data[d + 3] = imgData[so + 3];
    }
  }
  return buffer;
}

// 单像素检查：返回框坐标、分类、映射回底层的源坐标、各层采样链。
export function inspectPixel(project, imageMap, rawView, px, py) {
  const view = clampView(project, rawView);
  const W = project.frame.width;
  const H = project.frame.height;
  if (!Number.isInteger(px) || !Number.isInteger(py) || px < 0 || py < 0 || px >= W || py >= H) {
    return null;
  }
  const analysis = analyzeCoverage(project, imageMap, view);
  const idx = py * W + px;
  const layerChain = project.layers.map((layer) => {
    const image = imageMap.get(layer.id);
    const { sx, sy, rect } = framePixelToSource(layer, project.frame, view, px, py);
    const six = Math.floor(sx);
    const siy = Math.floor(sy);
    const canvas = layer.canvas;
    const inside = six >= canvas.x && six < canvas.x + canvas.width &&
      siy >= canvas.y && siy < canvas.y + canvas.height;
    let rgba = null;
    if (inside && image) {
      const o = (siy * image.width + six) * 4;
      rgba = [image.data[o], image.data[o + 1], image.data[o + 2], image.data[o + 3]];
    }
    return {
      id: layer.id,
      name: layer.name,
      visible: layer.visible,
      destRect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
      source: { x: six, y: siy },
      insideCanvas: inside,
      rgba,
      covers: Boolean(rgba && rgba[3] >= project.coverageAlpha),
    };
  });

  const bottomInfo = layerChain[0];
  return {
    framePixel: { x: px, y: py },
    designCoord: { x: project.frame.x + px, y: project.frame.y + py },
    view,
    isGap: Boolean(analysis.gap[idx]),
    gapClass: analysis.gapClass[idx] ?? GAP_NONE,
    gapClassName: gapClassName(analysis.gapClass[idx] ?? GAP_NONE),
    bottomSource: bottomInfo ? bottomInfo.source : null,
    bottomInsideCanvas: bottomInfo ? bottomInfo.insideCanvas : false,
    layerChain,
  };
}

export function gapClassName(cls) {
  if (cls === GAP_OUTSIDE_BOTTOM) return 'outside-bottom-canvas（底层画布外）';
  if (cls === GAP_BOTTOM_EMPTY) return 'bottom-transparent（底层自身空像素）';
  return 'covered（有有效覆盖）';
}

// 移动范围二维体检网格（只做覆盖分析，不做颜色合成）。
export function scanViewRange(project, imageMap, options = {}) {
  const range = project.viewRange;
  if (!range) throw new Error('工程未定义 viewRange，无法扫描移动范围');
  const step = options.step ?? 8;
  if (!(step > 0)) throw new Error('扫描步长必须大于 0');
  const [xmin, xmax] = range.x;
  const [ymin, ymax] = range.y;
  const xs = [];
  const ys = [];
  for (let x = xmin; x <= xmax + 1e-9; x += step) xs.push(Number(x.toFixed(4)));
  if (xs[xs.length - 1] < xmax - 1e-6) xs.push(xmax);
  for (let y = ymin; y <= ymax + 1e-9; y += step) ys.push(Number(y.toFixed(4)));
  if (ys[ys.length - 1] < ymax - 1e-6) ys.push(ymax);

  const counts = new Int32Array(xs.length * ys.length);
  const outside = new Int32Array(xs.length * ys.length);
  const empty = new Int32Array(xs.length * ys.length);
  for (let j = 0; j < ys.length; j += 1) {
    for (let i = 0; i < xs.length; i += 1) {
      const r = analyzeCoverage(project, imageMap, { x: xs[i], y: ys[j] });
      const k = j * xs.length + i;
      counts[k] = r.gapCount;
      outside[k] = r.outsideCount;
      empty[k] = r.bottomEmptyCount;
    }
  }
  return { xs, ys, counts, outside, empty, step };
}

// 把 RGBA 缓冲画到 canvas 2d 上下文（putImageData 保持像素 1:1）。
export function putBufferToCanvas(canvas, buffer) {
  if (canvas.width !== buffer.width) canvas.width = buffer.width;
  if (canvas.height !== buffer.height) canvas.height = buffer.height;
  const ctx = canvas.getContext('2d');
  const imageData = ctx.createImageData(buffer.width, buffer.height);
  imageData.data.set(buffer.data);
  ctx.putImageData(imageData, 0, 0);
  return ctx;
}

export { fillRect };
