// 生成内置三层视差样片（零依赖，确定性输出）：
//   samples/parallax/project.json
//   samples/parallax/images/far.png    远景·夜空海湾（1400×800，满幅不透明，留边 60/60/40/40）
//   samples/parallax/images/mid.png    中景·港湾城市（1360×760，透明底，城市/码头/水面）
//   samples/parallax/images/near.png   前景·码头框景（1360×800，带大透明框孔 + 圆形透明孔）
//
// 运行：node tools/generate-sample.mjs
// 生成的 PNG 是真实 8-bit RGBA PNG，浏览器与 CLI 都能读取。

import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createRgba, fillRect, fillCircle, fillPolygon, fillVerticalGradient,
  drawLine, setPixel, seededRandom,
} from '../src/parallax/raster.js';
import { encodePng } from '../src/parallax/png-codec.js';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');
const sampleDir = join(root, 'samples', 'parallax');
const imageDir = join(sampleDir, 'images');
mkdirSync(imageDir, { recursive: true });

const C = (hex, a = 255) => {
  const h = hex.replace('#', '');
  const full = h.length === 3 ? h.split('').map((c) => c + c).join('') : h;
  return [
    parseInt(full.slice(0, 2), 16),
    parseInt(full.slice(2, 4), 16),
    parseInt(full.slice(4, 6), 16),
    a,
  ];
};

function writePng(name, buffer) {
  const png = encodePng(buffer.width, buffer.height, buffer.data);
  writeFileSync(join(imageDir, name), png);
  console.log(`  写出 ${name} ${buffer.width}×${buffer.height} (${png.length} bytes)`);
}

// ---------- 远景：夜空、月亮、星、远山、远海（整幅不透明） ----------
function buildFar() {
  const W = 1400;
  const H = 800;
  const img = createRgba(W, H);
  fillVerticalGradient(img, C('#07182e'), C('#23577a'));

  const rand = seededRandom(20261208);
  // 星星（上半天空）
  for (let i = 0; i < 90; i += 1) {
    const x = Math.floor(rand() * W);
    const y = Math.floor(rand() * 430);
    const r = rand() > 0.85 ? 2 : 1;
    const a = 120 + Math.floor(rand() * 135);
    fillCircle(img, x, y, r, C('#dcebf2', a));
  }

  // 月亮 + 光晕（源坐标 1150,140；静止时对应框内约 (1090,100)）
  fillCircle(img, 1150, 140, 96, C('#f3d9a4', 16));
  fillCircle(img, 1150, 140, 70, C('#f3d9a4', 26));
  fillCircle(img, 1150, 140, 42, C('#f4dda8', 255));
  fillCircle(img, 1136, 128, 8, C('#e3c489', 255));
  fillCircle(img, 1164, 152, 6, C('#e3c489', 255));
  fillCircle(img, 1152, 158, 4, C('#e3c489', 255));

  // 远山脊（两层，多边形一直铺到画布底，保证底层满覆盖）
  fillPolygon(img, [
    [0, 560], [90, 500], [190, 545], [300, 470], [430, 540], [560, 485],
    [700, 545], [840, 495], [980, 548], [1120, 505], [1260, 552], [1400, 515],
    [1400, 800], [0, 800],
  ], C('#1b4158'));
  fillPolygon(img, [
    [0, 640], [120, 590], [260, 632], [420, 585], [580, 636], [760, 592],
    [920, 638], [1080, 596], [1240, 636], [1400, 600], [1400, 800], [0, 800],
  ], C('#143147'));

  // 远海横向色带 + 月光倒影
  fillRect(img, 0, 668, W, 132, C('#102c43', 255));
  for (let i = 0; i < 14; i += 1) {
    const y = 680 + i * 9;
    const w = 60 - i * 2 + (i % 3) * 18;
    fillRect(img, 1150 - w / 2 + ((i % 2) ? 14 : -10), y, w, 3, C('#e9cf95', 46 - i * 2));
  }
  // 海面细碎反光
  for (let i = 0; i < 70; i += 1) {
    const x = Math.floor(rand() * W);
    const y = 672 + Math.floor(rand() * 120);
    fillRect(img, x, y, 10 + Math.floor(rand() * 26), 2, C('#2c6486', 90));
  }
  return img;
}

