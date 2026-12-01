// 核心恢复逻辑：
//   观测模型  C_i = αF + (1-α)B_i   （工作空间内，mode 决定 srgb 还是 linear）
//   两底相减  (C1-B1) - (C2-B2) = α(B2-B1)
//   ⇒ 每通道 α_c = ((C1-B1)-(C2-B2)) / (B2-B1)
//   再由 m_c = C1-B1 = α(F-B1) 反推直色 F。
// 绝不把叠图值 C 直接当作原色 F（α<1 时二者相差 (1-α)B 项）。

import {
  srgbToLinear, linearToSrgb, rgbToWork, compositeRgb, workToByte,
} from './color.js';
import { clamp, labelComponents, nearestSourceFill, componentStats } from './mathutil.js';

// 置信度原因位标记
export const REASON = {
  NONE: 0,
  NO_INFO: 1,        // 两底在该像素无有效通道差异，α 不可观测
  ALPHA_RANGE: 2,    // 通道 α 估计显著越界（>2σ），两份输入互相矛盾
  ALPHA_DISAGREE: 4, // 多通道 α 估计分歧过大
  RESIDUAL: 8,       // 反解结果复合回去与输入偏差超阈
  GAMUT_CLIP: 16,    // 原色被裁剪进 [0,1] 色域
  LOW_ALPHA_FILL: 32,// 全透明/近透明像素，RGB 取自邻近稳定区域
};

export const CONFIDENCE = { HIGH: 0, MEDIUM: 1, LOW: 2 };
export const CONFIDENCE_NAME = ['high', 'medium', 'low'];

export const DEFAULT_OPTIONS = {
  mode: 'srgb',            // 'srgb'（编码值复合）或 'linear'（线性光复合）
  noiseLsb: 0.5,           // 假定单像素单通道测量噪声标准差（LSB），量化+轻微压色
  sepFloorLsb: 3,          // 底色可辨识下限（编码 LSB），低于它的通道不参与反解
  disagreeAlpha: 0.05,     // 通道 α 分歧绝对阈值
  rangeSigma: 2,           // α 越界判定的 σ 倍数
  residualLsb: 2,          // 复合残差告警阈值（编码 LSB，端到端）
  epsZero: 1 / 255,        // α ≤ 此值强制归零（全透明），RGB 规范为 0
  epsStable: 0.02,         // α < 此值且低置信/裁色时，RGB 回退邻近稳定色（约 5/255）
  epsFringe: 0.06,         // α < 此值统称近透明边缘区（监测口径，约 15/255）
  premultSigmaFill: 0.005, // 近透明区 α·σF 超此值（预期 premult 误差）时回退邻近稳定色
  sigmaWarnAlpha: 0.05,    // σ_α 超过它降为 medium
  sigmaBadAlpha: 0.15,     // σ_α 超过它降为 low
  allowIndistinct: false,  // 底色不可区分时默认硬停止，此开关放行（结果无意义）
};

export class IndistinctBackgroundError extends Error {
  constructor(message) {
    super(message);
    this.name = 'IndistinctBackgroundError';
  }
}

/** 编码字节在工作空间中的等效噪声标准差 */
function workSigma(encByte, mode, noiseLsb) {
  const s = noiseLsb / 255;
  if (mode !== 'linear') return s;
  const lo = clamp((encByte - noiseLsb) / 255, 0, 1);
  const hi = clamp((encByte + noiseLsb) / 255, 0, 1);
  return Math.max(1e-9, (srgbToLinear(hi) - srgbToLinear(lo)) / 2);
}

function workValue(encByte, mode) {
  const v = encByte / 255;
  return mode === 'linear' ? srgbToLinear(v) : v;
}

/**
 * 反解主入口。
 * @param {Uint8Array} img1/img2 RGBA8 合成图（已对齐、同尺寸；alpha 通道若存在会先压平到底色）
 * @param {number[]} bg1Rgb/bg2Rgb 0..255 已知底色
 */
