/*!
 * Projection Blend Core — 双机投影墙面融合的纯逻辑层
 * 无 DOM / 无依赖，浏览器与 Node 均可加载。
 *
 * 坐标约定（标定文件中同样记录）：
 *   - 墙面坐标单位：毫米 (mm)；X 向右、Y 向下（若测量时 Y 向上，
 *     只要四角仍按 左上→右上→右下→左下 的物理顺序给出，凸性校验与
 *     点在多边形内判定会自动适配朝向）。
 *   - 每台投影机的四个角 corners[0..3] 依次对应输出图像的
 *     左上 (0,0)、右上 (W,0)、右下 (W,H)、左下 (0,H) 四个外顶点。
 *   - 壁画 PNG 的像素矩形通过 artwork.rectMm 映射到墙面毫米矩形，
 *     图像外顶点与该矩形四角一一对应。
 *
 * 融合模型：
 *   对墙面点 x，设 d_p(x) 为 x 到投影机 p 四边形边界的内侧距离。
 *   两机重叠区内：w_A = d_A/(d_A+d_B)，w_B = d_B/(d_A+d_B)，故 w_A+w_B=1；
 *   仅单机覆盖区：该机 w=1。导出 PNG 为 RGBA：RGB 是经单应变换的壁画
 *   原色（不预乘），Alpha 即权重 w_p（8bit 量化）。墙面合成严格走
 *   out = Σ RGB_p · (A_p/255)，因此用导出的两张 PNG 按同一标定回合成
 *   与预览是同一条代码路径。
 */
