/**
 * 页面渲染：把版面描述中的某一页画成 RGBA 栅格。
 *
 * 两种输出共享同一套「输出像素 → 壁画物理坐标 → 源像素」映射：
 * - renderPlainPage：只有图像内容，用于数字回拼，重叠区可字节配对；
 * - renderMarkedPage：内容框外另加修剪线、对位标记、页号，不碰内容框一个像素。
 */
import { Raster } from './raster.js';
import { GLYPH_HEIGHT as GLYPH_ROWS } from './font.js';

function sampleSourceIndex(outPixel, outOrigin, outSpan, srcOrigin, srcSpan) {
  // 输出像素中心反查到源像素；native 模式 outSpan===srcSpan 时严格 1:1。
  const ratio = srcSpan / outSpan;
  const rel = (outPixel - outOrigin + 0.5) * ratio - 0.5;
  let idx = srcOrigin + Math.floor(rel + 1e-9);
  if (idx < srcOrigin) idx = srcOrigin;
  if (idx > srcOrigin + srcSpan - 1) idx = srcOrigin + srcSpan - 1;
  return idx;
}

/**
 * 无标记页面（源分辨率，输出尺寸 == 裁剪尺寸）。
 * 每个输出像素由壁画绝对坐标反查源像素，相邻页重叠位置取到的源像素完全相同。
 */
export function renderPlainPage(layout, pageIndex, source) {
  const page = layout.pages[pageIndex];
  const w = page.crop.x.size;
  const h = page.crop.y.size;
  const raster = new Raster(w, h, '#ffffff');
  const src = source.data;
  for (let py = 0; py < h; py += 1) {
    const sy = sampleSourceIndex(py, 0, h, page.crop.y.start, page.crop.y.size);
    for (let px = 0; px < w; px += 1) {
      const sx = sampleSourceIndex(px, 0, w, page.crop.x.start, page.crop.x.size);
      const si = (sy * source.width + sx) * 4;
      const di = (py * w + px) * 4;
      raster.data[di] = src[si];
      raster.data[di + 1] = src[si + 1];
      raster.data[di + 2] = src[si + 2];
      raster.data[di + 3] = src[si + 3];
    }
  }
  return raster;
}

/**
 * 带标记页面（按打印 DPI 渲染整页纸张）。
 * 标记 DPI 默认 300；内容框用同一映射反查源像素。
 */
export function renderMarkedPage(layout, pageIndex, source, options = {}) {
  const markDpi = options.markDpi ?? 300;
  const ink = options.ink ?? '#c8102e';
  const page = layout.pages[pageIndex];
  const pxPerMm = markDpi / 25.4;
  const pageW = Math.round(layout.paper.width * pxPerMm);
  const pageH = Math.round(layout.paper.height * pxPerMm);
  const raster = new Raster(pageW, pageH, '#ffffff');

  // 内容框像素矩形（位于纸张坐标系）。
  const box = {
    x: Math.round(page.contentBox.x * pxPerMm),
    y: Math.round(page.contentBox.y * pxPerMm),
    w: Math.round(page.contentBox.width * pxPerMm),
    h: Math.round(page.contentBox.height * pxPerMm),
  };

  // 可打印区像素边界（纸张坐标系）：所有标记必须落在其中，
  // 否则会进入打印机无法着色的硬边距。
  const printable = {
    x0: Math.round(layout.printableOffset.x * pxPerMm),
    y0: Math.round(layout.printableOffset.y * pxPerMm),
    x1: Math.round((layout.printableOffset.x + layout.printable.width) * pxPerMm),
    y1: Math.round((layout.printableOffset.y + layout.printable.height) * pxPerMm),
  };

  // ---- 图像内容：输出像素 → 壁画坐标 → 源像素 ----
  for (let py = 0; py < box.h; py += 1) {
    const sy = sampleSourceIndex(py, box.y, box.h, page.crop.y.start, page.crop.y.size);
    for (let px = 0; px < box.w; px += 1) {
      const sx = sampleSourceIndex(px, box.x, box.w, page.crop.x.start, page.crop.x.size);
      const si = (sy * source.width + sx) * 4;
      const di = ((box.y + py) * pageW + box.x + px) * 4;
      raster.data[di] = source.data[si];
      raster.data[di + 1] = source.data[si + 1];
      raster.data[di + 2] = source.data[si + 2];
      raster.data[di + 3] = source.data[si + 3];
    }
  }

  drawPageMarks(raster, layout, page, box, pxPerMm, ink, printable);
  return raster;
}