export function recover(img1, img2, width, height, bg1Rgb, bg2Rgb, opts = {}) {
  const o = { ...DEFAULT_OPTIONS, ...opts };
  if (o.mode !== 'srgb' && o.mode !== 'linear') {
    throw new Error(`未知 mode=${o.mode}，仅支持 srgb | linear`);
  }
  const n = width * height;
  if (img1.length !== n * 4 || img2.length !== n * 4) {
    throw new Error('recover: 输入像素缓冲尺寸不匹配');
  }

  const bg1Enc = bg1Rgb.slice();
  const bg2Enc = bg2Rgb.slice();
  const bg1 = rgbToWork(bg1Enc, o.mode);
  const bg2 = rgbToWork(bg2Enc, o.mode);

  // 全局可辨识门：底色在编码空间的通道差。底色是均匀已知量，此门对全图一致。
  const sepEnc = [0, 1, 2].map((c) => Math.abs(bg1Enc[c] - bg2Enc[c]));
  const informativeCh = sepEnc.map((d) => d >= o.sepFloorLsb);
  const maxSep = Math.max(...sepEnc);
  if (maxSep < o.sepFloorLsb && !o.allowIndistinct) {
    throw new IndistinctBackgroundError(
      `两张底图在所有通道上的差异仅 ${maxSep.toFixed(2)} LSB（阈值 ${o.sepFloorLsb}），`
      + '两种背景条件无法区分，α 不可观测，已停止。'
      + '如确认要继续（输出不具备物理意义），请显式加 --allow-indistinct。',
    );
  }

  // 若输入自带 alpha（理论上合成图应为不透明），先压平到各自已知底色并计数
  let flattenedAlpha = 0;
  const obs1 = new Uint8Array(n * 3);
  const obs2 = new Uint8Array(n * 3);
  for (let i = 0; i < n; i++) {
    for (let c = 0; c < 3; c++) {
      obs1[i * 3 + c] = img1[i * 4 + c];
      obs2[i * 3 + c] = img2[i * 4 + c];
    }
    if (img1[i * 4 + 3] < 255 || img2[i * 4 + 3] < 255) {
      flattenedAlpha++;
      const flattenOne = (img, bgEnc, obs) => {
        const a = img[i * 4 + 3] / 255;
        for (let c = 0; c < 3; c++) {
          const fv = img[i * 4 + c] / 255;
          const bv = bgEnc[c] / 255;
          const merged = o.mode === 'linear'
            ? linearToSrgb(a * srgbToLinear(fv) + (1 - a) * srgbToLinear(bv))
            : a * fv + (1 - a) * bv;
          obs[i * 3 + c] = workToByte(merged, o.mode);
        }
      };
      flattenOne(img1, bg1Enc, obs1);
      flattenOne(img2, bg2Enc, obs2);
    }
  }

  const alphaF = new Float64Array(n);
  const fRgb = new Float64Array(n * 3);
  const sigmaAlpha = new Float64Array(n);
  const sigmaF = new Float64Array(n);
  const reasons = new Uint8Array(n);
  const confidence = new Uint8Array(n).fill(CONFIDENCE.HIGH);

  for (let i = 0; i < n; i++) {
    let wSum = 0, waSum = 0;
    const aCh = [NaN, NaN, NaN];
    const sigCh = [0, 0, 0];
    let informativeCount = 0;

    for (let c = 0; c < 3; c++) {
      if (!informativeCh[c]) continue;
      informativeCount++;
      const c1 = workValue(obs1[i * 3 + c], o.mode);
      const c2 = workValue(obs2[i * 3 + c], o.mode);
      const s1 = workSigma(obs1[i * 3 + c], o.mode, o.noiseLsb);
      const s2 = workSigma(obs2[i * 3 + c], o.mode, o.noiseLsb);
      const dBg = bg2[c] - bg1[c];
      const dObs = (c1 - bg1[c]) - (c2 - bg2[c]);
      const a = dObs / dBg;
      const sA = Math.sqrt(s1 * s1 + s2 * s2) / Math.abs(dBg);
      const w = 1 / (sA * sA);
      aCh[c] = a;
      sigCh[c] = sA;
      wSum += w;
      waSum += w * a;
    }

    if (informativeCount === 0) {
      reasons[i] |= REASON.NO_INFO;
      confidence[i] = CONFIDENCE.LOW;
      sigmaAlpha[i] = 1;
      alphaF[i] = 0; // 交给稳色填充
      continue;
    }

    const alpha = clamp(waSum / wSum, 0, 1);
    const sAlpha = Math.sqrt(1 / wSum);
    alphaF[i] = alpha;
    sigmaAlpha[i] = sAlpha;

    // 矛盾 1：单通道 α 显著越界
    for (let c = 0; c < 3; c++) {
      if (!informativeCh[c]) continue;
      if (aCh[c] < -o.rangeSigma * sigCh[c] || aCh[c] > 1 + o.rangeSigma * sigCh[c]) {
        reasons[i] |= REASON.ALPHA_RANGE;
      }
    }
    // 矛盾 2：通道间 α 分歧
    if (informativeCount >= 2) {
      const vals = aCh.filter((v) => !Number.isNaN(v));
      const spread = Math.max(...vals) - Math.min(...vals);
      if (spread > Math.max(3 * sAlpha, o.disagreeAlpha)) {
        reasons[i] |= REASON.ALPHA_DISAGREE;
      }
    }

    // 反推直色 F：对信息通道用两份观测做加权最小二乘
    //   最小化 Σ w_k (m_k - α(F-B1))²，m_k = C_k-B_k，
    //   避免只用单观测 m1/α 在小 α 处放大噪声；非信息通道退回双观测均值。
    let clipped = false;
    let sigmaFSqSum = 0;
    for (let c = 0; c < 3; c++) {
      let f;
      if (alpha <= o.epsZero) {
        f = 0; // 占位，稳色阶段统一填充
      } else if (informativeCh[c]) {
        const c1v = workValue(obs1[i * 3 + c], o.mode);
        const c2v = workValue(obs2[i * 3 + c], o.mode);
        const s1v = workSigma(obs1[i * 3 + c], o.mode, o.noiseLsb);
        const s2v = workSigma(obs2[i * 3 + c], o.mode, o.noiseLsb);
        const m1 = c1v - bg1[c];
        const m2 = c2v - bg2[c];
        const w1 = 1 / (s1v * s1v);
        const w2 = 1 / (s2v * s2v);
        // 注意 m1、m2 相差已知底色项 α(B1-B2)，必须各自还原成 F 再加权
        const f1 = bg1[c] + m1 / alpha;
        const f2 = bg2[c] + m2 / alpha;
        f = (w1 * f1 + w2 * f2) / (w1 + w2);
        // 加权均值的方差：f1、f2 的方差各为 (s/α)²
        sigmaFSqSum += 1 / ((alpha * alpha) * (w1 + w2));
        if (f < 0 || f > 1) clipped = true;
        f = clamp(f, 0, 1);
      } else {
        const v1 = workValue(obs1[i * 3 + c], o.mode) - bg1[c];
        const v2 = workValue(obs2[i * 3 + c], o.mode) - bg2[c];
        const s1v = workSigma(obs1[i * 3 + c], o.mode, o.noiseLsb);
        const s2v = workSigma(obs2[i * 3 + c], o.mode, o.noiseLsb);
        const m = (v1 + v2) / 2;
        f = bg1[c] + m / alpha;
        sigmaFSqSum += (s1v * s1v + s2v * s2v) / (4 * alpha * alpha);
        if (f < 0 || f > 1) clipped = true;
        f = clamp(f, 0, 1);
      }
      fRgb[i * 3 + c] = f;
    }
    if (clipped) reasons[i] |= REASON.GAMUT_CLIP;
    sigmaF[i] = Math.sqrt(sigmaFSqSum / 3);

    // 端到端残差：用反解结果复合回两底，编码回 8-bit 与输入逐字节比
    let maxRes = 0;
    for (const [bg, obs] of [[bg1, obs1], [bg2, obs2]]) {
      const pred = compositeRgb([fRgb[i * 3], fRgb[i * 3 + 1], fRgb[i * 3 + 2]], alpha, bg);
      for (let c = 0; c < 3; c++) {
        maxRes = Math.max(maxRes, Math.abs(workToByte(pred[c], o.mode) - obs[i * 3 + c]));
      }
    }
    if (maxRes > o.residualLsb) reasons[i] |= REASON.RESIDUAL;

    // 置信度分级
    const hard = REASON.NO_INFO | REASON.ALPHA_RANGE | REASON.ALPHA_DISAGREE | REASON.RESIDUAL;
    if (reasons[i] & hard || sAlpha > o.sigmaBadAlpha) {
      confidence[i] = CONFIDENCE.LOW;
    } else if ((reasons[i] & REASON.GAMUT_CLIP) || sAlpha > o.sigmaWarnAlpha) {
      confidence[i] = CONFIDENCE.MEDIUM;
    }
  }

  stabilizeEdges(alphaF, fRgb, sigmaF, confidence, reasons, width, height, o);

  // 输出字节
  const outRgba = new Uint8Array(n * 4);
  for (let i = 0; i < n; i++) {
    for (let c = 0; c < 3; c++) {
      outRgba[i * 4 + c] = workToByte(fRgb[i * 3 + c], o.mode);
    }
    outRgba[i * 4 + 3] = Math.round(clamp(alphaF[i], 0, 1) * 255);
  }

  return {
    width, height, options: o,
    bg1Enc, bg2Enc, bg1Work: bg1, bg2Work: bg2,
    sepEnc, informativeCh, maxSep,
    alphaF, fRgb, sigmaAlpha, sigmaF, reasons, confidence,
    outRgba, flattenedAlpha,
  };
}

