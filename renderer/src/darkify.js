// 深色化转换引擎（纯像素处理，无 DOM 依赖，Node 与浏览器共用）。
//
// 处理模型：
//  1. 全图先做默认「文档深色化」：相对亮度分位锚点拉伸 + 深色/浅色双端调色板映射；
//  2. 每个标注区域按类型生成自己的变换层：
//       text  -> 区域分位锚点 + 局部细节补偿（救回淡色小字/灰阶底）；
//       photo/keep -> 恒等层（原像素保护）；
//  3. 区域按显式优先级升序合成，用对称羽化覆盖权重混合，高优先级区域后画、完全覆盖；
//  4. Alpha 通道原样保留，完全透明像素逐字节不动（绝不填黑底）；
//  5. 同步产出低对比瓦片提示、交叉优先关系与报告，供 UI/CLI/测试使用。
import { clamp } from './geometry.js';
import {
  relativeLuminance,
  boxBlur,
  quantileFromHistogram,
  quantile,
  contrastRatio,
} from './color.js';
import {
  normalizeRegions,
  compositeOrder,
  coverageAt,
  findOverlaps,
  resolvePoint,
  REGION_TYPES,
} from './regions.js';

export const DEFAULT_SETTINGS = Object.freeze({
  // 局部背景模糊半径（原图像素），用于局部细节补偿；0 关闭
  localRadius: 3,
  // 局部补偿强度 0..1：把「比局部背景暗」的笔画进一步推向亮端
  boost: 0.55,
  // 亮端 shaping 伽马（<1 让中间灰阶更亮、小字更清楚）
  gamma: 0.85,
  // 深色纸面目标色（暗冷灰）与文字亮端目标色
  paper: [23, 25, 32],
  ink: [237, 240, 247],
  // 低对比提示阈值（WCAG 对比度）
  hintThreshold: 4.5,
});

function validateImage(source) {
  if (!source || !Number.isInteger(source.width) || !Number.isInteger(source.height)) {
    throw new TypeError('convertImage: 图像必须包含整数 width/height');
  }
  const { width, height, data } = source;
  if (width <= 0 || height <= 0) throw new RangeError('convertImage: 图像尺寸必须为正');
  if (!data || data.length < width * height * 4) {
    throw new TypeError('convertImage: data 必须是 RGBA 字节数组');
  }
}

/**
 * 构造文档色调映射器。
 * 输入相对亮度 Y(0..1) 与局部亮度差 d=Y-Yb；输出 [r,g,b]（0..255 浮点）。
 */
function createDocumentMapper({ loY, hiY, paper, ink, gamma, boost, localRef = 0.32 }) {
  const span = Math.max(1e-3, hiY - loY);
  return (Y, d = 0) => {
    // u=1 对应最暗锚点（源文字），u=0 对应最亮锚点（源纸面）
    let u = clamp((hiY - Y) / span, 0, 1);
    if (boost > 0 && Number.isFinite(d)) {
      // 比局部背景暗的细节（笔画/网格线）获得额外提亮；平坦底色 d≈0 不受影响
      const uLocal = clamp(-d / localRef, 0, 1);
      u = clamp(u + boost * uLocal, 0, 1);
    }
    const t = Math.pow(u, gamma);
    return [
      paper[0] + (ink[0] - paper[0]) * t,
      paper[1] + (ink[1] - paper[1]) * t,
      paper[2] + (ink[2] - paper[2]) * t,
    ];
  };
}

function histogramOfRect(data, width, rect, lumaBuffer) {
  const hist = new Uint32Array(256);
  let count = 0;
  const x0 = Math.max(0, Math.floor(rect.x));
  const y0 = Math.max(0, Math.floor(rect.y));
  const x1 = Math.min(width, Math.ceil(rect.x + rect.width));
  const y1 = Math.min(lumaBuffer.length / width, Math.ceil(rect.y + rect.height));
  for (let y = y0; y < y1; y += 1) {
    for (let x = x0; x < x1; x += 1) {
      const i = y * width + x;
      if (data[i * 4 + 3] < 128) continue;
      let bin = Math.floor(lumaBuffer[i] * 256);
      if (bin < 0) bin = 0;
      else if (bin > 255) bin = 255;
      hist[bin] += 1;
      count += 1;
    }
  }
  return { hist, count };
}