/**
 * 校核带标记页面的内容框：框内每个像素必须等于按相同映射从源图取到的值，
 * 即标记墨迹一个像素都不能进入保留内容。返回越界墨迹像素数（0 为通过）。
 */
export function countInkInsideContentBox(layout, pageIndex, source, marked, markDpi) {
  const page = layout.pages[pageIndex];
  const pxPerMm = markDpi / 25.4;
  const box = {
    x: Math.round(page.contentBox.x * pxPerMm),
    y: Math.round(page.contentBox.y * pxPerMm),
    w: Math.round(page.contentBox.width * pxPerMm),
    h: Math.round(page.contentBox.height * pxPerMm),
  };
  let dirty = 0;
  for (let py = 0; py < box.h; py += 1) {
    const sy = sampleSourceIndex(py, box.y, box.h, page.crop.y.start, page.crop.y.size);
    for (let px = 0; px < box.w; px += 1) {
      const sx = sampleSourceIndex(px, box.x, box.w, page.crop.x.start, page.crop.x.size);
      const si = (sy * source.width + sx) * 4;
      const di = ((box.y + py) * marked.width + box.x + px) * 4;
      for (let c = 0; c < 4; c += 1) {
        if (marked.data[di + c] !== source.data[si + c]) {
          dirty += 1;
          break;
        }
      }
    }
  }
  return dirty;
}

/**
 * 校核带标记页面的打印机硬边距：可打印区之外必须全白，
 * 否则标记会落在打印机无法着色的区域而被裁掉。返回越界非白像素数（0 为通过）。
 */
export function countInkOutsidePrintable(layout, marked, markDpi) {
  const pxPerMm = markDpi / 25.4;
  const x0 = Math.round(layout.printableOffset.x * pxPerMm);
  const y0 = Math.round(layout.printableOffset.y * pxPerMm);
  const x1 = Math.round((layout.printableOffset.x + layout.printable.width) * pxPerMm);
  const y1 = Math.round((layout.printableOffset.y + layout.printable.height) * pxPerMm);
  let dirty = 0;
  const isOutside = (x, y) => x < x0 || x >= x1 || y < y0 || y >= y1;
  for (let y = 0; y < marked.height; y += 1) {
    for (let x = 0; x < marked.width; x += 1) {
      if (!isOutside(x, y)) continue;
      const i = (y * marked.width + x) * 4;
      if (marked.data[i] !== 255 || marked.data[i + 1] !== 255 || marked.data[i + 2] !== 255) {
        dirty += 1;
      }
    }
  }
  return dirty;
}

/**
 * 所有标记只画在「可打印区内、内容框外」的安全环带中。
 * 校核测试会扫描内容框内非白像素为 0；可打印区之外的硬边距内也不得有墨。
 */