/**
 * 近透明/全透明稳色（两级）：
 *  1) α ≤ epsZero：强制归零，RGB 规范为 0 —— premultiplied 恒为 0，不可能冒彩边；
 *  2) 近透明区（α < epsFringe）像素，当自身直色估计不可靠时回退最近稳定连通域均值色。
 *     不可靠判据满足任一：低置信、色域裁剪、或预期 premult 误差 α·σF 超阈
 *     （小 α 处 m/α 噪声放大是彩边根因；干净输入 σF 很小不会触发）。
 */
function stabilizeEdges(alphaF, fRgb, sigmaF, confidence, reasons, width, height, o) {
  const n = width * height;
  const needFill = new Uint8Array(n);
  const sourceMask = new Uint8Array(n);

  for (let i = 0; i < n; i++) {
    if (alphaF[i] <= o.epsZero) {
      alphaF[i] = 0;
      reasons[i] |= REASON.LOW_ALPHA_FILL;
      needFill[i] = 1;
    } else if (alphaF[i] < o.epsStable
      && (confidence[i] === CONFIDENCE.LOW
        || (reasons[i] & REASON.GAMUT_CLIP)
        || alphaF[i] * sigmaF[i] > o.premultSigmaFill)) {
      // 仅当 α 小到直色在原理上不可观测时才回退；α 稍大的边缘保留自身（可能裁剪过的）估计
      reasons[i] |= REASON.LOW_ALPHA_FILL;
      needFill[i] = 1;
    }
  }

  // 源 = 任何不需要填充的像素（含 α 很小但自身估计未失效的边缘像素），
  // 保证被填充区包围的孤岛也能在 1-2px 距离内借到颜色
  for (let i = 0; i < n; i++) {
    if (!needFill[i]) sourceMask[i] = 1;
  }
  const { labels, count } = labelComponents(sourceMask, width, height);
  // 每个稳定连通域的工作空间平均色
  const compR = new Float64Array(count + 1);
  const compG = new Float64Array(count + 1);
  const compB = new Float64Array(count + 1);
  const compCnt = new Float64Array(count + 1);
  for (let i = 0; i < n; i++) {
    const l = labels[i];
    if (l === 0) continue;
    compR[l] += fRgb[i * 3];
    compG[l] += fRgb[i * 3 + 1];
    compB[l] += fRgb[i * 3 + 2];
    compCnt[l]++;
  }
  for (let l = 1; l <= count; l++) {
    compR[l] /= compCnt[l];
    compG[l] /= compCnt[l];
    compB[l] /= compCnt[l];
  }

  const assigned = nearestSourceFill(needFill, labels, width, height);
  let unfilled = 0;
  for (let i = 0; i < n; i++) {
    if (!needFill[i]) continue;
    const l = assigned[i] - 1; // 抵消 nearestSourceFill 的 +1 偏移；-1 表示无源可达
    if (l >= 0) {
      fRgb[i * 3] = compR[l];
      fRgb[i * 3 + 1] = compG[l];
      fRgb[i * 3 + 2] = compB[l];
    } else if (alphaF[i] === 0) {
      // 全透明：规范为黑色透明，premultiplied 恒为 0，不可能冒彩边
      fRgb[i * 3] = fRgb[i * 3 + 1] = fRgb[i * 3 + 2] = 0;
      unfilled++;
    } else {
      // α>0 但被填充区包围、BFS 不可达：扩张窗口找最近稳定像素，距离加权取色
      const c = localWeightedColor(i, sourceMask, fRgb, width, height);
      if (c) {
        fRgb[i * 3] = c[0];
        fRgb[i * 3 + 1] = c[1];
        fRgb[i * 3 + 2] = c[2];
      } else {
        fRgb[i * 3] = fRgb[i * 3 + 1] = fRgb[i * 3 + 2] = 0;
        unfilled++;
      }
    }
  }
  return { filledComponents: count, unfilled };
}

