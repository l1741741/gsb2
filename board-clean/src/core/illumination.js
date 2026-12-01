// 明暗不匀纠正（平场校正）与「空白依据」置信度分析。
//
// 设计要点（对应需求 2）：
//  - 不是对整图统一减亮度，而是逐像素估计纸张照明场 L(x,y)，
//    用 gain = paperTarget / L 做空间变化的乘性校正，暗角/阴影处增益大、亮处增益≈1。
//  - 照明场以配置中的空白采样区为「依据」：每个采样区给出稳健纸色测量，
//    先拟合全局趋势面，再用距离加权残差插值得到样本场；
//    同时用图像自身的网格高分位背景做局部细化。两者按「到空白样本的支撑度」融合。
//  - 过暗（局部纸色低于阈值）且附近没有空白采样依据的连通区域，
//    输出 warning 与低置信度，交给未确信区域图与报告提示用户补标注。

import { clamp, clamp01, smoothstep } from './raster.js';
import { blurGray, blurRGB } from './filter.js';
import { labelComponents } from './geometry.js';

function percentileSorted(sorted, q) {
  if (sorted.length === 0) return 0;
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  if (lo === hi) return sorted[lo];
  return sorted[lo] * (hi - pos) + sorted[hi] * (pos - lo);
}

/**
 * 从空白采样掩码提取稳健纸色测量。
 * masks: [{ entry, mask: Float32Array(W*H) 二值 }]
 */
export function measureBlankSamples(src, width, height, sampleMasks, proc) {
  const measurements = [];
  for (const { entry, mask } of sampleMasks) {
    const pixels = [];
    let sx = 0;
    let sy = 0;
    for (let p = 0; p < width * height; p += 1) {
      if (mask[p] > 0.5) {
        pixels.push(p);
        sx += p % width;
        sy += (p / width) | 0;
      }
    }
    const n = pixels.length;
    if (n === 0) {
      measurements.push({ id: entry.id, cx: width / 2, cy: height / 2, areaPx: 0, levels: [230, 230, 230], luma: 230, warnings: ['blank-sample-empty'] });
      continue;
    }
    const channels = [[], [], []];
    const lumas = new Float32Array(n);
    for (let k = 0; k < n; k += 1) {
      const p = pixels[k];
      const i = p * 3;
      const r = src.data[i];
      const g = src.data[i + 1];
      const b = src.data[i + 2];
      channels[0].push(r);
      channels[1].push(g);
      channels[2].push(b);
      lumas[k] = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    }
    for (const arr of channels) arr.sort((a, b2) => a - b2);
    const sortedLuma = Array.from(lumas).sort((a, b2) => a - b2);
    // P80 作为纸色：空白区内即使穿过淡线/网格，纸像素仍占多数且最亮。
    const levels = channels.map((arr) => percentileSorted(arr, 0.8));
    const luma = percentileSorted(sortedLuma, 0.8);
    const median = percentileSorted(sortedLuma, 0.5);
    const darkFraction = sortedLuma.filter((v) => v < median - 35).length / n;
    const cx = sx / n;
    const cy = sy / n;
    const areaPx = n;
    const radius = Math.sqrt(areaPx / Math.PI);
    const warnings = [];
    if (n < 24) warnings.push('blank-sample-too-small');
    if (darkFraction > 0.25) warnings.push('blank-sample-contaminated');
    measurements.push({ id: entry.id, cx, cy, areaPx, radius, levels, luma, darkFraction, warnings });
  }
  return measurements;
}

