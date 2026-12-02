// 对比度统计：从离屏渲染回读的 RGBA 中，按 PATTERN 几何取单元中心补丁均值，
// 计算黑白棋盘 Michelson 对比度、灰阶范围、彩色格亮度/色差。
// 指标为纯函数，Node 测试与浏览器扫描共用同一套定义。

import { PATTERN, MATERIALS, DEVICE_PROFILES, profileBuffer, measureLayout, materialById, shotById, MEASURE_PATCH } from './spec.js';
import { measureCamera, orbitCamera } from './math.js';

export function lumaByte(r, g, b) {
  // sRGB 字节域相对亮度（工具说明中明确：非线性光亮度）
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

export function michelson(a, b) {
  const hi = Math.max(a, b);
  const lo = Math.min(a, b);
  return (hi - lo) / (hi + lo + 1e-9);
}

export function michelsonValues(values) {
  if (!values.length) return 0;
  const hi = Math.max(...values);
  const lo = Math.min(...values);
  return (hi - lo) / (hi + lo + 1e-9);
}

// 从一块矩形回读缓冲（行序：左下原点）中，取图案 UV=(u,v) 周围补丁的平均 RGBA
export function patchMean(buf, rw, rh, u, v, radiusPx) {
  const cx = u * rw;
  const cy = v * rh;
  const pr = Math.max(1, Math.round(radiusPx));
  let r = 0, g = 0, b = 0, n = 0;
  const x0 = Math.max(0, Math.floor(cx - pr));
  const x1 = Math.min(rw - 1, Math.ceil(cx + pr));
  const y0 = Math.max(0, Math.floor(cy - pr));
  const y1 = Math.min(rh - 1, Math.ceil(cy + pr));
  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      const i = (y * rw + x) * 4;
      r += buf[i]; g += buf[i + 1]; b += buf[i + 2];
      n++;
    }
  }
  return { r: r / n, g: g / n, b: b / n, luma: lumaByte(r / n, g / n, b / n) };
}

function chartUV(cxTop, cyTop) {
  return { u: cxTop / PATTERN.width, v: 1 - cyTop / PATTERN.height };
}

// 分析一块「测试板矩形」回读缓冲（rw×rh，对应 measureLayout().rect）
export function analyzeBoardBuffer(buf, rw, rh) {
  const ck = PATTERN.checker;
  const ckCellU = ck.cellW / PATTERN.width;
  const ckCellV = ck.cellH / PATTERN.height;
  const ckPatch = Math.min(ckCellU * rw, ckCellV * rh) * MEASURE_PATCH.checker;

  const checker = [];
  for (let row = 0; row < ck.rows; row++) {
    for (let col = 0; col < ck.cols; col++) {
      const cx = ck.x + (col + 0.5) * ck.cellW;
      const cy = ck.y + (row + 0.5) * ck.cellH;
      const { u, v } = chartUV(cx, cy);
      checker.push({ col, row, ...patchMean(buf, rw, rh, u, v, ckPatch) });
    }
  }
  // 相邻水平黑白对的 Michelson 均值
  const pairContrasts = [];
  for (let row = 0; row < ck.rows; row++) {
    for (let col = 0; col < ck.cols - 1; col++) {
      const a = checker[row * ck.cols + col];
      const b = checker[row * ck.cols + col + 1];
      pairContrasts.push(michelson(a.luma, b.luma));
    }
  }
  const bw = pairContrasts.reduce((s, x) => s + x, 0) / pairContrasts.length;

  // 灰阶 ramp
  const gr = PATTERN.grayRamp;
  const gray = [];
  const grPatch = (gr.w / gr.steps / PATTERN.width * rw) * 0.12;
  for (let i = 0; i < gr.steps; i++) {
    const cx = gr.x + (i + 0.5) * (gr.w / gr.steps);
    const cy = gr.y + gr.h / 2;
    const { u, v } = chartUV(cx, cy);
    gray.push(patchMean(buf, rw, rh, u, v, grPatch).luma);
  }
  const grayRange = michelsonValues(gray);

  // 彩色格
  const cg = PATTERN.colorGrid;
  const cgPatch = Math.min(cg.cellW / PATTERN.width * rw, cg.cellH / PATTERN.height * rh) * 0.1;
  const colorCells = [];
  for (let row = 0; row < cg.rows; row++) {
    for (let col = 0; col < cg.cols; col++) {
      const cx = cg.x + (col + 0.5) * cg.cellW;
      const cy = cg.y + (row + 0.5) * cg.cellH;
      const { u, v } = chartUV(cx, cy);
      colorCells.push({ col, row, ...patchMean(buf, rw, rh, u, v, cgPatch) });
    }
  }
  const colorLumaPairs = [];
  const colorDistPairs = [];
  for (let row = 0; row < cg.rows; row++) {
    for (let col = 0; col < cg.cols - 1; col++) {
      const a = colorCells[row * cg.cols + col];
      const b = colorCells[row * cg.cols + col + 1];
      colorLumaPairs.push(michelson(a.luma, b.luma));
      const dist = Math.hypot(a.r - b.r, a.g - b.g, a.b - b.b) / (Math.sqrt(3) * 255);
      colorDistPairs.push(dist);
    }
  }
  const colorLuma = colorLumaPairs.reduce((s, x) => s + x, 0) / colorLumaPairs.length;
  const colorDist = colorDistPairs.reduce((s, x) => s + x, 0) / colorDistPairs.length;

  // 映射自检：none/清晰时棋盘单元应接近理论黑白
  const checkerExpectedError = checker.reduce((s, c) => {
    const expectWhite = (c.col + c.row) % 2 === 0;
    const target = expectWhite ? 255 : 0;
    return s + Math.abs(c.luma - target);
  }, 0) / checker.length;

  return { bw, grayRange, colorLuma, colorDist, checkerExpectedError, checker };
}