/** 扩张方窗（最大 11px）内稳定像素的反距离加权平均色；无稳定像素返回 null */
function localWeightedColor(idx, sourceMask, fRgb, width, height) {
  const cx = idx % width, cy = (idx / width) | 0;
  let wr = 0, wg = 0, wb = 0, wsum = 0;
  for (let radius = 1; radius <= 11; radius++) {
    for (let dy = -radius; dy <= radius; dy++) {
      const y = cy + dy;
      if (y < 0 || y >= height) continue;
      for (let dx = -radius; dx <= radius; dx++) {
        if (Math.max(Math.abs(dx), Math.abs(dy)) !== radius) continue; // 只看本圈
        const x = cx + dx;
        if (x < 0 || x >= width) continue;
        const j = y * width + x;
        if (!sourceMask[j]) continue;
        const d = Math.hypot(dx, dy);
        const w = 1 / (d * d);
        wr += w * fRgb[j * 3];
        wg += w * fRgb[j * 3 + 1];
        wb += w * fRgb[j * 3 + 2];
        wsum += w;
      }
    }
    if (wsum > 0) break; // 最近一圈已有稳定像素，不再外扩
  }
  return wsum > 0 ? [wr / wsum, wg / wsum, wb / wsum] : null;
}

// ------------------------------------------------------------ 复合回检与误差图
const HEAT_RAMP = [
  [0.0, [16, 32, 128]],    // 深蓝：无误差
  [0.25, [40, 180, 200]],  // 青
  [0.55, [240, 230, 60]],  // 黄
  [0.8, [245, 130, 40]],   // 橙
  [1.0, [230, 30, 30]],    // 红：大误差
];