// ---------- 中景：港湾城市（透明底，下部落满） ----------
function buildMid() {
  const W = 1360;
  const H = 760;
  const img = createRgba(W, H, [0, 0, 0, 0]);
  const rand = seededRandom(77);

  const buildingColors = ['#23485c', '#2a5266', '#31596a', '#1f4053', '#274b5e'];
  // 建筑天际线：底边 y=628
  let x = 24;
  const buildings = [];
  while (x < W - 60) {
    const w = 46 + Math.floor(rand() * 66);
    const top = 380 + Math.floor(rand() * 190);
    const color = C(buildingColors[Math.floor(rand() * buildingColors.length)]);
    fillRect(img, x, top, w, 628 - top, color);
    // 屋顶设备
    if (rand() > 0.5) fillRect(img, x + w * 0.25, top - 14, w * 0.3, 14, C('#1c3a4d'));
    if (rand() > 0.7) drawLine(img, x + w / 2, top, x + w / 2, top - 40, C('#0f2738', 255));
    buildings.push({ x, w, top });
    x += w + 6 + Math.floor(rand() * 14);
  }

  // 地标高塔（偏右）
  const tx = 986;
  fillRect(img, tx, 300, 74, 328, C('#2c5363'));
  fillRect(img, tx + 10, 268, 54, 32, C('#356072'));
  drawLine(img, tx + 37, 268, tx + 37, 214, C('#9fb6c4', 255), 1);
  fillCircle(img, tx + 37, 210, 4, C('#ff5a4d', 255));

  // 亮窗
  for (const b of buildings) {
    for (let wy = b.top + 16; wy < 612; wy += 22) {
      for (let wx = b.x + 8; wx < b.x + b.w - 10; wx += 18) {
        if (rand() > 0.42) {
          const warm = rand() > 0.35;
          fillRect(img, wx, wy, 7, 10, warm ? C('#e8b56a', 235) : C('#9fc6d8', 200));
        }
      }
    }
  }
  // 高塔窗
  for (let wy = 316; wy < 612; wy += 20) {
    for (let wx = tx + 12; wx < tx + 62; wx += 16) {
      if (rand() > 0.3) fillRect(img, wx, wy, 7, 9, C('#f0d08a', 240));
    }
  }

  // 码头岸墙 y 628..664
  fillRect(img, 0, 628, W, 36, C('#5a4636'));
  fillRect(img, 0, 628, W, 5, C('#7d6549'));
  for (let px = 0; px < W; px += 46) {
    fillRect(img, px, 633, 2, 31, C('#463628', 255));
  }
  // 水面 y 664..760（铺满到 PNG 左右边缘，提供中景自身留边覆盖）
  fillRect(img, 0, 664, W, 96, C('#14384f'));
  for (let i = 0; i < 46; i += 1) {
    const y = 670 + Math.floor(rand() * 86);
    fillRect(img, Math.floor(rand() * W), y, 24 + Math.floor(rand() * 90), 2, C('#1d4d68', 120));
  }
  // 城市灯光倒影
  for (const b of buildings) {
    if (rand() > 0.5) {
      const rx = b.x + b.w / 2;
      for (let i = 0; i < 5; i += 1) {
        fillRect(img, rx - 3 + (i % 2) * 3, 672 + i * 16, 6, 10, C('#e8b56a', 50 - i * 8));
      }
    }
  }
  return img;
}

