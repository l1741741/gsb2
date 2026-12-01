// 可生成的弯曲网格样例（纯逻辑，同构；文件落盘由 cli.js / scripts 负责）。
//
// 生成约定（与校正器坐标约定严格一致）：
//   海报规范分数坐标 q=(u,v) ∈ [0,1]^2（u 右、v 下）；
//   照片像素坐标 = 归一化坐标 * 照片宽高（像素边缘约定，与 solve 单位先验一致）。
// 弯曲由采样映射 B: 照片归一化坐标 (X,Y) -> 海报归一化坐标 (u,v) 定义：
//   渲染照片时对每个照片像素用 B 求海报坐标并双线性采样；
//   某条海报直线在照片中的标注轨迹 = B^{-1}(q_line)，用 Newton 求逆得到，
//   因此标注与生成的弯曲图像来自同一已知形变，可做端到端精度验证。

import {
  createImage, fillRect, fillCircle, strokeLine, bilinearSample,
} from './image.js';
import { createGuide } from './guides.js';
import { createProject } from './project.js';

export const POSTER_WIDTH = 840;
export const POSTER_HEIGHT = 630;
export const PHOTO_WIDTH = 960;
export const PHOTO_HEIGHT = 720;

// 非均匀网格线位置（故意不等距，验证 target 分数坐标与间距无关）。
export const U_LINES = [0.10, 0.27, 0.44, 0.60, 0.76, 0.90]; // 竖线的 u
export const V_LINES = [0.20, 0.36, 0.52, 0.68, 0.84];       // 横线的 v

const PAPER = [244, 236, 220];
const INK = [29, 53, 87];
const GRID_INK = [18, 38, 66];

const H_COLORS = ['#ff5d5d', '#ffb020', '#ffd166', '#ff7b54', '#ef476f'];
const V_COLORS = ['#22d3ee', '#4cc9f0', '#4895ef', '#4361ee', '#34d399', '#06d6a0'];

/** 合成一张带网格与海报内容的“原始平直海报”。 */
export function makePoster(width = POSTER_WIDTH, height = POSTER_HEIGHT) {
  const image = createImage(width, height, [...PAPER, 255]);

  // 顶部标题带（位于第一条横线 v=0.20 之上）。
  fillRect(image, 56, 38, width - 112, 66, INK);
  fillRect(image, 84, 58, 320, 15, [241, 250, 238]);
  fillRect(image, 84, 84, 210, 10, [198, 218, 232]);
  fillRect(image, width - 220, 60, 130, 12, [233, 196, 106]);
  fillRect(image, width - 220, 82, 90, 9, [198, 218, 232]);

  // 网格单元格内的色块 / 图形（先画内容，网格线后画在上层）。
  const X = (u) => u * width;
  const Y = (v) => v * height;
  fillRect(image, X(0.10) + 12, Y(0.20) + 12, X(0.27) - X(0.10) - 24, Y(0.36) - Y(0.20) - 24, [231, 111, 81]);
  fillCircle(image, (X(0.27) + X(0.44)) / 2, (Y(0.20) + Y(0.36)) / 2, 42, [42, 157, 143]);
  fillRect(image, X(0.44) + 12, Y(0.20) + 12, X(0.60) - X(0.44) - 24, Y(0.36) - Y(0.20) - 24, [233, 196, 106]);
  fillRect(image, X(0.60) + 12, Y(0.20) + 12, X(0.76) - X(0.60) - 24, Y(0.36) - Y(0.20) - 24, [106, 153, 189]);
  fillCircle(image, (X(0.76) + X(0.90)) / 2, (Y(0.20) + Y(0.36)) / 2, 40, [124, 92, 160]);

  // 中部大字圆与文字条。
  fillCircle(image, X(0.50), Y(0.44), 46, [38, 70, 83]);
  const textBars = (x0, x1, y0, rows = 3) => {
    for (let r = 0; r < rows; r += 1) {
      const w = (x1 - x0) * (0.55 + 0.35 * ((r * 37) % 7) / 6);
      fillRect(image, x0, y0 + r * 22, w, 9, [96, 106, 122]);
    }
  };
  textBars(X(0.10) + 14, X(0.27) - 14, Y(0.36) + 20);
  textBars(X(0.27) + 14, X(0.44) - 14, Y(0.36) + 20);
  textBars(X(0.60) + 14, X(0.76) - 14, Y(0.36) + 20);
  textBars(X(0.76) + 14, X(0.90) - 14, Y(0.36) + 20);

  fillRect(image, X(0.10) + 12, Y(0.52) + 12, X(0.27) - X(0.10) - 24, Y(0.68) - Y(0.52) - 24, [244, 162, 97]);
  fillCircle(image, (X(0.27) + X(0.44)) / 2, (Y(0.52) + Y(0.68)) / 2, 40, [42, 157, 143]);
  fillRect(image, X(0.44) + 12, Y(0.52) + 12, X(0.60) - X(0.44) - 24, Y(0.68) - Y(0.52) - 24, [231, 111, 81]);
  fillCircle(image, (X(0.60) + X(0.76)) / 2, (Y(0.52) + Y(0.68)) / 2, 42, [233, 196, 106]);
  textBars(X(0.76) + 14, X(0.90) - 14, Y(0.52) + 24, 4);

  textBars(X(0.10) + 14, X(0.44) - 14, Y(0.68) + 22, 3);
  fillRect(image, X(0.44) + 12, Y(0.68) + 12, X(0.60) - X(0.44) - 24, Y(0.84) - Y(0.68) - 24, [124, 92, 160]);
  textBars(X(0.60) + 14, X(0.90) - 14, Y(0.68) + 22, 3);

  // 底部页脚带。
  fillRect(image, 56, height - 82, width - 112, 46, INK);
  fillRect(image, 84, height - 68, 260, 10, [241, 250, 238]);
  fillRect(image, 84, height - 50, 160, 8, [198, 218, 232]);
  fillCircle(image, width - 110, height - 59, 16, [233, 196, 106]);

  // 网格辅助线（用户要标注的“本该笔直”的线）。
  for (const u of U_LINES) {
    strokeLine(image, X(u), 26, X(u), height - 26, GRID_INK, 4);
  }
  for (const v of V_LINES) {
    strokeLine(image, 26, Y(v), width - 26, Y(v), GRID_INK, 4);
  }

  // 外边框。
  strokeLine(image, 18, 18, width - 18, 18, INK, 8);
  strokeLine(image, width - 18, 18, width - 18, height - 18, INK, 8);
  strokeLine(image, width - 18, height - 18, 18, height - 18, INK, 8);
  strokeLine(image, 18, height - 18, 18, 18, INK, 8);

  return image;
}