function heatColor(t) {
  const x = clamp(t, 0, 1);
  for (let k = 0; k < HEAT_RAMP.length - 1; k++) {
    const [t0, c0] = HEAT_RAMP[k];
    const [t1, c1] = HEAT_RAMP[k + 1];
    if (x <= t1) {
      const u = (x - t0) / (t1 - t0);
      return [0, 1, 2].map((c) => Math.round(c0[c] + (c1[c] - c0[c]) * u));
    }
  }
  return HEAT_RAMP[HEAT_RAMP.length - 1][1].slice();
}

/**
 * 用恢复结果（浮点直色+α）重新复合到两张底图，返回字节级误差与定位统计。
 */
export function recomposeAndMeasure(rec, obs1, obs2, opts = {}) {
  const o = { amplify: 8, errorLsb: 2, topN: 20, ...opts };
  const { width, height, alphaF, fRgb } = rec;
  const n = width * height;
  const comp1 = new Uint8Array(n * 3);
  const comp2 = new Uint8Array(n * 3);
  const err1 = new Int16Array(n * 3);
  const err2 = new Int16Array(n * 3);
  const heat1 = new Uint8Array(n * 4);
  const heat2 = new Uint8Array(n * 4);
  const errMask = new Uint8Array(n);

  let sumSq = 0, maxAbs = 0, overCount = 0, values = 0;
  const perChMax = [0, 0, 0];
  const perChSq = [0, 0, 0];
  const worst = [];

  for (let i = 0; i < n; i++) {
    const f = [fRgb[i * 3], fRgb[i * 3 + 1], fRgb[i * 3 + 2]];
    const a = alphaF[i];
    const p1 = compositeRgb(f, a, rec.bg1Work);
    const p2 = compositeRgb(f, a, rec.bg2Work);
    let pixelMax = 0;
    for (let c = 0; c < 3; c++) {
      const b1 = workToByte(p1[c], rec.options.mode);
      const b2 = workToByte(p2[c], rec.options.mode);
      comp1[i * 3 + c] = b1;
      comp2[i * 3 + c] = b2;
      const e1 = b1 - obs1[i * 4 + c];
      const e2 = b2 - obs2[i * 4 + c];
      err1[i * 3 + c] = e1;
      err2[i * 3 + c] = e2;
      for (const e of [e1, e2]) {
        const ae = Math.abs(e);
        sumSq += e * e;
        perChSq[c] += e * e;
        values++;
        if (ae > maxAbs) maxAbs = ae;
        if (ae > perChMax[c]) perChMax[c] = ae;
        if (ae > pixelMax) pixelMax = ae;
        if (ae > o.errorLsb) overCount++;
      }
    }
    if (pixelMax > o.errorLsb) errMask[i] = 1;
    worst.push({ idx: i, x: i % width, y: (i / width) | 0, maxAbs: pixelMax });

    for (const [err, heat] of [[err1, heat1], [err2, heat2]]) {
      const localMax = Math.max(
        Math.abs(err[i * 3]), Math.abs(err[i * 3 + 1]), Math.abs(err[i * 3 + 2]),
      );
      const col = heatColor(localMax / (o.errorLsb * 2) * (o.amplify / 4));
      for (let c = 0; c < 3; c++) heat[i * 4 + c] = col[c];
      heat[i * 4 + 3] = 255;
    }
  }

  worst.sort((a, b) => b.maxAbs - a.maxAbs || a.idx - b.idx);
  const { labels, count } = labelComponents(errMask, width, height);
  const regions = componentStats(labels, count, width, height)
    .slice(0, o.topN)
    .map((s) => ({
      pixels: s.count,
      bbox: { x: s.minX, y: s.minY, w: s.maxX - s.minX + 1, h: s.maxY - s.minY + 1 },
      centroid: {
        x: Math.round((s.minX + s.maxX) / 2),
        y: Math.round((s.minY + s.maxY) / 2),
      },
    }));

  return {
    comp1, comp2, err1, err2, heat1, heat2,
    stats: {
      rmsLsb: Math.sqrt(sumSq / values),
      maxAbsLsb: maxAbs,
      perChannelRmsLsb: perChSq.map((s) => Math.sqrt(s / (n * 2))),
      perChannelMaxLsb: perChMax,
      samplesOverThreshold: overCount,
      errorThresholdLsb: o.errorLsb,
      errorPixelCount: errMask.reduce((a, b) => a + b, 0),
      errorRegions: regions,
      worstPixels: worst.slice(0, o.topN),
    },
  };
}