/** 加权最小二乘拟合平面 trend(u,v)=a+b*u+c*v（u=x/W,v=y/H）。样本不足时常数。 */
function fitTrend(measurements) {
  const n = measurements.length;
  if (n === 0) {
    return { coefR: [235, 0, 0], coefG: [235, 0, 0], coefB: [235, 0, 0], constant: true };
  }
  const avgLevel = [0, 0, 0];
  for (const m of measurements) for (let c = 0; c < 3; c += 1) avgLevel[c] += m.levels[c] / n;
  if (n < 3) {
    return { coefR: [avgLevel[0], 0, 0], coefG: [avgLevel[1], 0, 0], coefB: [avgLevel[2], 0, 0], constant: true };
  }
  // 3x3 正规方程（每通道独立，x 设计矩阵相同）
  const XtX = [
    [0, 0, 0],
    [0, 0, 0],
    [0, 0, 0],
  ];
  const Xty = [
    [0, 0, 0],
    [0, 0, 0],
    [0, 0, 0],
  ];
  for (const m of measurements) {
    const row = [1, m.u, m.v];
    for (let i = 0; i < 3; i += 1) {
      for (let j = 0; j < 3; j += 1) XtX[i][j] += row[i] * row[j];
    }
    for (let c = 0; c < 3; c += 1) {
      for (let i = 0; i < 3; i += 1) Xty[c][i] += row[i] * m.levels[c];
    }
  }
  for (let i = 0; i < 3; i += 1) XtX[i][i] += 1e-6; // ridge 防奇异
  const coef = [0, 1, 2].map((c) => solve3(XtX, Xty[c]));
  return { coefR: coef[0], coefG: coef[1], coefB: coef[2], constant: false };
}

function solve3(A, b) {
  const m = A.map((row, i) => [...row, b[i]]);
  for (let col = 0; col < 3; col += 1) {
    let pivot = col;
    for (let r = col + 1; r < 3; r += 1) if (Math.abs(m[r][col]) > Math.abs(m[pivot][col])) pivot = r;
    if (Math.abs(m[pivot][col]) < 1e-12) return [b[0] / 3, 0, 0];
    [m[col], m[pivot]] = [m[pivot], m[col]];
    const div = m[col][col];
    for (let j = col; j < 4; j += 1) m[col][j] /= div;
    for (let r = 0; r < 3; r += 1) {
      if (r === col) continue;
      const factor = m[r][col];
      for (let j = col; j < 4; j += 1) m[r][j] -= factor * m[col][j];
    }
  }
  return [m[0][3], m[1][3], m[2][3]];
}

function trendAt(trend, u, v, c) {
  const coef = c === 0 ? trend.coefR : c === 1 ? trend.coefG : trend.coefB;
  return coef[0] + coef[1] * u + coef[2] * v;
}

/** 样本锚定场：趋势面 + IDW 残差，输出交错 RGB Float32。 */
function buildSampleField(src, width, height, measurements, proc) {
  for (const m of measurements) {
    m.u = m.cx / width;
    m.v = m.cy / height;
  }
  const trend = fitTrend(measurements);
  const field = new Float32Array(width * height * 3);
  const scale = Math.max(20, proc.sampleScale);
  const invScale2 = 1 / (scale * scale);
  for (let y = 0; y < height; y += 1) {
    const v = y / height;
    for (let x = 0; x < width; x += 1) {
      const u = x / width;
      const di = (y * width + x) * 3;
      let den = 0;
      const num = [0, 0, 0];
      for (const m of measurements) {
        const dx = x - m.cx;
        const dy = y - m.cy;
        const d2 = dx * dx + dy * dy;
        const w = 1 / (d2 * invScale2 + 0.5);
        den += w;
        for (let c = 0; c < 3; c += 1) {
          const trendAtSample = trendAt(trend, m.u, m.v, c);
          num[c] += w * (m.levels[c] - trendAtSample);
        }
      }
      if (den === 0) den = 1;
      for (let c = 0; c < 3; c += 1) {
        field[di + c] = trendAt(trend, u, v, c) + num[c] / den;
      }
    }
  }
  // 轻度平滑插值折点（sigma 小，不抹掉样本锚定的大趋势）。
  return blurRGB({ width, height, data: field }, 5).data;
}