/** 弯曲模型集合：sample(X,Y) 为照片归一化坐标 -> 海报归一化坐标的采样映射 B。 */
export const BENDS = {
  identity: {
    id: 'identity',
    label: '平直输入（无弯曲）',
    sample(X, Y) {
      return { u: X, v: Y };
    },
  },
  bulge: {
    id: 'bulge',
    label: '纸面鼓起 + 非均匀弯曲',
    sample(X, Y) {
      // 所有位移项都带轴向正弦包络，在照片四条边界上归零：
      // B 把照片边界恒等映射到海报边界，逆轨迹不会越出图像范围。
      const sx = Math.sin(Math.PI * X);
      const sy = Math.sin(Math.PI * Y);
      const sx2 = Math.sin(2 * Math.PI * X);
      const sy2 = Math.sin(2 * Math.PI * Y);
      return {
        u: X
          + sx * sy * (0.050 + 0.015 * Math.sin(2 * Math.PI * Y + 0.4))
          + 0.012 * sx2 * sy,
        v: Y
          + sx * sy * (0.045 + 0.012 * Math.sin(2 * Math.PI * X + 0.3))
          + 0.010 * sx * sy2,
      };
    },
  },
};

/** Newton 求 B^{-1}(q)：给定海报归一化坐标，返回照片归一化坐标。 */
export function invertBend(bend, u, v) {
  let X = u;
  let Y = v;
  const eps = 1e-6;
  for (let iteration = 0; iteration < 40; iteration += 1) {
    const f = bend.sample(X, Y);
    const fu = f.u - u;
    const fv = f.v - v;
    if (Math.hypot(fu, fv) < 1e-12) return { X, Y };
    const fxp = bend.sample(X + eps, Y);
    const fxm = bend.sample(X - eps, Y);
    const fyp = bend.sample(X, Y + eps);
    const fym = bend.sample(X, Y - eps);
    const j11 = (fxp.u - fxm.u) / (2 * eps);
    const j12 = (fyp.u - fym.u) / (2 * eps);
    const j21 = (fxp.v - fxm.v) / (2 * eps);
    const j22 = (fyp.v - fym.v) / (2 * eps);
    const det = j11 * j22 - j12 * j21;
    if (Math.abs(det) < 1e-12) return { X, Y };
    const bu = -fu;
    const bv = -fv;
    const dx = (bu * j22 - j12 * bv) / det;
    const dy = (j11 * bv - bu * j21) / det;
    let alpha = 1;
    let improved = false;
    for (let line = 0; line < 8; line += 1) {
      const nx = X + alpha * dx;
      const ny = Y + alpha * dy;
      const nf = bend.sample(nx, ny);
      if (Math.hypot(nf.u - u, nf.v - v) < Math.hypot(fu, fv)) {
        X = nx;
        Y = ny;
        improved = true;
        break;
      }
      alpha *= 0.5;
    }
    if (!improved) {
      X += dx;
      Y += dy;
    }
  }
  return { X, Y };
}

