// 可复现的合成样本生成器（零依赖、确定性随机种子）。
//
// 生成两类验证样本：
//  - board：1400x1000 旧展板扫描场景——不均匀灰底（渐变+暗角+阴影斑）、
//    疏密网格、多组低反差细铅笔线、深色印刷字条、红色图章两枚
//    （其中一枚压在照片上形成重叠）、连续调照片一张，以及 6 处空白采样坐标。
//  - edge：960x720 边缘/重叠专项样本——细网格、跨保护区边界的弱线、
//    照片+图章+淡线区三块重叠/相邻保护，3 处空白采样。
//
// 返回的 config 坐标与绘制元素严格一致，可直接交给 process / 测试使用。

import { createRaster8, mulberry32 } from '../core/raster.js';
import {
  fillRect,
  drawLine,
  drawLineAA,
  drawRectOutline,
  fillCircle,
  drawCircleOutline,
  fillPolygon,
  drawPolygonOutline,
  drawText,
} from '../core/draw.js';

function newImage(width, height, color) {
  const img = createRaster8(width, height, 3);
  if (color) {
    for (let p = 0; p < width * height; p += 1) {
      img.data[p * 3] = color[0];
      img.data[p * 3 + 1] = color[1];
      img.data[p * 3 + 2] = color[2];
    }
  }
  return img;
}

function smoothstep(edge0, edge1, x) {
  const t = Math.max(0, Math.min(1, (x - edge0) / (edge1 - edge0)));
  return t * t * (3 - 2 * t);
}

/** 展板场景的照明因子：渐变 + 暗角 + 一块无采样覆盖的深色阴影斑。 */
function boardIllum(x, y) {
  const cx = 620;
  const cy = 420;
  const d = Math.hypot((x - cx) / 1050, (y - cy) / 780);
  const vignette = 1 - 0.26 * smoothstep(0.25, 1.2, d);
  const tilt = 0.06 * (x / 1400 - 0.5) + 0.04 * (y / 1000 - 0.5);
  const q = ((x - 700) / 250) ** 2 + ((y - 810) / 165) ** 2;
  const shadow = -0.4 * Math.exp(-q * 1.15);
  return Math.max(0.45, Math.min(1.12, vignette + tilt + shadow));
}

function paintPaper(img, illumFn, base, rng, noiseAmp = 7) {
  const { width, height, data } = img;
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const I = illumFn(x, y);
      const n = (rng() - 0.5) * 2 * noiseAmp;
      const i = (y * width + x) * 3;
      data[i] = Math.max(0, Math.min(255, base[0] * I + n));
      data[i + 1] = Math.max(0, Math.min(255, base[1] * I + n));
      data[i + 2] = Math.max(0, Math.min(255, base[2] * I + n * 0.8));
    }
  }
}

function drawGrid(img, { stepMinor = 50, stepMajor = 250, minorColor = [112, 112, 116], majorColor = [86, 86, 92], minorAlpha = 0.22, majorAlpha = 0.4 } = {}) {
  const { width, height } = img;
  for (let x = 0; x <= width; x += stepMinor) {
    const major = x % stepMajor === 0;
    drawLine(img, x, 0, x, height, major ? majorColor : minorColor, { width: major ? 2 : 1, alpha: major ? majorAlpha : minorAlpha });
  }
  for (let y = 0; y <= height; y += stepMinor) {
    const major = y % stepMajor === 0;
    drawLine(img, 0, y, width, y, major ? majorColor : minorColor, { width: major ? 2 : 1, alpha: major ? majorAlpha : minorAlpha });
  }
}

function drawStar(img, cx, cy, outerR, innerR, rotation, color, alpha) {
  const pts = [];
  for (let i = 0; i < 10; i += 1) {
    const r = i % 2 === 0 ? outerR : innerR;
    const a = rotation - Math.PI / 2 + (i * Math.PI) / 5;
    pts.push([cx + Math.cos(a) * r, cy + Math.sin(a) * r]);
  }
  fillPolygon(img, pts, color, alpha);
}