/** 图像自身的网格高分位背景场（内容稳健），上采样为全分辨率 RGB。 */
function buildLocalField(src, width, height, proc) {
  const cell = Math.max(8, proc.gridCell);
  const gw = Math.ceil(width / cell);
  const gh = Math.ceil(height / cell);
  const bins = 256;
  const hist = new Uint32Array(gw * gh * 3 * bins);
  const counts = new Uint32Array(gw * gh);
  for (let p = 0; p < width * height; p += 1) {
    const x = p % width;
    const y = (p / width) | 0;
    const gx = Math.min(gw - 1, (x / cell) | 0);
    const gy = Math.min(gh - 1, (y / cell) | 0);
    const gi = gy * gw + gx;
    counts[gi] += 1;
    const i = p * 3;
    for (let c = 0; c < 3; c += 1) {
      const v = clamp(Math.round(src.data[i + c]), 0, 255);
      hist[(gi * 3 + c) * bins + v] += 1;
    }
  }
  const grid = [new Float32Array(gw * gh), new Float32Array(gw * gh), new Float32Array(gw * gh)];
  for (let gy = 0; gy < gh; gy += 1) {
    for (let gx = 0; gx < gw; gx += 1) {
      const gi = gy * gw + gx;
      const need = counts[gi] * 0.85;
      for (let c = 0; c < 3; c += 1) {
        const base = (gi * 3 + c) * bins;
        let acc = 0;
        let value = 255;
        for (let v = 0; v < bins; v += 1) {
          acc += hist[base + v];
          if (acc >= need) { value = v; break; }
        }
        grid[c][gi] = value;
      }
    }
  }
  // 网格上轻度高斯平滑，避免格点跳变。
  const smoothed = grid.map((plane) => blurGray(plane, gw, gh, 1.4));
  const field = new Float32Array(width * height * 3);
  for (let y = 0; y < height; y += 1) {
    const fy = y / cell;
    const gy0 = Math.min(gh - 1, Math.floor(fy));
    const gy1 = Math.min(gh - 1, gy0 + 1);
    const ty = clamp01(fy - gy0);
    for (let x = 0; x < width; x += 1) {
      const fx = x / cell;
      const gx0 = Math.min(gw - 1, Math.floor(fx));
      const gx1 = Math.min(gw - 1, gx0 + 1);
      const tx = clamp01(fx - gx0);
      const di = (y * width + x) * 3;
      for (let c = 0; c < 3; c += 1) {
        const g = smoothed[c];
        const v00 = g[gy0 * gw + gx0];
        const v10 = g[gy0 * gw + gx1];
        const v01 = g[gy1 * gw + gx0];
        const v11 = g[gy1 * gw + gx1];
        const top = v00 * (1 - tx) + v10 * tx;
        const bottom = v01 * (1 - tx) + v11 * tx;
        field[di + c] = top * (1 - ty) + bottom * ty;
      }
    }
  }
  return field;
}

/** 点到形状的距离（形状内部为 0），用于判断像素是否落在空白采样依据范围内。 */
function distanceToShape(shape, x, y) {
  if (shape.shape === 'rect') {
    const dx = Math.max(shape.x - x, 0, x - (shape.x + shape.width));
    const dy = Math.max(shape.y - y, 0, y - (shape.y + shape.height));
    return Math.hypot(dx, dy);
  }
  if (shape.shape === 'ellipse') {
    const nx = (x - shape.cx) / shape.rx;
    const ny = (y - shape.cy) / shape.ry;
    const r = Math.hypot(nx, ny);
    if (r <= 1) return 0;
    return (r - 1) * Math.min(shape.rx, shape.ry);
  }
  // polygon：内部为 0，否则到各边的最短距离
  const pts = shape.points;
  let inside = false;
  let best = Infinity;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const [xi, yi] = pts[i];
    const [xj, yj] = pts[j];
    if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi || 1e-12) + xi) inside = !inside;
    best = Math.min(best, distancePointSegment(x, y, xi, yi, xj, yj));
  }
  return inside ? 0 : best;
}

function distancePointSegment(px, py, x1, y1, x2, y2) {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const lenSq = dx * dx + dy * dy;
  if (lenSq === 0) return Math.hypot(px - x1, py - y1);
  let t = ((px - x1) * dx + (py - y1) * dy) / lenSq;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
}

