// 保护区域掩码构建与清稿分层合成。
//
// 重叠规则（与 config.js 的排序一致，详见 README）：
//  1. 每个保护区先光栅化为二值形状掩码，再按自身 feather（缺省用全局值）高斯羽化；
//  2. 清稿底色是全局灰度清稿层（纸白 + 墨线 + 全局淡线保留）；
//  3. 保护区按 paintOrder（priority 升序、同优先级 id 字典序）逐层 source-over 叠绘，
//     高优先级区域后画、位于上层；stamp 的彩色印泥层还会乘上色度显著性 alpha，
//     因此图章压在照片上时红印泥仍在最上层；
//  4. 所有混合在 Float32 中按羽化 alpha 完成，边界是连续过渡，不产生硬切色带。

import { rasterizeShape, featherMask } from './geometry.js';
import { renderGrayClean, stampInkAlpha } from './tone.js';

const KIND_CODE_PREFIX = { stamp: 'S', photo: 'P', pencil: 'L', line: 'L', region: 'R' };

export function assignCodes(cfg) {
  const counters = {};
  const regionCodes = new Map();
  for (const region of cfg.regions) {
    const prefix = KIND_CODE_PREFIX[region.kind] ?? 'R';
    // 优先沿用 id 中的数字后缀（如 stamp-2 → S2、b4 → B4），
    // 使配置删改后地图编号与 report/配置中的 id 仍能对应。
    const suffixMatch = String(region.id).match(/(\d+)\s*$/);
    if (suffixMatch) {
      regionCodes.set(region.id, `${prefix}${Number(suffixMatch[1])}`);
    } else {
      counters[prefix] = (counters[prefix] ?? 0) + 1;
      regionCodes.set(region.id, `${prefix}${counters[prefix]}`);
    }
  }
  const sampleCodes = new Map();
  cfg.samples.forEach((sample, i) => {
    const m = String(sample.id).match(/(\d+)\s*$/);
    sampleCodes.set(sample.id, m ? `B${Number(m[1])}` : `B${i + 1}`);
  });
  return { regionCodes, sampleCodes };
}

/** 光栅化全部区域/采样形状并生成羽化软掩码。 */
export function buildMaskSet(cfg, width, height) {
  const { regionCodes, sampleCodes } = assignCodes(cfg);
  const regions = cfg.regions.map((entry) => {
    const binary = rasterizeShape(entry.shape, width, height);
    const feather = entry.featherOverride ?? cfg.globalFeather;
    const soft = featherMask(binary, width, height, feather);
    return { entry, code: regionCodes.get(entry.id), binary, soft, feather };
  });
  const samples = cfg.samples.map((entry, i) => {
    const binary = rasterizeShape(entry.shape, width, height);
    const soft = featherMask(binary, width, height, entry.feather ?? 0);
    return { entry, code: sampleCodes.get(entry.id) ?? `B${i + 1}`, binary, soft };
  });
  return { regions, samples, regionCodes, sampleCodes };
}

export function compositeOver(clean, layer, alphaPlane, width, height) {
  const cd = clean.data;
  const ld = layer.data;
  for (let p = 0; p < width * height; p += 1) {
    const a = alphaPlane[p];
    if (a <= 0) continue;
    const i = p * 3;
    if (a >= 1) {
      cd[i] = ld[i];
      cd[i + 1] = ld[i + 1];
      cd[i + 2] = ld[i + 2];
    } else {
      cd[i] = cd[i] * (1 - a) + ld[i] * a;
      cd[i + 1] = cd[i + 1] * (1 - a) + ld[i + 1] * a;
      cd[i + 2] = cd[i + 2] * (1 - a) + ld[i + 2] * a;
    }
  }
}

/** 生成排版清稿 Float32 RGB。 */
export function composeCleanMaster({ corrected, cfg, maskSet }) {
  const { width, height } = corrected;
  const clean = renderGrayClean(corrected, cfg.processing.line);

  // 淡线保护区：在主清稿曲线基础上使用更灵敏但更严格的细线膝，
  // 只强化达到一定局部暗差的真实笔画，不把纸纹噪点放大成颗粒块。
  const pencilParams = {
    ...cfg.processing.line,
    localSigma: Math.max(cfg.processing.line.localSigma, 2.0),
    denoiseSigma: 0.8,
    signalStrength: cfg.processing.line.signalStrength * 0.85,
    lineKnee0: 0.45,
    lineKnee1: 0.95,
  };
  const pencilLayer = renderGrayClean(corrected, pencilParams);
  const stampAlpha = stampInkAlpha(corrected, cfg.processing.stamp);

  const byId = new Map(maskSet.regions.map((r) => [r.entry.id, r]));
  const coverage = new Float32Array(width * height);

  for (const region of cfg.paintOrder) {
    const runtime = byId.get(region.id);
    if (!runtime) continue;
    const soft = runtime.soft;
    if (region.treatment === 'keep-clean') continue;

    if (region.treatment === 'photo-full' || region.treatment === 'keep-color') {
      compositeOver(clean, corrected, soft, width, height);
    } else if (region.treatment === 'line-enhance') {
      compositeOver(clean, pencilLayer, soft, width, height);
    } else if (region.treatment === 'stamp-ink') {
      for (let p = 0; p < width * height; p += 1) {
        coverage[p] = soft[p] * stampAlpha[p];
      }
      compositeOver(clean, corrected, coverage, width, height);
    }
  }
  return clean;
}