/** 用弯曲映射把平直海报渲染成“手机拍的弯曲 PNG”。 */
export function renderPhoto(poster, bend, photoWidth = PHOTO_WIDTH, photoHeight = PHOTO_HEIGHT) {
  const photo = createImage(photoWidth, photoHeight, [0, 0, 0, 255]);
  const data = photo.data;
  for (let py = 0; py < photoHeight; py += 1) {
    const Y = (py + 0.5) / photoHeight;
    for (let px = 0; px < photoWidth; px += 1) {
      const X = (px + 0.5) / photoWidth;
      const q = bend.sample(X, Y);
      const color = bilinearSample(poster, q.u * poster.width, q.v * poster.height);
      const di = (py * photoWidth + px) * 4;
      data[di] = color[0];
      data[di + 1] = color[1];
      data[di + 2] = color[2];
      data[di + 3] = 255;
    }
  }
  return photo;
}

/** 求某条海报网格线在照片中的标注轨迹（源像素坐标，按绘制方向排序）。 */
export function traceGuide(bend, orientation, fixed, photoWidth, photoHeight, samples = 160) {
  const points = [];
  for (let k = 0; k < samples; k += 1) {
    const t = k / (samples - 1);
    const q = orientation === 'h' ? { u: t, v: fixed } : { u: fixed, v: t };
    const p = invertBend(bend, q.u, q.v);
    points.push({ x: p.X * photoWidth, y: p.Y * photoHeight });
  }
  return points;
}

/**
 * 构建一个验收用例（不落盘）：
 *   straight  原本笔直的输入（identity 弯曲 + 直线标注）
 *   curved    强非均匀弯曲 + 完整横纵标注（主用例）
 *   sparse-h  同一弯曲，只给 5 条横线（验证边缘约束不足标记/裁切）
 *   conflict  同一弯曲，但 H3 标注被换成 H4 的轨迹（相互冲突的辅助线）
 */
export function buildCase(kind) {
  const poster = makePoster();
  const bend = kind === 'straight' ? BENDS.identity : BENDS.bulge;
  const photo = renderPhoto(poster, bend);

  const guides = [];
  U_LINES.forEach((u, index) => {
    guides.push(createGuide('v', traceGuide(bend, 'v', u, PHOTO_WIDTH, PHOTO_HEIGHT), {
      id: `V${index + 1}`,
      name: `V${index + 1}`,
      target: u,
      span: [0, 1],
      color: V_COLORS[index % V_COLORS.length],
    }));
  });
  V_LINES.forEach((v, index) => {
    guides.push(createGuide('h', traceGuide(bend, 'h', v, PHOTO_WIDTH, PHOTO_HEIGHT), {
      id: `H${index + 1}`,
      name: `H${index + 1}`,
      target: v,
      span: [0, 1],
      color: H_COLORS[index % H_COLORS.length],
    }));
  });

  const project = createProject({
    name: kind,
    sourcePath: 'input.png',
    width: PHOTO_WIDTH,
    height: PHOTO_HEIGHT,
    outputWidth: POSTER_WIDTH,
    outputHeight: POSTER_HEIGHT,
    guides,
    crop: 'none',
  });

  if (kind === 'sparse-h') {
    project.guides = project.guides.filter((g) => g.orientation === 'h');
    project.name = 'sparse-h';
  } else if (kind === 'conflict') {
    const h3 = project.guides.find((g) => g.id === 'H3');
    const h4 = project.guides.find((g) => g.id === 'H4');
    // 冲突注入：H3 的目标位置仍是 0.52，标注轨迹却描成了 H4（v=0.68）那条线。
    h3.points = h4.points.map((p) => ({ x: p.x, y: p.y }));
    h3.color = '#ff00ff';
    h3.name = 'H3(冲突)';
    project.name = 'conflict';
  } else if (kind !== 'curved' && kind !== 'straight') {
    throw new Error(`unknown sample case: ${kind}`);
  }

  return { kind, poster, photo, project, bend };
}

export const SAMPLE_KINDS = ['straight', 'curved', 'sparse-h', 'conflict'];