function outputLumaInRect(outputData, width, rect) {
  const values = [];
  const x0 = Math.max(0, Math.floor(rect.x));
  const y0 = Math.max(0, Math.floor(rect.y));
  const x1 = Math.min(width, Math.ceil(rect.x + rect.width));
  const y1 = Math.min(outputData.length / 4 / width, Math.ceil(rect.y + rect.height));
  for (let y = y0; y < y1; y += 1) {
    for (let x = x0; x < x1; x += 1) {
      const i = (y * width + x) * 4;
      if (outputData[i + 3] < 128) continue;
      values.push(relativeLuminance(outputData[i], outputData[i + 1], outputData[i + 2]));
    }
  }
  return values;
}

/** 生成低对比瓦片提示（只针对文字区）。 */
function buildHints(regions, source, outputData, settings) {
  const { width: W, height: H, data: src } = source;
  const tile = Math.max(32, Math.round(Math.min(W, H) / 20));
  const hints = [];
  let seq = 0;

  for (const region of regions) {
    if (region.type !== 'text') continue;
    const startTx = Math.floor(region.x / tile);
    const endTx = Math.floor((region.x + region.width - 1) / tile);
    const startTy = Math.floor(region.y / tile);
    const endTy = Math.floor((region.y + region.height - 1) / tile);

    for (let ty = startTy; ty <= endTy; ty += 1) {
      for (let tx = startTx; tx <= endTx; tx += 1) {
        const box = { x: tx * tile, y: ty * tile, width: tile, height: tile };
        const rx0 = Math.max(box.x, region.x);
        const ry0 = Math.max(box.y, region.y);
        const rx1 = Math.min(box.x + tile, region.x + region.width);
        const ry1 = Math.min(box.y + tile, region.y + region.height);
        if (rx1 - rx0 < 8 || ry1 - ry0 < 8) continue;
        // 只分析与区域重合过半的瓦片，避免区域边缘的窄条碎片刷出大量提示
        if ((rx1 - rx0) < tile * 0.5 || (ry1 - ry0) < tile * 0.5) continue;
        const tileRect = { x: rx0, y: ry0, width: rx1 - rx0, height: ry1 - ry0 };

        const sourceY = [];
        const outputY = [];
        const x0 = Math.floor(tileRect.x), y0 = Math.floor(tileRect.y);
        const x1 = Math.min(W, Math.ceil(tileRect.x + tileRect.width));
        const y1 = Math.min(H, Math.ceil(tileRect.y + tileRect.height));
        for (let y = y0; y < y1; y += 1) {
          for (let x = x0; x < x1; x += 1) {
            const i = (y * W + x) * 4;
            if (src[i + 3] < 128) continue;
            sourceY.push(relativeLuminance(src[i], src[i + 1], src[i + 2]));
            outputY.push(relativeLuminance(outputData[i], outputData[i + 1], outputData[i + 2]));
          }
        }
        if (sourceY.length < 24) continue;

        const sLo = quantile(sourceY, 0.08);
        const sHi = quantile(sourceY, 0.92);
        // 亮度跨度太小说明瓦片基本是空白/纯底色，不存在可读性格问题，不提示
        if (sHi - sLo < 0.12) continue;
        const sourceCR = contrastRatio(sLo, sHi);
        const oLo = quantile(outputY, 0.08);
        const oHi = quantile(outputY, 0.92);
        const outputCR = contrastRatio(oLo, oHi);

        if (sourceCR < settings.hintThreshold || outputCR < settings.hintThreshold) {
          seq += 1;
          hints.push({
            id: `${region.id}-hint${seq}`,
            regionId: region.id,
            x: Math.round(tileRect.x),
            y: Math.round(tileRect.y),
            width: Math.round(tileRect.width),
            height: Math.round(tileRect.height),
            sourceContrast: round2(sourceCR),
            outputContrast: round2(outputCR),
            severity: sourceCR < 3 ? 'high' : outputCR < settings.hintThreshold ? 'warn' : 'medium',
            rescued: outputCR >= settings.hintThreshold,
          });
        }
      }
    }
  }
  hints.sort((a, b) => a.sourceContrast - b.sourceContrast);
  return hints;
}