// ---------- 前景：码头木框 + 大透明框孔 + 圆形透明孔 ----------
function buildNear() {
  const W = 1360;
  const H = 800;
  const img = createRgba(W, H, [0, 0, 0, 0]);
  const wood = C('#2c2017');
  const woodDark = C('#1c140d');
  const woodEdge = C('#4a3626');

  // 顶梁（source y 0..86）
  fillRect(img, 0, 0, W, 86, wood);
  fillRect(img, 0, 80, W, 6, woodEdge);
  for (let x = 120; x < W; x += 150) fillRect(img, x, 0, 3, 80, woodDark);

  // 左右立柱（x 0..130 / 1230..1360，通高）
  fillRect(img, 0, 0, 130, H, wood);
  fillRect(img, 120, 0, 10, H, woodEdge);
  fillRect(img, 1230, 0, 130, H, wood);
  fillRect(img, 1230, 0, 10, H, woodEdge);
  for (let y = 120; y < H; y += 110) {
    fillRect(img, 0, y, 120, 4, woodDark);
    fillRect(img, 1240, y, 120, 4, woodDark);
  }

  // 底部码头板（y 700..800）
  fillRect(img, 0, 700, W, 100, C('#33261c'));
  fillRect(img, 0, 698, W, 5, C('#54402c'));
  fillRect(img, 0, 736, W, 3, woodDark);
  for (let x = 0; x < W; x += 110) fillRect(img, x, 700, 4, 100, woodDark);

  // 挂灯（前景小物件，不影响孔位）
  for (const lx of [330, 1030]) {
    drawLine(img, lx, 86, lx, 128, C('#14100b', 255));
    fillRect(img, lx - 16, 128, 32, 8, C('#1c140d'));
    fillCircle(img, lx, 152, 20, C('#f0b968', 255));
    fillCircle(img, lx, 152, 30, C('#f0b968', 22));
    fillRect(img, lx - 10, 172, 20, 6, C('#1c140d'));
  }

  // 圆形透明孔：凿穿底部码头板（中心 (680,748) r=24），
  // 孔下是中景水面与远景，任何视点只要下层在就不算露空。
  punchHole(img, 680, 748, 24);
  // 第二个小圆孔（左柱装饰孔），验证立柱透明孔同样透下层
  punchHole(img, 64, 430, 14);

  return img;
}

function punchHole(buffer, cx, cy, radius) {
  const { width, height, data } = buffer;
  const r2 = radius * radius;
  for (let y = Math.max(0, Math.floor(cy - radius)); y <= Math.min(height - 1, Math.ceil(cy + radius)); y += 1) {
    for (let x = Math.max(0, Math.floor(cx - radius)); x <= Math.min(width - 1, Math.ceil(cx + radius)); x += 1) {
      const dx = x + 0.5 - cx;
      const dy = y + 0.5 - cy;
      if (dx * dx + dy * dy <= r2) {
        const o = (y * width + x) * 4;
        data[o] = 0; data[o + 1] = 0; data[o + 2] = 0; data[o + 3] = 0;
      }
    }
  }
}

const far = buildFar();
const mid = buildMid();
const near = buildNear();
writePng('far.png', far);
writePng('mid.png', mid);
writePng('near.png', near);

// 工程清单：坐标约定见 docs/PROOF-TOOL.md 与 samples/parallax/PATH-NOTES.md。
const project = {
  version: 1,
  name: '夜色海湾·三层视差校样样片',
  frame: { x: 0, y: 0, width: 1280, height: 720 },
  backdrop: '#050b14',
  coverageAlpha: 1,
  viewRange: { x: [-260, 340], y: [-200, 240] },
  layers: [
    {
      id: 'far',
      name: '远景·夜空海湾（底层）',
      src: 'images/far.png',
      position: { x: -60, y: -40 },
      canvas: { x: 0, y: 0, width: 1400, height: 800 },
      parallax: { x: 0.25, y: 0.25 },
      guideColor: '#ffd23f',
    },
    {
      id: 'mid',
      name: '中景·港湾城市',
      src: 'images/mid.png',
      position: { x: -40, y: -20 },
      canvas: { x: 0, y: 0, width: 1360, height: 760 },
      parallax: { x: 0.6, y: 0.6 },
      guideColor: '#54e08a',
    },
    {
      id: 'near',
      name: '前景·码头框景（带透明孔）',
      src: 'images/near.png',
      position: { x: -40, y: -40 },
      canvas: { x: 0, y: 0, width: 1360, height: 800 },
      parallax: { x: 1, y: 1 },
      guideColor: '#b48cff',
    },
  ],
  path: {
    name: '示例路径：水平安全段 → 斜移露边段（步长 2px 弧长采样）',
    step: 2,
    points: [
      { x: 0, y: 0 },
      { x: 160, y: 0 },
      { x: 300, y: 180 },
    ],
  },
};

writeFileSync(join(sampleDir, 'project.json'), `${JSON.stringify(project, null, 2)}\n`);
console.log(`  写出 project.json（${project.layers.length} 层，路径 ${project.path.points.length} 个 waypoint）`);
console.log('样片生成完成：', sampleDir);