function drawStamp(img, cx, cy, radius, rotation, color = [198, 44, 52]) {
  drawCircleOutline(img, cx, cy, radius, color, { width: 5, alpha: 0.85, segments: 96 });
  drawCircleOutline(img, cx, cy, radius * 0.78, color, { width: 2, alpha: 0.55, segments: 96 });
  drawStar(img, cx, cy, radius * 0.42, radius * 0.18, rotation, color, 0.82);
  for (let i = 0; i < 14; i += 1) {
    const a = rotation + (i / 14) * Math.PI * 2;
    const r0 = radius * 0.86;
    const r1 = radius * 0.97;
    drawLineAA(img, cx + Math.cos(a) * r0, cy + Math.sin(a) * r0, cx + Math.cos(a) * r1, cy + Math.sin(a) * r1, color, 0.7);
  }
}

function drawPhoto(img, x, y, w, h, rng) {
  // 天空→暖色地平线渐变
  const top = [172, 204, 232];
  const bottom = [238, 226, 198];
  for (let ry = 0; ry < h; ry += 1) {
    const t = ry / h;
    const c = [
      Math.round(top[0] + (bottom[0] - top[0]) * t),
      Math.round(top[1] + (bottom[1] - top[1]) * t),
      Math.round(top[2] + (bottom[2] - top[2]) * t),
    ];
    fillRect(img, x, y + ry, w, 1, c, 1);
  }
  fillCircle(img, x + w * 0.72, y + h * 0.26, w * 0.09, [247, 214, 120], 0.92);
  fillPolygon(img, [
    [x, y + h * 0.62], [x + w * 0.24, y + h * 0.34], [x + w * 0.45, y + h * 0.6],
    [x + w * 0.7, y + h * 0.3], [x + w, y + h * 0.62], [x + w, y + h], [x, y + h],
  ], [122, 142, 128], 0.95);
  fillPolygon(img, [
    [x, y + h * 0.78], [x + w * 0.32, y + h * 0.52], [x + w * 0.62, y + h * 0.8],
    [x + w, y + h * 0.58], [x + w, y + h], [x, y + h],
  ], [74, 96, 84], 0.96);
  fillRect(img, x, y + h * 0.86, w, h * 0.14, [104, 120, 84], 1);
  // 连续调颗粒
  for (let p = 0; p < w * h; p += 1) {
    const px = x + Math.floor(rng() * w);
    const py = y + Math.floor(rng() * h);
    const i = (py * img.width + px) * 3;
    const n = (rng() - 0.5) * 16;
    img.data[i] = Math.max(0, Math.min(255, img.data[i] + n));
    img.data[i + 1] = Math.max(0, Math.min(255, img.data[i + 1] + n));
    img.data[i + 2] = Math.max(0, Math.min(255, img.data[i + 2] + n));
  }
  drawRectOutline(img, x, y, w, h, [34, 34, 38], { width: 4, alpha: 0.92 });
}

function polylineProbe(points, segmentIndex = 0, t = 0.5) {
  const [x0, y0] = points[segmentIndex];
  const [x1, y1] = points[segmentIndex + 1];
  return { x: Math.round(x0 + (x1 - x0) * t), y: Math.round(y0 + (y1 - y0) * t) };
}