// 全量分辨率 × 材质扫描。返回扁平结果行。
export async function runSweep(pipeline, {
  profiles = DEVICE_PROFILES,
  materials = MATERIALS,
  onProgress = null,
} = {}) {
  const rows = [];
  for (const profile of profiles) {
    const { w, h } = profileBuffer(profile);
    const layout = measureLayout(w, h);
    const camera = measureCamera(w, h, layout);
    const rx = Math.round(layout.rect.x);
    const ry = Math.round(layout.rect.y);
    const rw = Math.round(layout.rect.w);
    const rh = Math.round(layout.rect.h);
    for (const material of materials) {
      pipeline.render({ camera, material, width: w, height: h, output: 'fbo', scale: profile.dpr });
      const buf = pipeline.readRect(rx, ry, rw, rh);
      const m = analyzeBoardBuffer(buf, rw, rh);
      const row = {
        profileId: profile.id,
        profileLabel: profile.label,
        materialId: material.id,
        materialName: material.short,
        width: w, height: h,
        dpr: profile.dpr,
        radiusDevicePx: material.radiusCss * profile.dpr,
        checkerCellPx: (PATTERN.checker.cellW / PATTERN.width) * rw,
        ...m,
      };
      rows.push(row);
      onProgress?.({ profile, material, row, done: rows.length, total: profiles.length * materials.length });
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
  }
  return rows;
}

// 边缘一致性自检：同一镜头下 none 与最重磨砂两帧比较，
// 覆盖掩码之外的像素必须逐像素一致（玻璃不得影响覆盖范围外）。
export async function runEdgeCheck(pipeline, { width = 960, height = 600, shotId = 'edge' } = {}) {
  const shot = shotById(shotId);
  const camera = orbitCamera(shot.orbit, shot.fov, width, height);

  pipeline.render({ camera, material: materialById('frost4'), width, height, output: 'fbo', scale: 1 });
  const frost = pipeline.readComposite();
  const mask = pipeline.readMask();

  pipeline.render({ camera, material: materialById('none'), width, height, output: 'fbo', scale: 1 });
  const none = pipeline.readComposite();

  let outside = 0;
  let inside = 0;
  let leakPixels = 0;
  let changedInside = 0;
  let maxOutsideDiff = 0;
  for (let i = 0; i < mask.length; i += 4) {
    const covered = mask[i] / 255 > 0.5;
    const d = Math.max(
      Math.abs(frost[i] - none[i]),
      Math.abs(frost[i + 1] - none[i + 1]),
      Math.abs(frost[i + 2] - none[i + 2]),
    );
    if (!covered) {
      outside++;
      if (d > maxOutsideDiff) maxOutsideDiff = d;
      if (d > 6) leakPixels++;
    } else {
      inside++;
      if (d > 6) changedInside++;
    }
  }
  return {
    width, height, shotId,
    outsidePixels: outside,
    insidePixels: inside,
    leakPixels,
    changedInside,
    maxOutsideDiff,
    pass: leakPixels === 0 && changedInside > 500,
  };
}