/** 每个像素到最近空白采样形状的距离（无采样时为 Infinity）。 */
function basisDistancePlane(width, height, sampleEntries) {
  const shapes = sampleEntries.map((s) => s.entry?.shape ?? s.shape).filter(Boolean);
  const dist = new Float32Array(width * height);
  if (shapes.length === 0) {
    dist.fill(Infinity);
    return dist;
  }
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      let best = Infinity;
      for (const shape of shapes) {
        const d = distanceToShape(shape, x + 0.5, y + 0.5);
        if (d < best) best = d;
      }
      dist[y * width + x] = best;
    }
  }
  return dist;
}

/** 给定点找最近采样（id + 距离），用于警告文案。 */
function nearestSampleAt(sampleEntries, x, y) {
  let best = { id: null, d: Infinity };
  for (const s of sampleEntries) {
    const shape = s.entry?.shape ?? s.shape;
    const id = s.entry?.id ?? s.id;
    if (!shape) continue;
    const d = distanceToShape(shape, x, y);
    if (d < best.d) best = { id, d };
  }
  return best;
}

/**
 * 主分析入口。
 * @returns {{gain:Float32Array, field:object, confidence:Float32Array,
 *   basisDistance:Float32Array, sampleStats:Array, warnings:Array}}
 */
export function analyzeIllumination(src, width, height, sampleMasks, proc) {
  const sampleStats = measureBlankSamples(src, width, height, sampleMasks, proc);
  const validSamples = sampleStats.filter((m) => m.areaPx > 0);

  const sampleField = validSamples.length > 0
    ? buildSampleField(src, width, height, validSamples, proc)
    : new Float32Array(width * height * 3).fill(235);
  const localField = buildLocalField(src, width, height, proc);
  const basisDistance = basisDistancePlane(width, height, sampleMasks);

  const field = new Float32Array(width * height * 3);
  const gain = new Float32Array(width * height * 3);
  const confidence = new Float32Array(width * height);
  const darkFlag = new Uint8Array(width * height);
  const warnings = [];

  if (validSamples.length === 0) {
    warnings.push({
      id: 'W0',
      code: 'no-blank-samples',
      severity: 'warning',
      message: '配置中没有任何空白采样区，明暗场只能依靠图像自身估计，校正结果未锚定纸张依据，请用 blankSamples 标注空白处。',
      bbox: { x0: 0, y0: 0, x1: width, y1: height },
    });
  }
  for (const m of sampleStats) {
    for (const w of m.warnings) {
      warnings.push({
        id: `W-sample-${m.id}`,
        code: w,
        severity: 'info',
        sampleId: m.id,
        message: w === 'blank-sample-too-small'
          ? `空白采样区 ${m.id} 面积过小（${m.areaPx} px），纸色测量不稳定，建议扩大。`
          : w === 'blank-sample-contaminated'
            ? `空白采样区 ${m.id} 内暗像素偏多，可能压到了线条/字迹，请确认采样的是空白纸。`
            : `空白采样区 ${m.id} 为空，已忽略。`,
      });
    }
  }

  const darkBand = 20;
  for (let p = 0; p < width * height; p += 1) {
    const di = p * 3;
    const d = basisDistance[p];
    const hasBasis = Number.isFinite(d);
    // 融合权重：样本锚定场只在采样区近邻起权威作用（采样测量是硬依据）；
    // 远离样本时空间明暗细节交给图像自身的高分位背景场，避免单个暗采样的
    // IDW 残差过度扩散、把邻近弱线区域的增益推高到裁切反差。
    const sampleTrustScale = proc.basisRadius * 0.55;
    const wSample = hasBasis ? clamp01(Math.exp(-((d / sampleTrustScale) ** 2))) : 0;

    for (let c = 0; c < 3; c += 1) {
      const fv = wSample * sampleField[di + c] + (1 - wSample) * localField[di + c];
      field[di + c] = fv;
    }

    // 单一中性增益（由融合照明场的亮度决定，三通道同乘）：
    // 只纠正明暗不匀，不改变图章/照片的色彩比例，避免校正引入新色偏/色带。
    const fl = 0.2126 * field[di] + 0.7152 * field[di + 1] + 0.0722 * field[di + 2];
    const gainValue = clamp(proc.paperTarget / Math.max(fl, 1), proc.minGain, proc.maxGain);
    gain[di] = gainValue;
    gain[di + 1] = gainValue;
    gain[di + 2] = gainValue;

    // 局部纸色背景亮度（高分位网格场），比融合场更能反映阴影/污渍本身。
    const localL = 0.2126 * localField[di] + 0.7152 * localField[di + 1] + 0.0722 * localField[di + 2];

    // 暗度风险：localL 低于 darkPaperLevel 越多越可疑（反向 smoothstep）。
    const darkRisk = smoothstep(proc.darkPaperLevel + darkBand, proc.darkPaperLevel - darkBand, localL);
    const rawGainL = proc.paperTarget / Math.max(fl, 1);
    const gainRisk = smoothstep(proc.maxGain * 0.75, proc.maxGain, rawGainL);

    // 「过暗且缺少空白依据」硬判定：局部纸色暗 + 附近没有采样区。
    const unsupportedDark = localL < proc.darkPaperLevel && (!hasBasis || d > proc.basisRadius);
    if (unsupportedDark) darkFlag[p] = 1;

    // 置信度：默认高基线（整条校正链始终产出结果）；暗度惩罚按有无采样依据加权，
    // 极端增益轻度惩罚；命中无依据暗区的像素压到低置信核心。
    const noBasis = hasBasis
      ? clamp01((d - proc.basisRadius * 0.6) / (proc.basisRadius * 1.2))
      : 1;
    let conf = 0.98
      - 0.55 * darkRisk * (0.35 + 0.65 * noBasis)
      - 0.2 * gainRisk;
    if (unsupportedDark) conf = Math.min(conf, 0.22);
    confidence[p] = clamp01(conf);
  }

  // 连通域聚成提示框（最小面积过滤噪点）。
  const components = labelComponents(darkFlag, width, height, { minArea: Math.max(200, (width * height) / 4000) });
  components.sort((a, b2) => b2.area - a.area);
  components.slice(0, 12).forEach((comp, idx) => {
    let sumL = 0;
    let nearest = Infinity;
    let nearestId = null;
    let count = 0;
    for (let y = comp.bbox.y0; y < comp.bbox.y1; y += 1) {
      for (let x = comp.bbox.x0; x < comp.bbox.x1; x += 1) {
        const p = y * width + x;
        if (!darkFlag[p]) continue;
        const di = p * 3;
        sumL += 0.2126 * localField[di] + 0.7152 * localField[di + 1] + 0.0722 * localField[di + 2];
        count += 1;
        if (basisDistance[p] < nearest) {
          nearest = basisDistance[p];
          const near = nearestSampleAt(sampleMasks, x + 0.5, y + 0.5);
          nearestId = near.id;
          nearest = near.d;
        }
      }
    }
    const meanL = count ? sumL / count : 0;
    warnings.push({
      id: `W${idx + 1}`,
      code: 'dark-without-blank-reference',
      severity: 'warning',
      message: `区域 ${idx + 1} 局部纸色偏暗（估计亮度约 ${Math.round(meanL)}）且距空白采样区 ${nearestId ?? '—'} 约 ${Number.isFinite(nearest) ? Math.round(nearest) : '—'}px，缺少明暗纠正依据；请在该暗区补一个空白采样，或确认该处为有意保留的深色内容。`,
      bbox: comp.bbox,
      areaPx: comp.area,
      meanPaperLuma: Math.round(meanL),
      nearestSampleId: nearestId,
      nearestSampleDistance: Number.isFinite(nearest) ? Math.round(nearest) : null,
    });
  });

  return {
    gain,
    field: { rgb: field, sample: sampleField, local: localField },
    confidence,
    basisDistance,
    sampleStats: sampleStats.map((m) => ({
      id: m.id,
      cx: Math.round(m.cx * 10) / 10,
      cy: Math.round(m.cy * 10) / 10,
      areaPx: m.areaPx,
      paperLevel: m.levels.map((v) => Math.round(v)),
      luma: Math.round(m.luma),
      warnings: m.warnings,
    })),
    warnings,
  };
}