/** 生成主样本 board.png 与配套配置/探针。 */
export function generateBoard(options = {}) {
  const width = options.width ?? 1400;
  const height = options.height ?? 1000;
  const seed = options.seed ?? 20240517;
  const rng = mulberry32(seed);
  const img = newImage(width, height);
  paintPaper(img, boardIllum, [230, 226, 216], rng, 7);

  // 外框
  drawRectOutline(img, 24, 24, width - 48, height - 48, [72, 72, 78], { width: 3, alpha: 0.8 });
  drawGrid(img);

  const probes = [];
  const pencil = [92, 88, 84];
  const addPencil = (points, alpha, label, seg = 0) => {
    drawPolygonOutline(img, points, pencil, { width: 1, alpha, closed: false });
    const pr = polylineProbe(points, seg, 0.5);
    probes.push({ id: `line-${label}`, kind: 'pencil-line', x: pr.x, y: pr.y, alpha });
    probes.push({ id: `paper-near-${label}`, kind: 'paper', x: pr.x + 16, y: pr.y + 12 });
  };

  // 淡铅笔线簇（L1 保护区内）
  addPencil([[640, 642], [640, 560], [720, 506], [800, 560], [800, 642], [640, 642]], 0.2, 'house');
  addPencil([[690, 642], [690, 592], [752, 592], [752, 642]], 0.14, 'inner');
  addPencil([[820, 600], [880, 586], [940, 602], [1000, 640], [1062, 660]], 0.18, 'arrow', 2);
  for (let i = 0; i < 6; i += 1) {
    const y = 660 + i * 7;
    drawLineAA(img, 648 + i * 6, y, 700 + i * 6, y + 18, pencil, 0.1);
  }
  // 保护区外的长弱线（验证全局淡线保留）
  addPencil([[120, 560], [300, 540], [480, 562]], 0.16, 'longout', 1);

  // 印刷标题与字条（深色浓墨）
  drawText(img, 'BOARD A-01', 560, 40, [36, 38, 44], { scale: 3, alpha: 0.95 });
  drawText(img, 'DISPLAY PANEL 2024', 562, 78, [52, 54, 60], { scale: 2, alpha: 0.9 });
  for (let i = 0; i < 6; i += 1) {
    fillRect(img, 1090, 240 + i * 22, i % 2 === 0 ? 236 : 170, 7, [48, 50, 56], 0.82);
  }
  for (let i = 0; i < 4; i += 1) {
    fillRect(img, 560, 905 + i * 16, i === 0 ? 300 : 220, 7, [48, 50, 56], 0.8);
  }

  // 照片 P1（含压在其上的图章 S2）
  const photo = { x: 180, y: 170, w: 370, h: 270 };
  drawPhoto(img, photo.x, photo.y, photo.w, photo.h, rng);
  probes.push({ id: 'photo-sky', kind: 'photo-color', x: photo.x + 120, y: photo.y + 55 });
  probes.push({ id: 'photo-mountain', kind: 'photo-color', x: photo.x + 120, y: photo.y + 205 });

  // 图章 S1（右上空白区）
  const stamp1 = { cx: 1010, cy: 162, r: 60, rotation: -0.18 };
  drawStamp(img, stamp1.cx, stamp1.cy, stamp1.r, stamp1.rotation);
  probes.push({ id: 'stamp1-star', kind: 'stamp-color', x: stamp1.cx, y: stamp1.cy });

  // 图章 S2 压在照片右下角（重叠）
  const stamp2 = { cx: 470, cy: 300, r: 42, rotation: 0.25 };
  drawStamp(img, stamp2.cx, stamp2.cy, stamp2.r, stamp2.rotation, [190, 40, 48]);
  probes.push({ id: 'stamp2-over-photo', kind: 'stamp-color', x: stamp2.cx + 6, y: stamp2.cy - 4 });

  const regions = [
    {
      id: 'stamp-1', kind: 'stamp', label: '右上角红色图章',
      shape: 'rect', x: 928, y: 66, width: 168, height: 192, feather: 6,
    },
    {
      id: 'photo-1', kind: 'photo', label: '左侧照片',
      shape: 'rect', x: 172, y: 162, width: 386, height: 286, feather: 5,
    },
    {
      id: 'stamp-2', kind: 'stamp', label: '压在照片上的图章',
      shape: 'rect', x: 414, y: 244, width: 112, height: 112, feather: 5,
    },
    {
      id: 'pencil-1', kind: 'pencil', label: '中部淡铅笔线草图',
      shape: 'rect', x: 596, y: 498, width: 338, height: 226, feather: 4,
    },
  ];

  const blankSamples = [
    { id: 'b1', label: '左上空白', shape: 'rect', x: 36, y: 36, width: 130, height: 86 },
    { id: 'b2', label: '右上空白', shape: 'rect', x: 1234, y: 36, width: 130, height: 86 },
    { id: 'b3', label: '左下空白', shape: 'rect', x: 36, y: 880, width: 150, height: 84 },
    { id: 'b4', label: '下方暗阴影内的空白纸', shape: 'rect', x: 620, y: 740, width: 160, height: 130 },
    { id: 'b5', label: '右下空白', shape: 'rect', x: 1224, y: 880, width: 140, height: 84 },
    { id: 'b6', label: '右中空白', shape: 'rect', x: 1080, y: 470, width: 150, height: 90 },
  ];

  const config = {
    image: 'board.png',
    outputDir: 'out',
    coordinateSpace: 'original',
    feather: 5,
    regions,
    blankSamples,
  };
  const darkGapConfig = {
    ...config,
    outputDir: 'out-darkgap',
    blankSamples: blankSamples.filter((s) => s.id !== 'b4'),
    note: '故意移除暗阴影内的 b4：阴影区应被标记为缺少空白依据的未确信区域',
  };

  return {
    image: { width, height, channels: 3, data: img.data },
    config,
    darkGapConfig,
    probes,
    elements: { stamp1, stamp2, photo, shadow: { cx: 700, cy: 810, rx: 250, ry: 165 } },
    seed,
  };
}