function drawPageMarks(raster, layout, page, box, pxPerMm, ink, printable) {
  const { x, y, w, h } = box;
  const gap = 2;
  // 内容框外边界（墨不得越过此线进入内容）。
  const boxL = x - gap;
  const boxR = x + w - 1 + gap;
  const boxT = y - gap;
  const boxB = y + h - 1 + gap;
  // 可打印区内边界（墨不得越过此线进入打印机硬边距），再内缩 1px 保险。
  const safeL = printable.x0 + 1;
  const safeR = printable.x1 - 1;
  const safeT = printable.y0 + 1;
  const safeB = printable.y1 - 1;

  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
  // 标记带四个方向的可用厚度（像素）。
  const bandTop = boxT - safeT;
  const bandBottom = safeB - boxB;
  const bandLeft = boxL - safeL;
  const bandRight = safeR - boxR;

  // 1) 四角修剪线：L 形角线，长度钳制到安全环带内，且只用靠外的一半厚度，
  //    把环带靠内容框的一侧留给页号/接缝文字，避免相交。
  const tick = Math.max(3, Math.round(5 * pxPerMm));
  const cornerDefs = [
    [boxL, boxT, -1, -1, bandLeft, bandTop],
    [boxR, boxT, 1, -1, bandRight, bandTop],
    [boxL, boxB, -1, 1, bandLeft, bandBottom],
    [boxR, boxB, 1, 1, bandRight, bandBottom],
  ];
  for (const [cx, cy, dx, dy, roomX, roomY] of cornerDefs) {
    const lenX = Math.min(tick, Math.max(2, Math.floor(roomX * 0.6)));
    const lenY = Math.min(tick, Math.max(2, Math.floor(roomY * 0.6)));
    raster.line(cx, cy, cx + dx * lenX, cy, ink, 1);
    raster.line(cx, cy, cx, cy + dy * lenY, ink, 1);
  }

  // 2) 内容框细轮廓：画在框外 1px 环带上，不占用内容框像素。
  raster.strokeRect(x - 1, y - 1, w + 2, h + 2, ink, 1);

  // 3) 接缝对位标记：在每条有接缝的边、安全环带内画十字 + 接缝编号。
  const labelScale = Math.max(1, Math.min(
    Math.round(pxPerMm / 6),
    Math.floor((Math.min(bandTop, bandBottom, bandLeft, bandRight) - 2) / GLYPH_ROWS),
  ));
  const labelH = GLYPH_ROWS * labelScale;
  // 十字臂长不得超过对应方向标记带厚度的三分之一，给文字留位。
  const arm = clamp(Math.round(3 * pxPerMm), 4,
    Math.max(4, Math.min(bandTop, bandBottom, bandLeft, bandRight) / 3));

  const seamPositions = [
    { name: page.seams.left, cx: x, cy: y + h / 2, dx: -1, dy: 0 },
    { name: page.seams.right, cx: x + w - 1, cy: y + h / 2, dx: 1, dy: 0 },
    { name: page.seams.top, cx: x + w / 2, cy: y, dx: 0, dy: -1 },
    { name: page.seams.bottom, cx: x + w / 2, cy: y + h - 1, dx: 0, dy: 1 },
  ];
  for (const seam of seamPositions) {
    if (!seam.name) continue;
    let mx = seam.cx + seam.dx * (arm + 3);
    let my = seam.cy + seam.dy * (arm + 3);
    // 十字中心钳制在安全环带内。
    mx = clamp(mx, safeL + arm, safeR - arm);
    my = clamp(my, safeT + arm, safeB - arm);
    raster.registrationMark(Math.round(mx), Math.round(my), arm, 3, ink);
    const label = seam.name;
    const tw = raster.textWidth(label, labelScale);
    let tx;
    let ty;
    if (seam.dx !== 0) {
      tx = clamp(mx + seam.dx * (arm + 3) - (seam.dx < 0 ? tw : 0), safeL, safeR - tw);
      ty = clamp(my - labelH / 2, safeT, safeB - labelH);
    } else {
      tx = clamp(mx - tw / 2, safeL, safeR - tw);
      ty = clamp(my + seam.dy * (arm + 3) - (seam.dy < 0 ? labelH : 0), safeT, safeB - labelH);
    }
    raster.text(label, tx, ty, ink, labelScale);
  }

  // 4) 页号（顶部安全环带，左对齐内容框并内移避开左上角线；纵向取环带居中）。
  const info = `${page.id} OF P${layout.gridX.count}-${layout.gridY.count}`;
  const infoY = clamp(safeT + Math.max(1, Math.floor((bandTop - labelH) / 2)),
    safeT, boxT - labelH);
  raster.text(info, clamp(x + Math.round(4 * pxPerMm), safeL, safeR), infoY, ink, labelScale);

  // 5) 短边页警示。
  const notes = [];
  if (page.shortX) notes.push('SHORT X');
  if (page.shortY) notes.push('SHORT Y');
  if (notes.length) {
    const note = notes.join(' ');
    const tw = raster.textWidth(note, labelScale);
    raster.text(note, clamp(x + w - tw - Math.round(4 * pxPerMm), safeL, safeR - tw), infoY, ink, labelScale);
  }

  // 6) 比例尺（底部安全环带）：30mm 刻度，长度与位置都钳制在可打印区内。
  const scaleMm = 30;
  const maxScaleLen = Math.min(
    Math.round(scaleMm * pxPerMm),
    safeR - safeL,
    bandBottom > labelH + 8 ? safeR - safeL : 0,
  );
  if (maxScaleLen > 20 && bandBottom > labelH + 4) {
    const scaleX = clamp(x, safeL, safeR - maxScaleLen);
    const scaleY = clamp(y + h + Math.round(2 * pxPerMm), boxB + 2, safeB - labelH);
    raster.line(scaleX, scaleY, scaleX + maxScaleLen, scaleY, ink, 1);
    for (let i = 0; i <= 3; i += 1) {
      const tx = scaleX + Math.round((maxScaleLen / 3) * i);
      raster.line(tx, scaleY - 4, tx, scaleY + 4, ink, 1);
    }
    raster.text('30 MM', clamp(scaleX + maxScaleLen + 6, safeL, safeR - raster.textWidth('30 MM', labelScale)),
      clamp(scaleY - 4, safeT, safeB - labelH), ink, labelScale);
  }
}
