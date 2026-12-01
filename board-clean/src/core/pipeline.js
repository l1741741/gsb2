// 处理流水线：解码后的光栅 + 用户配置 → 四张输出光栅 + 报告数据。
// 本模块不依赖 Node 内置模块，浏览器标注台与 CLI 共用同一套实现。

import { normalizeConfig, computeOverlaps } from './config.js';
import { toFloatRGB, toRaster8, clamp } from './raster.js';
import { analyzeIllumination } from './illumination.js';
import { buildMaskSet, composeCleanMaster } from './compose.js';
import { renderUncertainty } from './uncertainty.js';
import { renderCompare } from './compare.js';

/**
 * @param {{width:number,height:number,channels:number,data:Uint8Array|Uint8ClampedArray}} decoded
 *        解码后的 PNG 像素（灰度 1/2 通道或彩色 3/4 通道均可）
 * @param {object} rawConfig 配置 JSON 对象（原图坐标）
 * @param {{compare?:boolean, maxPanelWidth?:number}} options
 */
export function runPipeline(decoded, rawConfig, options = {}) {
  const cfg = normalizeConfig(rawConfig);
  const width = decoded.width;
  const height = decoded.height;
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
    throw new TypeError('输入图像尺寸非法');
  }

  // 1) 统一为 Float32 RGB（alpha 合成到白纸），并保留 8bit 原图用于对照页。
  const src = toFloatRGB(decoded);
  const original8 = toRaster8(src);

  // 2) 形状掩码（保护区 + 空白采样）。
  const maskSet = buildMaskSet(cfg, width, height);

  // 3) 明暗场分析：样本依据、校正增益、置信度、警告。
  const sampleMasks = maskSet.samples.map((s) => ({ entry: s.entry, mask: s.binary }));
  const analysis = analyzeIllumination(src, width, height, sampleMasks, cfg.processing);

  // 4) 亮度修正图：逐通道空间增益相乘（非统一减亮度）。
  const correctedFloat = { width, height, data: new Float32Array(src.data.length) };
  for (let i = 0; i < src.data.length; i += 1) {
    correctedFloat.data[i] = clamp(src.data[i] * analysis.gain[i], 0, 255);
  }
  const corrected8 = toRaster8(correctedFloat);

  // 5) 排版清稿：灰度清稿底 + 保护区分层合成（重叠规则在 compose/config 中确定）。
  const cleanFloat = composeCleanMaster({ corrected: correctedFloat, cfg, maskSet });
  const clean8 = toRaster8(cleanFloat);

  // 6) 未确信区域图（同尺寸同坐标）。
  const uncertainty8 = renderUncertainty({
    corrected8,
    confidence: analysis.confidence,
    warnings: analysis.warnings,
    regionRuntimes: maskSet.regions,
    sampleRuntimes: maskSet.samples,
  });

  const images = { original: original8, corrected: corrected8, clean: clean8, uncertainty: uncertainty8 };

  // 7) 重叠报告（基于二值掩码，规则确定）。
  const overlaps = computeOverlaps(maskSet.regions.map((r) => ({ region: r.entry, mask: r.binary })));

  // 8) 并排定位页。
  let compare8 = null;
  if (options.compare !== false) {
    compare8 = renderCompare({
      images,
      maskSet,
      warnings: analysis.warnings,
      maxPanelWidth: options.maxPanelWidth ?? 1500,
    });
  }

  const warningList = analysis.warnings.filter((w) => w.severity === 'warning');
  const report = {
    tool: 'board-clean',
    version: '1.0.0',
    coordinateSpace: 'original-pixels',
    image: {
      source: cfg.imageRef || '(in-memory)',
      width,
      height,
      decodedChannels: decoded.channels,
    },
    outputs: { ...cfg.outputNames },
    parameters: {
      paperTarget: cfg.processing.paperTarget,
      minGain: cfg.processing.minGain,
      maxGain: cfg.processing.maxGain,
      darkPaperLevel: cfg.processing.darkPaperLevel,
      basisRadius: cfg.processing.basisRadius,
      globalFeather: cfg.globalFeather,
      line: cfg.processing.line,
      stamp: cfg.processing.stamp,
    },
    regions: cfg.regions.map((r) => ({
      id: r.id,
      code: maskSet.regionCodes.get(r.id),
      kind: r.kind,
      kindLabel: r.kindLabel,
      treatment: r.treatment,
      priority: r.priority,
      feather: maskSet.regions.find((m) => m.entry.id === r.id)?.feather ?? cfg.globalFeather,
      shape: r.shape,
      label: r.label,
    })),
    blankSamples: cfg.samples.map((s, i) => ({
      id: s.id,
      code: maskSet.sampleCodes.get(s.id) ?? `B${i + 1}`,
      shape: s.shape,
    })),
    paintOrder: cfg.paintOrder.map((r) => r.id),
    overlaps,
    illumination: {
      sampleStats: analysis.sampleStats,
    },
    warnings: analysis.warnings,
    warningCount: warningList.length,
    summary: buildSummary({ cfg, analysis, overlaps, width, height }),
  };

  return {
    images,
    compare: compare8,
    report,
    cfg,
    analysis,
    maskSet,
  };
}

function buildSummary({ cfg, analysis, overlaps, width, height }) {
  const parts = [
    `图像 ${width}x${height}，保护区 ${cfg.regions.length} 块，空白采样 ${cfg.samples.length} 处。`,
    `明暗校正以 ${analysis.sampleStats.filter((s) => s.areaPx > 0).length} 处空白采样为依据。`,
  ];
  if (overlaps.length) parts.push(`检测到 ${overlaps.length} 组保护区重叠，已按 priority-layer 规则分层。`);
  const warns = analysis.warnings.filter((w) => w.severity === 'warning' && w.code !== 'no-blank-samples');
  if (analysis.warnings.some((w) => w.code === 'no-blank-samples')) {
    parts.push('警告：未配置空白采样，校正缺乏纸张依据。');
  }
  if (warns.length) parts.push(`提示：${warns.length} 个过暗且缺少空白依据的区域已在未确信图中标出。`);
  return parts.join('');
}