/** 边缘/重叠专项样本 edge.png。 */
export function generateEdgeFixture(options = {}) {
  const width = options.width ?? 960;
  const height = options.height ?? 720;
  const seed = options.seed ?? 77123;
  const rng = mulberry32(seed);
  const img = newImage(width, height);
  paintPaper(img, (x, y) => Math.max(0.8, Math.min(1.08, 0.95 + 0.07 * (x / width) + 0.03 * (y / height))), [236, 234, 228], rng, 5);

  drawGrid(img, { stepMinor: 24, stepMajor: 120, minorAlpha: 0.16, majorAlpha: 0.3 });

  const probes = [];
  const pencil = [96, 92, 88];

  // 一条弱线横穿照片左右边界（先画线，照片后画盖住内部）。
  drawPolygonOutline(img, [[60, 205], [250, 190], [520, 182]], pencil, { width: 1, alpha: 0.2, closed: false });
  const crossProbe = polylineProbe([[60, 205], [250, 190], [520, 182]], 0, 0.5);
  probes.push({ id: 'edge-cross-line', kind: 'pencil-line', x: crossProbe.x, y: crossProbe.y });

  // 照片 P1
  const photo = { x: 110, y: 110, w: 300, h: 220 };
  drawPhoto(img, photo.x, photo.y, photo.w, photo.h, rng);
  probes.push({ id: 'edge-photo-sky', kind: 'photo-color', x: photo.x + 150, y: photo.y + 40 });

  // 图章 S1 跨在照片右下角与纸面上
  const stamp = { cx: 405, cy: 325, r: 46, rotation: 0.3 };
  drawStamp(img, stamp.cx, stamp.cy, stamp.r, stamp.rotation, [196, 44, 52]);
  probes.push({ id: 'edge-stamp', kind: 'stamp-color', x: stamp.cx, y: stamp.cy });

  // 淡线区 L1：弱线在保护区内外延伸
  const linePts = [[60, 500], [200, 488], [360, 505], [560, 492]];
  drawPolygonOutline(img, linePts, pencil, { width: 1, alpha: 0.18, closed: false });
  const lp = polylineProbe(linePts, 1, 0.5);
  probes.push({ id: 'edge-pencil', kind: 'pencil-line', x: lp.x, y: lp.y });
  drawPolygonOutline(img, [[90, 560], [260, 548], [470, 566]], pencil, { width: 1, alpha: 0.12, closed: false });

  const regions = [
    { id: 'photo-1', kind: 'photo', label: '边缘样本照片', shape: 'rect', x: 104, y: 104, width: 312, height: 232, feather: 6 },
    { id: 'stamp-1', kind: 'stamp', label: '跨照片边缘图章', shape: 'rect', x: 330, y: 250, width: 150, height: 150, feather: 5 },
    { id: 'pencil-1', kind: 'pencil', label: '弱线保护区', shape: 'rect', x: 70, y: 470, width: 430, height: 130, feather: 4 },
  ];
  const blankSamples = [
    { id: 'b1', label: '右上空白', shape: 'rect', x: 640, y: 90, width: 200, height: 90 },
    { id: 'b2', label: '右中空白', shape: 'rect', x: 640, y: 520, width: 200, height: 110 },
    { id: 'b3', label: '左下空白', shape: 'rect', x: 60, y: 640, width: 180, height: 56 },
  ];
  const config = {
    image: 'edge.png',
    outputDir: 'out-edge',
    coordinateSpace: 'original',
    feather: 5,
    regions,
    blankSamples,
  };

  return {
    image: { width, height, channels: 3, data: img.data },
    config,
    probes,
    elements: { photo, stamp },
    seed,
  };
}

/** RGB 光栅 → 灰度 PNG 像素（Rec.601），用于验证灰度输入路径。 */
export function toGrayImage(rgbImage) {
  const { width, height, data } = rgbImage;
  const gray = new Uint8Array(width * height);
  for (let p = 0; p < width * height; p += 1) {
    const i = p * 3;
    gray[p] = Math.round(0.2126 * data[i] + 0.7152 * data[i + 1] + 0.0722 * data[i + 2]);
  }
  return { width, height, channels: 1, data: gray };
}