function round2(v) {
  return Math.round(v * 100) / 100;
}

/**
 * 执行转换。
 * @param {{width:number,height:number,data:Uint8Array|Uint8ClampedArray}} source
 * @param {Array} regionsInput 区域对象数组（可不含 id/feather）
 * @param {object} options 覆盖 DEFAULT_SETTINGS
 * @returns {{width:number,height:number,output:{width,height,data:Uint8ClampedArray},report:object}}
 */
export function convertImage(source, regionsInput = [], options = {}) {
  validateImage(source);
  const settings = { ...DEFAULT_SETTINGS, ...options };
  const W = source.width;
  const H = source.height;
  const N = W * H;
  const src = source.data;
  // 局部模糊半径：未显式指定时按短边自适应（约 1/400，限制 2..8 原图像素）
  const localRadius = options.localRadius === undefined
    ? Math.round(clamp(Math.min(W, H) / 400, 2, 8))
    : Math.max(0, Math.round(options.localRadius));
  settings.localRadius = localRadius;

  // 不修改输入区域：规范化为内部对象
  const regions = normalizeRegions(regionsInput, { imageWidth: W, imageHeight: H });

  // 1) 亮度场 + 局部模糊场
  const Y = new Float32Array(N);
  for (let i = 0; i < N; i += 1) {
    Y[i] = relativeLuminance(src[i * 4], src[i * 4 + 1], src[i * 4 + 2]);
  }
  const Yb = settings.localRadius > 0 ? boxBlur(Y, W, H, settings.localRadius) : Y;

  // 2) 全图默认文档映射（未被任何区域覆盖的像素）；只统计不透明像素
  const gh = new Uint32Array(256);
  let gc = 0;
  for (let i = 0; i < N; i += 1) {
    if (src[i * 4 + 3] < 128) continue;
    let bin = Math.floor(Y[i] * 256);
    if (bin < 0) bin = 0; else if (bin > 255) bin = 255;
    gh[bin] += 1;
    gc += 1;
  }
  const globalMapper = createDocumentMapper({
    loY: quantileFromHistogram(gh, gc, 0.02),
    hiY: quantileFromHistogram(gh, gc, 0.98),
    ...settings,
  });

  // 3) 基础输出缓冲：透明像素原样保留；其余走默认映射
  const out = new Uint8ClampedArray(N * 4);
  for (let i = 0; i < N; i += 1) {
    const k = i * 4;
    const alpha = src[k + 3];
    if (alpha === 0) {
      out[k] = src[k]; out[k + 1] = src[k + 1]; out[k + 2] = src[k + 2]; out[k + 3] = 0;
      continue;
    }
    const rgb = globalMapper(Y[i], Y[i] - Yb[i]);
    out[k] = rgb[0]; out[k + 1] = rgb[1]; out[k + 2] = rgb[2];
    out[k + 3] = alpha;
  }

  // 4) 每个文字区准备自己的锚点 mapper；保护类区域使用恒等层
  const prepared = regions.map((region) => {
    if (region.type !== 'text') return { kind: region.type, mapper: null, stats: null };
    const { hist, count } = histogramOfRect(src, W, region, Y);
    const loY = quantileFromHistogram(hist, count, 0.03);
    const hiY = quantileFromHistogram(hist, count, 0.97);
    const mapper = createDocumentMapper({ loY, hiY, ...settings });
    return {
      kind: 'text',
      mapper,
      stats: { loY, hiY, sourceContrast: round2(contrastRatio(loY, hiY)) },
    };
  });

  // 5) 按优先级升序合成各区域层（高优先级后画）
  const order = compositeOrder(regions);
  for (const index of order) {
    const region = regions[index];
    const prep = prepared[index];
    const pad = Math.ceil(region.feather) + 1;
    const x0 = Math.max(0, Math.floor(region.x - pad));
    const y0 = Math.max(0, Math.floor(region.y - pad));
    const x1 = Math.min(W, Math.ceil(region.x + region.width + pad));
    const y1 = Math.min(H, Math.ceil(region.y + region.height + pad));

    for (let py = y0; py < y1; py += 1) {
      for (let px = x0; px < x1; px += 1) {
        const mask = coverageAt(region, px, py);
        if (mask <= 0) continue;
        const i = py * W + px;
        const k = i * 4;
        if (src[k + 3] === 0) continue; // 透明像素绝不参与
        let lr, lg, lb;
        if (prep.kind === 'text') {
          [lr, lg, lb] = prep.mapper(Y[i], Y[i] - Yb[i]);
        } else {
          // photo / keep：原像素恒等
          lr = src[k]; lg = src[k + 1]; lb = src[k + 2];
        }
        if (mask >= 1) {
          out[k] = lr; out[k + 1] = lg; out[k + 2] = lb;
        } else {
          out[k] += (lr - out[k]) * mask;
          out[k + 1] += (lg - out[k + 1]) * mask;
          out[k + 2] += (lb - out[k + 2]) * mask;
        }
        // alpha 始终等于原图
        out[k + 3] = src[k + 3];
      }
    }
  }

  // 6) 最终安全网：完全透明像素逐字节恢复（任何混合路径都不能改它）
  for (let i = 0; i < N; i += 1) {
    const k = i * 4;
    if (src[k + 3] === 0) {
      out[k] = src[k]; out[k + 1] = src[k + 1]; out[k + 2] = src[k + 2]; out[k + 3] = 0;
    }
  }

  // 7) 报告：区域对比度、低对比提示、交叉关系
  const hints = buildHints(regions, source, out, settings);
  const overlaps = findOverlaps(regions);
  const regionReports = regions.map((region, i) => {
    const outValues = outputLumaInRect(out, W, region);
    const outLo = quantile(outValues, 0.05);
    const outHi = quantile(outValues, 0.95);
    return {
      id: region.id,
      type: region.type,
      typeLabel: REGION_TYPES[region.type].label,
      color: REGION_TYPES[region.type].color,
      label: region.label,
      x: round2(region.x), y: round2(region.y),
      width: round2(region.width), height: round2(region.height),
      feather: region.feather,
      priority: region.priority,
      sourceContrast: prepared[i].stats?.sourceContrast ?? null,
      outputContrast: outValues.length ? round2(contrastRatio(outLo, outHi)) : null,
      hintCount: hints.filter((h) => h.regionId === region.id).length,
    };
  });

  const report = {
    schema: 'library-darkify/report@1',
    coordinateSystem: 'image-pixel（输出与输入同尺寸，像素一一对应）',
    width: W,
    height: H,
    settings: {
      localRadius: settings.localRadius,
      boost: settings.boost,
      gamma: settings.gamma,
      paper: settings.paper,
      ink: settings.ink,
      hintThreshold: settings.hintThreshold,
    },
    summary: {
      regionCount: regions.length,
      textCount: regions.filter((r) => r.type === 'text').length,
      photoCount: regions.filter((r) => r.type === 'photo').length,
      keepCount: regions.filter((r) => r.type === 'keep').length,
      overlapCount: overlaps.length,
      hintCount: hints.length,
      stillLowContrastCount: hints.filter((h) => !h.rescued).length,
    },
    priorityRule: 'keep(3) > photo(2) > text(1)；同优先级按标注顺序后者优先',
    regions: regionReports,
    hints,
    overlaps,
  };

  return { width: W, height: H, output: { width: W, height: H, data: out }, report };
}

/** 从输出坐标回溯原坐标：返回该点源/输出 RGBA 与覆盖区域及生效胜者。 */
export function probePixel(source, outputData, regions, x, y) {
  const W = source.width;
  const H = source.height;
  const px = Math.max(0, Math.min(W - 1, Math.floor(x)));
  const py = Math.max(0, Math.min(H - 1, Math.floor(y)));
  const i = (py * W + px) * 4;
  const covering = resolvePoint(regions, x, y).map((hit) => ({
    id: hit.region.id,
    type: hit.region.type,
    typeLabel: REGION_TYPES[hit.region.type].label,
    priority: hit.region.priority,
    mask: round2(hit.mask),
  }));
  return {
    x: px,
    y: py,
    source: { r: source.data[i], g: source.data[i + 1], b: source.data[i + 2], a: source.data[i + 3] },
    output: { r: outputData[i], g: outputData[i + 1], b: outputData[i + 2], a: outputData[i + 3] },
    winner: covering[0] ?? null,
    covering,
  };
}