(function (root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (root) root.ProjCore = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const VERSION = '1.0.0';

  const CORNER_LABELS = ['左上 TL', '右上 TR', '右下 BR', '左下 BL'];
  const CORNER_SHORT = ['TL', 'TR', 'BR', 'BL'];

  const LIMITS = {
    MIN_EDGE_MM: 5,        // 相邻角点边长小于此值视为“挤在一起”
    MIN_CORNER_GAP_MM: 5,  // 任意两角点最小间距
    MIN_AREA_MM2: 2500,    // 四边形面积下限（约 50mm × 50mm）
    MAX_RES: 8192,
    MIN_RES: 16,
  };

  // ---------------------------------------------------------------------------
  // 内置样例标定：A 明显斜投（梯形 keystone），B 在右侧与 A 部分相交。
  // 两台四边形均位于壁画墙面矩形 4800×2400 mm 之内，四周留出未覆盖带
  // （用于演示未覆盖标记）；重叠带在 y=1200 附近宽约 550 mm。
  // 壁画 2400×1200（2:1）→ 墙面矩形 4800×2400 mm（1 px = 2 mm）
  // ---------------------------------------------------------------------------
  const SAMPLE_CALIBRATION = {
    artwork: {
      widthPx: 2400,
      heightPx: 1200,
      rectMm: { x: 0, y: 0, w: 4800, h: 2400 },
      lockAspect: true,
    },
    projectors: [
      {
        id: 'A',
        name: '投影机 A（明显斜投）',
        width: 1920,
        height: 1080,
        corners: [
          { x: 80, y: 160 },    // TL
          { x: 3350, y: 60 },   // TR（上边强烈向右上倾斜）
          { x: 3600, y: 2320 }, // BR（右边向右下张开）
          { x: 60, y: 2300 },   // BL
        ],
      },
      {
        id: 'B',
        name: '投影机 B（右侧部分相交）',
        width: 1280,
        height: 720,
        corners: [
          { x: 2900, y: 350 },  // TL
          { x: 4700, y: 260 },  // TR
          { x: 4720, y: 2050 }, // BR
          { x: 2960, y: 2150 }, // BL
        ],
      },
    ],
  };

  function cloneCalibration(calib) {
    return {
      artwork: {
        widthPx: calib.artwork.widthPx,
        heightPx: calib.artwork.heightPx,
        lockAspect: calib.artwork.lockAspect !== false,
        rectMm: { ...calib.artwork.rectMm },
      },
      projectors: calib.projectors.map((p) => ({
        id: p.id,
        name: p.name,
        width: p.width,
        height: p.height,
        corners: p.corners.map((c) => ({ x: c.x, y: c.y })),
      })),
    };
  }

  // ---------------------------------------------------------------------------
  // 基础几何
  // ---------------------------------------------------------------------------
  const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);
  const round1 = (v) => Math.round(v * 10) / 10;

  function sub(a, b) { return { x: a.x - b.x, y: a.y - b.y }; }
  function crossVec(a, b) { return a.x * b.y - a.y * b.x; }
  function distPt(a, b) { return Math.hypot(a.x - b.x, a.y - b.y); }

  function edgeVectors(corners) {
    return [
      sub(corners[1], corners[0]),
      sub(corners[2], corners[1]),
      sub(corners[3], corners[2]),
      sub(corners[0], corners[3]),
    ];
  }

  /** 鞋带公式有向面积（mm²）；Y 向下时 TL→TR→BR→BL 顺序得到正面积 */
  function signedArea(corners) {
    let s = 0;
    for (let i = 0; i < 4; i++) {
      const a = corners[i];
      const b = corners[(i + 1) % 4];
      s += a.x * b.y - b.x * a.y;
    }
    return s / 2;
  }

  function polygonArea(poly) {
    if (!poly || poly.length < 3) return 0;
    return Math.abs(signedArea(poly));
  }

  function pointSegmentDistance(p, a, b) {
    const vx = b.x - a.x;
    const vy = b.y - a.y;
    const len2 = vx * vx + vy * vy;
    let t = len2 > 0 ? ((p.x - a.x) * vx + (p.y - a.y) * vy) / len2 : 0;
    t = clamp(t, 0, 1);
    const cx = a.x + t * vx;
    const cy = a.y + t * vy;
    return Math.hypot(p.x - cx, p.y - cy);
  }

  /** 点到四边形边界（四条边线段）的最短距离；对内部点即到边界距离 */
  function distanceToQuadBoundary(corners, p) {
    let d = Infinity;
    for (let i = 0; i < 4; i++) {
      d = Math.min(d, pointSegmentDistance(p, corners[i], corners[(i + 1) % 4]));
    }
    return d;
  }

  /** 点是否在凸四边形内（边界算内）。朝向由四边形自身有向面积决定。 */
  function pointInConvexQuad(corners, p, eps = 1e-6) {
    const sgn = Math.sign(signedArea(corners));
    if (sgn === 0) return false;
    for (let i = 0; i < 4; i++) {
      const a = corners[i];
      const b = corners[(i + 1) % 4];
      const e = { x: b.x - a.x, y: b.y - a.y };
      const cr = crossVec(e, { x: p.x - a.x, y: p.y - a.y });
      if (cr * sgn < -eps) return false;
    }
    return true;
  }

  /** Sutherland–Hodgman：用凸裁剪多边形 clip 裁剪凸/任意主体 poly，返回交集多边形 */
  function clipConvex(subject, clip) {
    let output = subject.map((p) => ({ x: p.x, y: p.y }));
    const clipSign = Math.sign(signedArea(clip)) || 1;
    for (let i = 0; i < clip.length; i++) {
      if (output.length === 0) break;
      const a = clip[i];
      const b = clip[(i + 1) % clip.length];
      const edge = { x: b.x - a.x, y: b.y - a.y };
      const inside = (p) => crossVec(edge, { x: p.x - a.x, y: p.y - a.y }) * clipSign >= -1e-7;
      const input = output;
      output = [];
      for (let k = 0; k < input.length; k++) {
        const cur = input[k];
        const prev = input[(k - 1 + input.length) % input.length];
        const curIn = inside(cur);
        const prevIn = inside(prev);
        if (curIn) {
          if (!prevIn) output.push(segmentLineIntersection(prev, cur, a, b, edge));
          output.push(cur);
        } else if (prevIn) {
          output.push(segmentLineIntersection(prev, cur, a, b, edge));
        }
      }
    }
    return output;
  }

  function segmentLineIntersection(p1, p2, a, b, edge) {
    // 求线段 p1→p2 与裁剪边所在直线 a + t*edge 的交点
    const d = { x: p2.x - p1.x, y: p2.y - p1.y };
    const denom = crossVec(d, edge);
    if (Math.abs(denom) < 1e-12) return { x: p2.x, y: p2.y };
    const tt = crossVec(sub(a, p1), edge) / denom;
    return { x: p1.x + d.x * tt, y: p1.y + d.y * tt };
  }

  function intersectionPolygon(cornersA, cornersB) {
    return clipConvex(cornersA, cornersB);
  }

  // ---------------------------------------------------------------------------
  // 单应矩阵（4 点对应 → 8 自由度 H，h8=1 归一化，8×8 高斯消元）
  // ---------------------------------------------------------------------------
  function homographyFromCorrespondences(src, dst) {
    // 每个对应给出两行方程（x,y 为源坐标，X,Y 为目标坐标）
    const A = [];
    const rhs = [];
    for (let i = 0; i < 4; i++) {
      const x = src[i].x;
      const y = src[i].y;
      const X = dst[i].x;
      const Y = dst[i].y;
      A.push([x, y, 1, 0, 0, 0, -X * x, -X * y]);
      rhs.push(X);
      A.push([0, 0, 0, x, y, 1, -Y * x, -Y * y]);
      rhs.push(Y);
    }
    const h = solveLinear8(A, rhs);
    if (!h) throw new Error('单应矩阵求解失败：四角可能共线或退化');
    return [h[0], h[1], h[2], h[3], h[4], h[5], h[6], h[7], 1];
  }

  function solveLinear8(A, b) {
    const n = 8;
    const m = A.map((row, i) => row.concat(b[i]));
    for (let col = 0; col < n; col++) {
      let piv = col;
      for (let r = col + 1; r < n; r++) {
        if (Math.abs(m[r][col]) > Math.abs(m[piv][col])) piv = r;
      }
      if (Math.abs(m[piv][col]) < 1e-12) return null;
      [m[col], m[piv]] = [m[piv], m[col]];
      const pv = m[col][col];
      for (let c = col; c <= n; c++) m[col][c] /= pv;
      for (let r = 0; r < n; r++) {
        if (r === col) continue;
        const factor = m[r][col];
        if (factor === 0) continue;
        for (let c = col; c <= n; c++) m[r][c] -= factor * m[col][c];
      }
    }
    return m.map((row) => row[n]);
  }

  function applyHomography(H, x, y) {
    const w = H[6] * x + H[7] * y + H[8];
    const iw = Math.abs(w) < 1e-12 ? 1e-12 : w;
    return {
      x: (H[0] * x + H[1] * y + H[2]) / iw,
      y: (H[3] * x + H[4] * y + H[5]) / iw,
    };
  }

  function invertHomography(H) {
    const [a, b, c, d, e, f, g, h, i] = H;
    const A = e * i - f * h;
    const B = -(d * i - f * g);
    const C = d * h - e * g;
    const det = a * A + b * B + c * C;
    if (Math.abs(det) < 1e-15) throw new Error('单应矩阵不可逆');
    const inv = [
      A / det, (c * h - b * i) / det, (b * f - c * e) / det,
      B / det, (a * i - c * g) / det, (c * d - a * f) / det,
      C / det, (b * g - a * h) / det, (a * e - b * d) / det,
    ];
    return inv;
  }

  /** 投影机像素域（宽 W、高 H 的图像矩形）→ 墙面毫米四角的单应 */
  function projectorHomography(projector, imageWidth, imageHeight) {
    return homographyFromCorrespondences(
      [
        { x: 0, y: 0 },
        { x: imageWidth, y: 0 },
        { x: imageWidth, y: imageHeight },
        { x: 0, y: imageHeight },
      ],
      projector.corners
    );
  }

  // ---------------------------------------------------------------------------
  // 融合权重
  // ---------------------------------------------------------------------------
  /**
   * 墙面点 x 处两台投影机的权重。
   * 返回 { A, B }，未覆盖时均为 0。
   */
  function weightsAt(x, y, calib) {
    const pa = calib.projectors[0];
    const pb = calib.projectors[1];
    const p = { x, y };
    const inA = pointInConvexQuad(pa.corners, p);
    const inB = pointInConvexQuad(pb.corners, p);
    if (inA && inB) {
      const dA = distanceToQuadBoundary(pa.corners, p);
      const dB = distanceToQuadBoundary(pb.corners, p);
      const s = dA + dB;
      if (s < 1e-9) return { A: 0.5, B: 0.5 };
      return { A: dA / s, B: dB / s };
    }
    if (inA) return { A: 1, B: 0 };
    if (inB) return { A: 0, B: 1 };
    return { A: 0, B: 0 };
  }

  function zoneAt(x, y, calib) {
    const w = weightsAt(x, y, calib);
    const inA = w.A > 0 && w.B === 0;
    const inB = w.B > 0 && w.A === 0;
    if (w.A > 0 && w.B > 0) return 'overlap';
    if (inA) return 'A';
    if (inB) return 'B';
    return 'none';
  }

  // ---------------------------------------------------------------------------
  // 像素采样（坐标域 [0,W]×[0,H]，像素中心位于整数+0.5）
  // ---------------------------------------------------------------------------
  function sampleRGBA(data, w, h, u, v) {
    const fx = clamp(u - 0.5, 0, w - 1);
    const fy = clamp(v - 0.5, 0, h - 1);
    const x0 = Math.floor(fx);
    const y0 = Math.floor(fy);
    const tx = fx - x0;
    const ty = fy - y0;
    const x1 = Math.min(x0 + 1, w - 1);
    const y1 = Math.min(y0 + 1, h - 1);
    const i00 = (y0 * w + x0) * 4;
    const i10 = (y0 * w + x1) * 4;
    const i01 = (y1 * w + x0) * 4;
    const i11 = (y1 * w + x1) * 4;
    const w00 = (1 - tx) * (1 - ty);
    const w10 = tx * (1 - ty);
    const w01 = (1 - tx) * ty;
    const w11 = tx * ty;
    return [
      data[i00] * w00 + data[i10] * w10 + data[i01] * w01 + data[i11] * w11,
      data[i00 + 1] * w00 + data[i10 + 1] * w10 + data[i01 + 1] * w01 + data[i11 + 1] * w11,
      data[i00 + 2] * w00 + data[i10 + 2] * w10 + data[i01 + 2] * w01 + data[i11 + 2] * w11,
      data[i00 + 3] * w00 + data[i10 + 3] * w10 + data[i01 + 3] * w01 + data[i11 + 3] * w11,
    ];
  }

  function muralToPixel(calib, xMm, yMm) {
    const r = calib.artwork.rectMm;
    return {
      mx: ((xMm - r.x) / r.w) * calib.artwork.widthPx,
      my: ((yMm - r.y) / r.h) * calib.artwork.heightPx,
    };
  }

  function sampleMural(mural, mx, my) {
    if (mx < 0 || mx > mural.width || my < 0 || my > mural.height) return null;
    return sampleRGBA(mural.data, mural.width, mural.height, mx, my);
  }

  function luminance(r, g, b) {
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  }

  // ---------------------------------------------------------------------------
  // 内置测试图案（纯 buffer 生成，Node 可测；浏览器直接放进 canvas）
  // ---------------------------------------------------------------------------
  function createBuffer(w, h) {
    return { width: w, height: h, data: new Uint8ClampedArray(w * h * 4) };
  }

  function fillRect(buf, x0, y0, rw, rh, r, g, b, a = 255) {
    const { width: W, height: H, data } = buf;
    const xa = clamp(Math.round(x0), 0, W);
    const ya = clamp(Math.round(y0), 0, H);
    const xb = clamp(Math.round(x0 + rw), 0, W);
    const yb = clamp(Math.round(y0 + rh), 0, H);
    for (let y = ya; y < yb; y++) {
      let i = (y * W + xa) * 4;
      for (let x = xa; x < xb; x++) {
        data[i] = r; data[i + 1] = g; data[i + 2] = b; data[i + 3] = a;
        i += 4;
      }
    }
  }

  function drawThickLine(buf, x1, y1, x2, y2, thick, color) {
    const { width: W, height: H, data } = buf;
    const rad = thick / 2;
    const xa = clamp(Math.floor(Math.min(x1, x2) - rad - 1), 0, W - 1);
    const xb = clamp(Math.ceil(Math.max(x1, x2) + rad + 1), 0, W - 1);
    const ya = clamp(Math.floor(Math.min(y1, y2) - rad - 1), 0, H - 1);
    const yb = clamp(Math.ceil(Math.max(y1, y2) + rad + 1), 0, H - 1);
    const a = { x: x1, y: y1 };
    const b = { x: x2, y: y2 };
    for (let y = ya; y <= yb; y++) {
      for (let x = xa; x <= xb; x++) {
        const d = pointSegmentDistance({ x: x + 0.5, y: y + 0.5 }, a, b);
        if (d <= rad) {
          const i = (y * W + x) * 4;
          data[i] = color[0]; data[i + 1] = color[1]; data[i + 2] = color[2]; data[i + 3] = 255;
        }
      }
    }
  }

  /** 样例：左侧棋盘、右侧十级灰条，外加红色跨区直线/斜线探针与黑色边框 */
  function createSampleMural() {
    const W = 2400;
    const H = 1200;
    const buf = createBuffer(W, H);
    fillRect(buf, 0, 0, W, H, 255, 255, 255);

    // 棋盘区：x ∈ [0,1560)，格 120px → 13 × 10
    const cell = 120;
    const checkerW = 13 * cell;
    for (let j = 0; j < H / cell; j++) {
      for (let i = 0; i < checkerW / cell; i++) {
        if ((i + j) % 2 === 0) fillRect(buf, i * cell, j * cell, cell, cell, 12, 12, 14);
        else fillRect(buf, i * cell, j * cell, cell, cell, 245, 245, 245);
      }
    }

    // 灰条区：x ∈ [1560,2400)，10 条等宽灰阶 0..255
    const bars = 10;
    const barW = (W - checkerW) / bars;
    for (let i = 0; i < bars; i++) {
      const v = Math.round((i * 255) / (bars - 1));
      fillRect(buf, checkerW + i * barW, 0, barW + 1, H, v, v, v);
    }

    // 红色对齐探针：横穿棋盘与灰条的水平线、竖直线、对角线
    const red = [255, 32, 48];
    drawThickLine(buf, 0, 600, W, 600, 7, red);
    drawThickLine(buf, 1200, 0, 1200, H, 7, red);
    drawThickLine(buf, 0, H, W, 0, 6, red);

    // 黑色外边框（便于核对壁画矩形映射）
    const bd = 10;
    fillRect(buf, 0, 0, W, bd, 0, 0, 0);
    fillRect(buf, 0, H - bd, W, bd, 0, 0, 0);
    fillRect(buf, 0, 0, bd, H, 0, 0, 0);
    fillRect(buf, W - bd, 0, bd, H, 0, 0, 0);
    return buf;
  }

  /** 灰梯条：24 级竖条 + 顶部一条连续平滑灰梯，专用于亮度接边检查 */
  function createGrayRampMural() {
    const W = 2400;
    const H = 1200;
    const buf = createBuffer(W, H);
    fillRect(buf, 0, 0, W, H, 128, 128, 128);
    const bars = 24;
    const barW = W / bars;
    for (let i = 0; i < bars; i++) {
      const v = Math.round((i * 255) / (bars - 1));
      fillRect(buf, i * barW, 0, barW + 1, H, v, v, v);
    }
    // 叠加一条平滑 ramp 带（下半部），用于检查渐变是否断层
    for (let x = 0; x < W; x++) {
      const v = Math.round((x / (W - 1)) * 255);
      fillRect(buf, x, H * 0.62, 1, H * 0.38, v, v, v);
    }
    // 探针线
    drawThickLine(buf, 0, 600, W, 600, 6, [255, 32, 48]);
    drawThickLine(buf, 0, H * 0.62, W, H * 0.62, 3, [255, 255, 0]);
    return buf;
  }

  function createFlatGrayMural(value = 128) {
    const buf = createBuffer(2400, 1200);
    fillRect(buf, 0, 0, 2400, 1200, value, value, value);
    return buf;
  }

  // ---------------------------------------------------------------------------
  // 生成单台投影机的输出图（导出 PNG 的源数据）
  // ---------------------------------------------------------------------------
  /**
   * @param mural {width,height,data}
   * @param calib 标定（使用 artwork.rectMm 与两台四角；pid 决定输出分辨率/角）
   * @param pid 'A' | 'B'
   * @param opts.width/height 可选：覆盖输出尺寸（交互预览用低分辨率；导出用原生）
   * @returns {{width,height,data:Uint8ClampedArray}} RGBA，Alpha=权重
   */
  function renderProjectorImage(mural, calib, pid, opts = {}) {
    const p = calib.projectors.find((q) => q.id === pid);
    if (!p) throw new Error(`未知投影机 id: ${pid}`);
    const W = Math.max(1, Math.round(opts.width || p.width));
    const H = Math.max(1, Math.round(opts.height || p.height));
    const Hmat = projectorHomography(p, W, H);
    const out = createBuffer(W, H);
    const data = out.data;

    for (let j = 0; j < H; j++) {
      for (let i = 0; i < W; i++) {
        const u = i + 0.5;
        const v = j + 0.5;
        const wall = applyHomography(Hmat, u, v);
        const weights = weightsAt(wall.x, wall.y, calib);
        const w = clamp(weights[pid] || 0, 0, 1);

        const mp = muralToPixel(calib, wall.x, wall.y);
        const c = sampleMural(mural, mp.mx, mp.my);
        const idx = (j * W + i) * 4;
        if (c) {
          data[idx] = c[0];
          data[idx + 1] = c[1];
          data[idx + 2] = c[2];
        } else {
          // 投影范围超出壁画矩形：该像素输出黑
          data[idx] = 0; data[idx + 1] = 0; data[idx + 2] = 0;
        }
        data[idx + 3] = Math.round(w * 255);
      }
    }
    return out;
  }

  /** 预乘 RGB 版（供不支持 Alpha 的播放器/投影机内置融合使用）：RGB = 原色 × 权重 */
  function premultipliedCopy(img) {
    const out = createBuffer(img.width, img.height);
    const d = img.data;
    const o = out.data;
    for (let i = 0; i < d.length; i += 4) {
      const w = d[i + 3] / 255;
      o[i] = Math.round(d[i] * w);
      o[i + 1] = Math.round(d[i + 1] * w);
      o[i + 2] = Math.round(d[i + 2] * w);
      o[i + 3] = 255;
    }
    return out;
  }

  // ---------------------------------------------------------------------------
  // 墙面合成：与“用导出 PNG 回合成”完全相同的路径
  // ---------------------------------------------------------------------------
  /**
   * 墙面合成：与“用导出 PNG 回合成”完全相同的路径。
   *
   * 每个覆盖墙面像素收集各机导出图经逆单应采样到的 RGBA，以 Alpha
   * （=该机交接权重）为权重做归一化加权平均：
   *     out = Σ C_p·a_p / Σ a_p
   * 归一化保证：单机覆盖区（只有一层、a 即权重）输出原色；重叠区有效
   * 权重和恒为 1，不会因两台机器各自像素栅格/双线性重采样在重叠顶点
   * 附近产生权重和漂移而出现亮斑或暗点。权重的相对过渡形状仍由导出
   * PNG 的 Alpha 场（距离归一化剖面）决定。
   *
   * @param raster {x,y,w,h} 墙面毫米矩形（通常取壁画 rectMm）
   * @param rasterW/rasterH 输出像素尺寸
   * @param projImages 与 calib.projectors 同序的数组：{ pid?, image:{width,height,data} }
   * @param opts.activeIds 仅参与合成的投影机 id（单机预览）；默认全部
   * @returns {{width,height,data,coverage:Uint8Array}}
   *   data 为不透明 RGBA（覆盖区为归一化加权结果；未覆盖区为深墙底色，
   *   由 applyUncoveredMarks 绘制警示斜纹）
   */
  function compositeWall(calib, raster, rasterW, rasterH, projImages, opts = {}) {
    const active = opts.activeIds || calib.projectors.map((p) => p.id);
    const W = rasterW;
    const H = rasterH;
    const out = createBuffer(W, H);
    const coverage = new Uint8Array(W * H);

    const layers = calib.projectors.map((p, k) => {
      const entry = projImages[k];
      if (!entry || !entry.image || !active.includes(p.id)) return null;
      const img = entry.image;
      const Hinv = invertHomography(projectorHomography(p, img.width, img.height));
      return { p, img, Hinv };
    });

    for (let j = 0; j < H; j++) {
      const wy = raster.y + ((j + 0.5) / H) * raster.h;
      for (let i = 0; i < W; i++) {
        const wx = raster.x + ((i + 0.5) / W) * raster.w;
        const pi = j * W + i;
        let cov = 0;
        let ar = 0, ag = 0, ab = 0, waSum = 0;
        for (const layer of layers) {
          if (!layer) continue;
          if (!pointInConvexQuad(layer.p.corners, { x: wx, y: wy })) continue;
          cov++;
          const uv = applyHomography(layer.Hinv, wx, wy);
          const s = sampleRGBA(layer.img.data, layer.img.width, layer.img.height, uv.x, uv.y);
          const wa = s[3] / 255;
          ar += s[0] * wa;
          ag += s[1] * wa;
          ab += s[2] * wa;
          waSum += wa;
        }
        coverage[pi] = cov;
        const idx = pi * 4;
        if (cov > 0 && waSum > 1e-6) {
          out.data[idx] = clamp(Math.round(ar / waSum), 0, 255);
          out.data[idx + 1] = clamp(Math.round(ag / waSum), 0, 255);
          out.data[idx + 2] = clamp(Math.round(ab / waSum), 0, 255);
          out.data[idx + 3] = 255;
        } else if (cov > 0) {
          // 理论上不会发生（覆盖区内 alpha 权重非负）；兜底输出黑色
          out.data[idx] = 0; out.data[idx + 1] = 0; out.data[idx + 2] = 0; out.data[idx + 3] = 255;
        } else {
          // 未覆盖：深灰墙底，警示纹理由 applyUncoveredMarks 叠加
          out.data[idx] = 34;
          out.data[idx + 1] = 39;
          out.data[idx + 2] = 47;
          out.data[idx + 3] = 255;
        }
      }
    }
    if (opts.markUncovered !== false) applyUncoveredMarks(out, coverage);
    return { width: W, height: H, data: out.data, coverage };
  }

  /** 在未覆盖像素上画红/琥珀对角警示斜纹 */
  function applyUncoveredMarks(wall, coverage) {
    const { width: W, height: H, data } = wall;
    for (let j = 0; j < H; j++) {
      for (let i = 0; i < W; i++) {
        if (coverage[j * W + i] !== 0) continue;
        const idx = (j * W + i) * 4;
        const stripe = ((i + j) % 26) < 9;
        if (stripe) {
          // 警示红斜纹叠在墙底上
          data[idx] = Math.round(data[idx] * 0.25 + 214 * 0.75);
          data[idx + 1] = Math.round(data[idx + 1] * 0.25 + 64 * 0.75);
          data[idx + 2] = Math.round(data[idx + 2] * 0.25 + 64 * 0.75);
        } else {
          data[idx] = Math.round(data[idx] * 0.55 + 120 * 0.45);
          data[idx + 1] = Math.round(data[idx + 1] * 0.55 + 46 * 0.45);
          data[idx + 2] = Math.round(data[idx + 2] * 0.55 + 46 * 0.45);
        }
      }
    }
  }

  // ---------------------------------------------------------------------------
  // 校验
  // ---------------------------------------------------------------------------
  function validateProjector(p) {
    const errors = [];
    if (!Number.isFinite(p.width) || !Number.isInteger(p.width) ||
      p.width < LIMITS.MIN_RES || p.width > LIMITS.MAX_RES) {
      errors.push(`输出宽度需为 ${LIMITS.MIN_RES}–${LIMITS.MAX_RES} 的整数（当前 ${p.width}）`);
    }
    if (!Number.isFinite(p.height) || !Number.isInteger(p.height) ||
      p.height < LIMITS.MIN_RES || p.height > LIMITS.MAX_RES) {
      errors.push(`输出高度需为 ${LIMITS.MIN_RES}–${LIMITS.MAX_RES} 的整数（当前 ${p.height}）`);
    }
    const c = p.corners;
    if (!Array.isArray(c) || c.length !== 4 ||
      c.some((q) => !q || !Number.isFinite(q.x) || !Number.isFinite(q.y))) {
      errors.push('四个角坐标必须都是有效毫米数值');
      return { errors, area: 0, minGap: Infinity };
    }
    let minGap = Infinity;
    for (let i = 0; i < 4; i++) {
      for (let j = i + 1; j < 4; j++) minGap = Math.min(minGap, distPt(c[i], c[j]));
    }
    if (minGap < LIMITS.MIN_CORNER_GAP_MM) {
      errors.push(`角点挤在一起：最近两角仅 ${round1(minGap)} mm（下限 ${LIMITS.MIN_CORNER_GAP_MM} mm）`);
    }
    const ev = edgeVectors(c);
    for (let i = 0; i < 4; i++) {
      const len = Math.hypot(ev[i].x, ev[i].y);
      if (len < LIMITS.MIN_EDGE_MM) {
        errors.push(`边 ${CORNER_SHORT[i]}→${CORNER_SHORT[(i + 1) % 4]} 长度 ${round1(len)} mm 过小`);
      }
    }
    const area = signedArea(c);
    if (Math.abs(area) < LIMITS.MIN_AREA_MM2) {
      errors.push(`四边形面积 ${Math.round(Math.abs(area))} mm² 过小（下限 ${LIMITS.MIN_AREA_MM2} mm²）`);
    }
    const sgn = Math.sign(area);
    const turns = ev.map((e, i) => crossVec(e, ev[(i + 1) % 4]));
    const crossed = sgn === 0 || turns.some((t) => Math.sign(t) !== sgn || Math.abs(t) < 1e-9);
    if (crossed) {
      errors.push('四边形交叉/自交或为凹形：请按 左上→右上→右下→左下 的顺序拖成凸四边形');
    }
    return { errors, area: Math.abs(area), minGap, turns };
  }

  function validateCalibration(calib) {
    const per = calib.projectors.map((p) => ({ id: p.id, ...validateProjector(p) }));
    const ok = per.every((v) => v.errors.length === 0);
    const warnings = [];
    let overlapArea = 0;
    let intersection = [];
    if (ok && calib.projectors.length === 2) {
      intersection = intersectionPolygon(calib.projectors[0].corners, calib.projectors[1].corners);
      overlapArea = polygonArea(intersection);
      if (overlapArea < 1) {
        warnings.push('两台投影的覆盖四边形没有有效重叠（或仅边/点接触），重叠带平滑交接不会生效');
      }
    }
    return { ok, per, warnings, overlapArea, intersection };
  }

  /** 在壁画矩形上做网格覆盖统计（返回覆盖率与未覆盖面积） */
  function coverageStats(calib, nx = 320, ny = 160) {
    const r = calib.artwork.rectMm;
    let covered = 0;
    let aOnly = 0, bOnly = 0, both = 0, none = 0;
    for (let j = 0; j < ny; j++) {
      const y = r.y + ((j + 0.5) / ny) * r.h;
      for (let i = 0; i < nx; i++) {
        const x = r.x + ((i + 0.5) / nx) * r.w;
        const z = zoneAt(x, y, calib);
        if (z === 'none') none++;
        else {
          covered++;
          if (z === 'A') aOnly++;
          else if (z === 'B') bOnly++;
          else both++;
        }
      }
    }
    const total = nx * ny;
    const areaMm2 = r.w * r.h;
    return {
      total, covered, none, aOnly, bOnly, both,
      coverageFraction: covered / total,
      uncoveredAreaMm2: (none / total) * areaMm2,
      overlapAreaGridMm2: (both / total) * areaMm2,
    };
  }

  // ---------------------------------------------------------------------------
  // 图像比较 / 剖面
  // ---------------------------------------------------------------------------
  function compareRgba(a, b, w, h) {
    let sum = 0;
    let max = 0;
    let bad = 0;
    const n = w * h;
    for (let i = 0; i < n; i++) {
      const p = i * 4;
      for (let k = 0; k < 3; k++) {
        const d = Math.abs(a.data[p + k] - b.data[p + k]);
        sum += d;
        if (d > max) max = d;
        if (d > 8) bad++;
      }
    }
    return { meanAbs: sum / (n * 3), maxAbs: max, badChannelPct: (bad / (n * 3)) * 100 };
  }

  /** 墙面合成结果 vs 直接采样原壁画（覆盖像素），用于验证几何/权重链路 */
  function compareWallToMural(wall, calib, mural) {
    const r = calib.artwork.rectMm;
    let sum = 0, max = 0, n = 0;
    for (let j = 0; j < wall.height; j++) {
      const yMm = r.y + ((j + 0.5) / wall.height) * r.h;
      for (let i = 0; i < wall.width; i++) {
        const pi = j * wall.width + i;
        if (wall.coverage[pi] === 0) continue;
        const xMm = r.x + ((i + 0.5) / wall.width) * r.w;
        const mp = muralToPixel(calib, xMm, yMm);
        const c = sampleMural(mural, mp.mx, mp.my);
        if (!c) continue;
        const idx = pi * 4;
        const d = Math.abs(luminance(wall.data[idx], wall.data[idx + 1], wall.data[idx + 2]) -
          luminance(c[0], c[1], c[2]));
        sum += d;
        if (d > max) max = d;
        n++;
      }
    }
    return { meanLumDiff: n ? sum / n : null, maxLumDiff: max, samples: n };
  }

  function rowLuminance(wall, row) {
    const out = new Float32Array(wall.width);
    const y = clamp(Math.round(row), 0, wall.height - 1);
    for (let i = 0; i < wall.width; i++) {
      const idx = (y * wall.width + i) * 4;
      out[i] = luminance(wall.data[idx], wall.data[idx + 1], wall.data[idx + 2]);
    }
    return out;
  }

  function muralRowLuminance(mural, calib, yMm, samples) {
    const r = calib.artwork.rectMm;
    const out = new Float32Array(samples);
    for (let i = 0; i < samples; i++) {
      const xMm = r.x + ((i + 0.5) / samples) * r.w;
      const mp = muralToPixel(calib, xMm, yMm);
      const c = sampleMural(mural, mp.mx, mp.my);
      out[i] = c ? luminance(c[0], c[1], c[2]) : NaN;
    }
    return out;
  }

  // ---------------------------------------------------------------------------
  // 标定文件序列化 / 解析
  // ---------------------------------------------------------------------------
  function serializeCalibration(calib, extra = {}) {
    return {
      format: 'dual-projection-wall-calibration',
      version: 1,
      tool: 'projection-blend-studio',
      coreVersion: VERSION,
      savedAt: new Date().toISOString(),
      convention: {
        unit: 'mm',
        xAxis: 'right',
        yAxis: 'down',
        cornerOrder: CORNER_SHORT,
        cornerOrderZh: CORNER_LABELS,
        mapping: 'projector pixel corners (0,0),(W,0),(W,H),(0,H) -> corners[0..3] via homography',
        blend: 'w_p = d_p/(d_A+d_B) inside overlap; w_p = 1 in projector-exclusive area; exported PNG alpha = w_p',
      },
      artwork: {
        widthPx: calib.artwork.widthPx,
        heightPx: calib.artwork.heightPx,
        rectMm: { ...calib.artwork.rectMm },
        lockAspect: calib.artwork.lockAspect !== false,
        sourceName: extra.sourceName || null,
        imageDataUrl: extra.imageDataUrl || null,
      },
      projectors: calib.projectors.map((p) => ({
        id: p.id,
        name: p.name,
        resolution: { width: p.width, height: p.height },
        cornersMm: p.corners.map((c) => ({ x: round1(c.x), y: round1(c.y) })),
      })),
    };
  }

  /** 解析并规范化标定 JSON；返回 { calib, imageDataUrl, sourceName } */
  function parseCalibration(obj) {
    if (!obj || typeof obj !== 'object') throw new Error('标定文件内容不是 JSON 对象');
    if (obj.format !== 'dual-projection-wall-calibration') {
      throw new Error('不是本工具导出的标定文件（format 字段不匹配）');
    }
    const aw = obj.artwork || {};
    const rect = aw.rectMm || {};
    if (![aw.widthPx, aw.heightPx, rect.x, rect.y, rect.w, rect.h].every(Number.isFinite)) {
      throw new Error('标定文件缺少壁画尺寸或墙面矩形（mm）');
    }
    if (rect.w <= 0 || rect.h <= 0 || aw.widthPx <= 0 || aw.heightPx <= 0) {
      throw new Error('壁画/墙面矩形尺寸必须为正数');
    }
    const ps = Array.isArray(obj.projectors) ? obj.projectors : [];
    if (ps.length !== 2) throw new Error('标定文件必须包含两台投影机');
    const calib = {
      artwork: {
        widthPx: aw.widthPx,
        heightPx: aw.heightPx,
        rectMm: { x: rect.x, y: rect.y, w: rect.w, h: rect.h },
        lockAspect: aw.lockAspect !== false,
      },
      projectors: ps.map((p, i) => {
        const res = p.resolution || {};
        const cs = Array.isArray(p.cornersMm) ? p.cornersMm : p.corners;
        if (!Array.isArray(cs) || cs.length !== 4) throw new Error(`投影机 ${p.id || i + 1} 缺少四个角`);
        return {
          id: p.id || ['A', 'B'][i],
          name: p.name || `投影机 ${['A', 'B'][i]}`,
          width: Math.round(res.width || p.width || 1920),
          height: Math.round(res.height || p.height || 1080),
          corners: cs.map((c) => ({ x: Number(c.x), y: Number(c.y) })),
        };
      }),
    };
    if (!calib.projectors.some((p) => p.id === 'A')) calib.projectors[0].id = 'A';
    if (!calib.projectors.some((p) => p.id === 'B')) calib.projectors[1].id = 'B';
    return {
      calib,
      imageDataUrl: aw.imageDataUrl || null,
      sourceName: aw.sourceName || null,
    };
  }

  return {
    VERSION,
    CORNER_LABELS,
    CORNER_SHORT,
    LIMITS,
    SAMPLE_CALIBRATION,
    cloneCalibration,
    // geometry
    clamp, round1, sub, crossVec, distPt, edgeVectors, signedArea, polygonArea,
    pointSegmentDistance, distanceToQuadBoundary, pointInConvexQuad,
    clipConvex, intersectionPolygon,
    // homography
    homographyFromCorrespondences, applyHomography, invertHomography, projectorHomography,
    // weights
    weightsAt, zoneAt,
    // sampling / patterns
    createBuffer, fillRect, drawThickLine, sampleRGBA, sampleMural, muralToPixel, luminance,
    createSampleMural, createGrayRampMural, createFlatGrayMural,
    // pipeline
    renderProjectorImage, premultipliedCopy, compositeWall, applyUncoveredMarks,
    // validation / stats
    validateProjector, validateCalibration, coverageStats,
    // compare / profile
    compareRgba, compareWallToMural, rowLuminance, muralRowLuminance,
    // calibration io
    serializeCalibration, parseCalibration,
  };
});
