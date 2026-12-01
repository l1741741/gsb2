/**
 * 合成测试壁画：确定性（无随机数）、带物理刻度、尺寸故意不整除。
 *
 * 设计：
 * - 四边毫米刻度（每 10mm 长刻度带数字、5mm 中刻度、1mm 短刻度），
 *   接缝两侧的刻度在打印件上必须连续，错位立刻可见；
 * - 整幅浅网格 + 每个 100mm 格的坐标标签；
 * - 对角色带与边框，回拼后边缘缺失/拉伸一眼可辨；
 * - 输出 1153×721 这类非整除数，配合 800×500mm 成品产生短边页。
 */
import { Raster } from './raster.js';
import { drawGlyphs, measureText } from './font.js';

/**
 * @param {object} [opts]
 * @param {number} [opts.width=3151]  约 100DPI @ 800mm，且故意不整除
 * @param {number} [opts.height=1969]
 * @param {number} [opts.muralWidthMm=800]
 * @param {number} [opts.muralHeightMm=500]
 */
export function generateSyntheticMural(opts = {}) {
  const width = opts.width ?? 3151;
  const height = opts.height ?? 1969;
  const muralWidthMm = opts.muralWidthMm ?? 800;
  const muralHeightMm = opts.muralHeightMm ?? 500;
  const raster = new Raster(width, height, '#f7f4ec');
  const sx = width / muralWidthMm;
  const sy = height / muralHeightMm;

  // 对角色带：三条淡色斜带，用确定性的取模图案保留可辨识结构。
  const bands = [
    [0xd9, 0xe8, 0xf5],
    [0xe8, 0xf0, 0xd9],
    [0xf5, 0xe6, 0xd9],
  ];
  const cellW = width / 8;
  const cellH = height / 5;
  for (let y = 0; y < height; y += 1) {
    const rowBand = Math.floor(y / cellH);
    for (let x = 0; x < width; x += 1) {
      const t = (x / width + y / height) / 2;
      const band = Math.floor(t * 3) % 3;
      if ((Math.floor(x / cellW) + rowBand) % 3 === band) {
        const fill = bands[band];
        const i = (y * width + x) * 4;
        raster.data[i] = Math.round(raster.data[i] * 0.82 + fill[0] * 0.18);
        raster.data[i + 1] = Math.round(raster.data[i + 1] * 0.82 + fill[1] * 0.18);
        raster.data[i + 2] = Math.round(raster.data[i + 2] * 0.82 + fill[2] * 0.18);
      }
    }
  }

  const ink = '#1b3a4b';
  const grid = '#9db4c0';

  // 100mm 主网格 + 50mm 次网格。
  for (let mm = 0; mm <= muralWidthMm; mm += 50) {
    const x = Math.round(mm * sx);
    raster.line(x, 0, x, height, mm % 100 === 0 ? ink : grid, mm % 100 === 0 ? 2 : 1);
  }
  for (let mm = 0; mm <= muralHeightMm; mm += 50) {
    const y = Math.round(mm * sy);
    raster.line(0, y, width, y, mm % 100 === 0 ? ink : grid, mm % 100 === 0 ? 2 : 1);
  }

  // 格点坐标标签（每 100mm）。
  const labelScale = Math.max(1, Math.round(Math.min(sx, sy) * 8));
  for (let mx = 100; mx < muralWidthMm; mx += 100) {
    for (let my = 100; my < muralHeightMm; my += 100) {
      const label = `${mx},${my}`;
      raster.text(label, Math.round(mx * sx) + 4, Math.round(my * sy) + 4, '#365466', labelScale);
    }
  }

  // 四边毫米刻度。
  drawRuler(raster, true, muralWidthMm, sx, sy, ink, labelScale);
  drawRuler(raster, false, muralHeightMm, sx, sy, ink, labelScale);

  // 外框与四角标记。
  raster.strokeRect(1, 1, width - 2, height - 2, ink, 3);
  const corner = Math.round(12 * Math.min(sx, sy));
  for (const [cx, cy] of [[0, 0], [width - 1, 0], [0, height - 1], [width - 1, height - 1]]) {
    raster.registrationMark(cx, cy, Math.max(8, corner), 2, '#c8102e');
  }

  // 标题块。
  raster.text('SYNTHETIC TEST MURAL 800MM X 500MM', 12, 12, ink, labelScale);

  return {
    raster,
    meta: {
      width, height, muralWidthMm, muralHeightMm,
      scalePxPerMmX: sx, scalePxPerMmY: sy,
      note: '尺寸故意不整除，用于验证短边页、重叠配对与数字回拼',
    },
  };
}

function drawRuler(raster, horizontal, totalMm, sx, sy, ink, labelScale) {
  const rulerWidth = Math.round(18 * (horizontal ? sy : sx));
  for (let mm = 0; mm <= totalMm; mm += 1) {
    let len;
    if (mm % 10 === 0) len = rulerWidth;
    else if (mm % 5 === 0) len = rulerWidth * 0.66;
    else len = rulerWidth * 0.33;
    const widthPx = Math.max(1, Math.round(0.6 * (horizontal ? sx : sy)));
    if (horizontal) {
      const x = Math.round(mm * sx);
      raster.line(x, 0, x, Math.round(len), ink, widthPx);
      raster.line(x, raster.height - 1, x, raster.height - 1 - Math.round(len), ink, widthPx);
      if (mm % 10 === 0 && mm > 0 && mm < totalMm) {
        const label = String(mm);
        const tw = measureText(label, labelScale);
        raster.text(label, x - tw / 2, Math.round(len) + 3, ink, labelScale);
      }
    } else {
      const y = Math.round(mm * sy);
      raster.line(0, y, Math.round(len), y, ink, widthPx);
      raster.line(raster.width - 1, y, raster.width - 1 - Math.round(len), y, ink, widthPx);
      if (mm % 10 === 0 && mm > 0 && mm < totalMm) {
        const label = String(mm);
        raster.text(label, Math.round(len) + 3, y - 3, ink, labelScale);
      }
    }
  }
}

/** 浏览器端也可直接调用的字体绘制（供 web 应用复用）。 */
export { drawGlyphs };