/** 置信度可视化 RGB：high 绿 / medium 黄 / low 红，外加 α 轮廓提示 */
export function confidenceMapRgb(rec) {
  const { width, height, confidence, alphaF } = rec;
  const n = width * height;
  const out = new Uint8Array(n * 4);
  const colors = [
    [40, 180, 70],
    [240, 200, 40],
    [230, 45, 45],
  ];
  for (let i = 0; i < n; i++) {
    const col = colors[confidence[i]];
    for (let c = 0; c < 3; c++) out[i * 4 + c] = col[c];
    out[i * 4 + 3] = 255;
    if (alphaF[i] === 0) {
      // 全透明区压暗，便于与实际内容区分
      for (let c = 0; c < 3; c++) out[i * 4 + c] = Math.round(out[i * 4 + c] * 0.25);
    }
  }
  return out;
}

/** σ_α 不确定度灰度图（0..255 截断到 σ=0.25） */
export function uncertaintyMapRgb(rec) {
  const { width, height, sigmaAlpha } = rec;
  const n = width * height;
  const out = new Uint8Array(n * 4);
  for (let i = 0; i < n; i++) {
    const v = Math.round(clamp(sigmaAlpha[i] / 0.25, 0, 1) * 255);
    for (let c = 0; c < 3; c++) out[i * 4 + c] = v;
    out[i * 4 + 3] = 255;
  }
  return out;
}

/** 汇总原因位与置信度计数，供 JSON 报告 */
export function summarizeReasons(rec) {
  const counts = Object.fromEntries(Object.entries(REASON).map(([k]) => [k, 0]));
  const confCounts = [0, 0, 0];
  for (let i = 0; i < rec.reasons.length; i++) {
    confCounts[rec.confidence[i]]++;
    for (const [name, bit] of Object.entries(REASON)) {
      if (bit !== 0 && (rec.reasons[i] & bit)) counts[name]++;
    }
  }
  return {
    reasonPixelCounts: counts,
    confidencePixelCounts: {
      high: confCounts[0], medium: confCounts[1], low: confCounts[2],
    },
  };
}
