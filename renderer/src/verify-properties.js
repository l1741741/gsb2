// 多缩放级别属性验证：被 tests/verification.test.js 与 scripts/verify.mjs 共用。
// 对 scale = 1/2/3 的程序生成示例跑同一组断言：
// 尺寸/Alpha 保留/原文件缓冲不变/优先级精确生效/淡色小字与灰阶表可读/
// 提示瓦片检出/区域边缘羽化平滑。
import { buildLibraryFixture } from './sample.js';
import { convertImage, probePixel } from './darkify.js';
import { normalizeRegions } from './regions.js';
import { relativeLuminance, quantile, contrastRatio } from './color.js';
import { SAMPLE_PROBES } from './sample-layout.js';
import { clamp } from './geometry.js';

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function fnv1a(bytes) {
  let hash = 0x811c9dc5;
  for (let i = 0; i < bytes.length; i += 1) {
    hash ^= bytes[i];
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

function bandStats(data, width, box) {
  const values = [];
  const x0 = clamp(Math.floor(box.x), 0, width - 1);
  const y0 = clamp(Math.floor(box.y), 0, (data.length / 4 / width) - 1);
  const x1 = clamp(Math.ceil(box.x + box.width), 1, width);
  const y1 = clamp(Math.ceil(box.y + box.height), 1, data.length / 4 / width);
  for (let y = y0; y < y1; y += 1) {
    for (let x = x0; x < x1; x += 1) {
      const i = (y * width + x) * 4;
      if (data[i + 3] < 128) continue;
      values.push(relativeLuminance(data[i], data[i + 1], data[i + 2]));
    }
  }
  const lo = quantile(values, 0.05);
  const hi = quantile(values, 0.95);
  return { lo, hi, contrast: contrastRatio(lo, hi), samples: values.length };
}

function pointLuma(data, width, x, y) {
  const px = clamp(Math.floor(x), 0, width - 1);
  const py = clamp(Math.floor(y), 0, data.length / 4 / width - 1);
  const i = (py * width + px) * 4;
  return relativeLuminance(data[i], data[i + 1], data[i + 2]);
}

/**
 * 针对已知样块颜色做「文字簇 vs 底簇」对比度度量（跨缩放稳定）：
 * 统计源图中恰好等于 textColor/bgColor 的像素，比较它们在源/输出图中的中位亮度。
 */
function colorPairMetrics(src, out, width, box, textColor, bgColor) {
  const [tr, tg, tb] = textColor;
  const [br, bg, bb] = bgColor;
  const textOut = [];
  const bgOut = [];
  const textSrcY = [];
  const bgSrcY = [];
  const yMax = src.length / 4 / width;
  const x0 = clamp(Math.floor(box.x), 0, width - 1);
  const y0 = clamp(Math.floor(box.y), 0, yMax - 1);
  const x1 = clamp(Math.ceil(box.x + box.width), 1, width);
  const y1 = clamp(Math.ceil(box.y + box.height), 1, yMax);
  for (let y = y0; y < y1; y += 1) {
    for (let x = x0; x < x1; x += 1) {
      const i = (y * width + x) * 4;
      if (src[i + 3] < 128) continue;
      const r = src[i], g = src[i + 1], b = src[i + 2];
      const outY = relativeLuminance(out[i], out[i + 1], out[i + 2]);
      const srcY = relativeLuminance(r, g, b);
      if (r === tr && g === tg && b === tb) {
        textOut.push(outY); textSrcY.push(srcY);
      } else if (r === br && g === bg && b === bb) {
        bgOut.push(outY); bgSrcY.push(srcY);
      }
    }
  }
  const median = (values) => quantile(values, 0.5);
  return {
    textPixels: textOut.length,
    bgPixels: bgOut.length,
    sourceContrast: contrastRatio(median(textSrcY), median(bgSrcY)),
    outputContrast: contrastRatio(median(textOut), median(bgOut)),
    textOutLuma: median(textOut),
    bgOutLuma: median(bgOut),
  };
}

/** 边缘羽化平滑度的合成场景（白色场 + 一个 keep 区域，白->深色基础映射）。 */
function edgeSmoothnessCheck(scale) {
  const s = scale;
  const W = 260 * s;
  const H = 60 * s;
  const data = new Uint8ClampedArray(W * H * 4);
  for (let i = 0; i < W * H; i += 1) {
    data[i * 4] = 255; data[i * 4 + 1] = 255; data[i * 4 + 2] = 255; data[i * 4 + 3] = 255;
  }
  const image = { width: W, height: H, data };
  const regions = [{
    id: 'edge', type: 'keep', x: 120 * s, y: 0, width: 60 * s, height: H, feather: 12 * s,
  }];
  const result = convertImage(image, regions);
  const out = result.output.data;
  const rowY = Math.floor(H / 2);
  const lumaAt = (x) => {
    const i = (rowY * W + Math.round(x)) * 4;
    return (0.2126 * out[i] + 0.7152 * out[i + 1] + 0.0722 * out[i + 2]) / 255;
  };

  // 区域内部（矩形中心，距各边都大于羽化）：keep 恒等 -> 仍是纯白
  const innerX = 150 * s;
  const innerY = Math.floor(H / 2);
  const ii = (innerY * W + innerX) * 4;
  assert(out[ii] === 255 && out[ii + 1] === 255 && out[ii + 2] === 255,
    `scale=${s} 保护区内部应保持原白色，得到 ${out[ii]},${out[ii + 1]},${out[ii + 2]}`);
  // 远处外部：基础深色化
  assert(lumaAt(60 * s) < 0.25, `scale=${s} 区域外应被深色化，亮度=${lumaAt(60 * s).toFixed(3)}`);

  // 跨越左边缘的过渡剖面
  const xs = [];
  const ys = [];
  for (let x = 100 * s; x <= 140 * s; x += 1) {
    xs.push(x);
    ys.push(lumaAt(x));
  }
  let maxStep = 0;
  let totalDelta = 0;
  let gradualSteps = 0;
  for (let i = 1; i < ys.length; i += 1) {
    const step = Math.abs(ys[i] - ys[i - 1]);
    maxStep = Math.max(maxStep, step);
    if (step > 0.002) gradualSteps += 1;
  }
  totalDelta = Math.abs(ys[ys.length - 1] - ys[0]);
  assert(maxStep < 0.15, `scale=${s} 边缘相邻像素跳变过大 maxStep=${maxStep.toFixed(4)}`);
  assert(maxStep < 0.25 * totalDelta + 0.02,
    `scale=${s} 存在单点硬台阶 maxStep=${maxStep.toFixed(4)} totalDelta=${totalDelta.toFixed(3)}`);
  assert(gradualSteps >= 8 * s, `scale=${s} 过渡带渐变步数不足: ${gradualSteps}`);
  return { maxStep: Number(maxStep.toFixed(4)), totalDelta: Number(totalDelta.toFixed(3)), gradualSteps };
}

export function runScaleChecks(scale) {
  const fixture = buildLibraryFixture(scale);
  const { width: W, height: H, data: src } = fixture;
  const regions = normalizeRegions(fixture.regions, { imageWidth: W, imageHeight: H });
  const sourceChecksumBefore = fnv1a(src);

  const checks = [];
  const run = (name, fn) => {
    try {
      const detail = fn() ?? {};
      checks.push({ name, ok: true, ...detail });
    } catch (error) {
      checks.push({ name, ok: false, error: error.message });
    }
  };

  let result;
  let metrics = {};

  run('转换尺寸与缓冲长度保持一致', () => {
    result = convertImage(fixture, regions);
    assert(result.width === W && result.height === H, '输出尺寸变化');
    assert(result.output.data.length === W * H * 4, '输出缓冲长度错误');
    return { width: W, height: H };
  });

  run('Alpha 通道逐像素保留，透明区域不被填黑', () => {
    const out = result.output.data;
    let alphaMismatch = 0;
    let transparentChanged = 0;
    for (let i = 0; i < W * H; i += 1) {
      const k = i * 4;
      if (out[k + 3] !== src[k + 3]) alphaMismatch += 1;
      if (src[k + 3] === 0 && (out[k] !== src[k] || out[k + 1] !== src[k + 1] || out[k + 2] !== src[k + 2] || out[k + 3] !== 0)) {
        transparentChanged += 1;
      }
    }
    assert(alphaMismatch === 0, `${alphaMismatch} 个像素 alpha 被改变`);
    assert(transparentChanged === 0, `${transparentChanged} 个透明像素被改写（可能被填黑）`);
    const corner = probePixel(fixture, out, regions, SAMPLE_PROBES.transparentCorner.x * scale, SAMPLE_PROBES.transparentCorner.y * scale);
    assert(corner.source.a === 0 && corner.output.a === 0, '示例透明角未保持透明');
  });

  run('原图像素缓冲不被修改', () => {
    assert(fnv1a(src) === sourceChecksumBefore, '转换过程修改了输入图像数据');
  });

  run('交叉优先级：照片覆盖文字时照片像素原样生效', () => {
    const p = SAMPLE_PROBES.overlapPhotoText;
    const probe = probePixel(fixture, result.output.data, regions, p.x * scale, p.y * scale);
    assert(probe.winner?.id === 'r-photo', `胜者应为 r-photo，实际 ${probe.winner?.id}`);
    assert(probe.output.r === probe.source.r && probe.output.g === probe.source.g && probe.output.b === probe.source.b,
      '照片优先交叉区内输出必须等于原像素');
  });

  run('交叉优先级：不转换印章覆盖照片与文字（三方重叠）', () => {
    const p = SAMPLE_PROBES.tripleOverlapKeep;
    const probe = probePixel(fixture, result.output.data, regions, p.x * scale, p.y * scale);
    assert(probe.winner?.id === 'r-stamp', `胜者应为 r-stamp，实际 ${probe.winner?.id}`);
    assert(probe.output.r === probe.source.r && probe.output.g === probe.source.g && probe.output.b === probe.source.b,
      '不转换优先交叉区内输出必须等于原像素');
  });

  run('交叉优先级：不转换色块覆盖文字区', () => {
    const p = SAMPLE_PROBES.overlapKeepText;
    const probe = probePixel(fixture, result.output.data, regions, p.x * scale, p.y * scale);
    assert(probe.winner?.id === 'r-banner', `胜者应为 r-banner，实际 ${probe.winner?.id}`);
    assert(probe.output.r === probe.source.r && probe.output.g === probe.source.g && probe.output.b === probe.source.b,
      '色块优先交叉区内输出必须等于原像素');
  });

  run('文字区白纸映射为深色底', () => {
    const y = pointLuma(result.output.data, W, SAMPLE_PROBES.paperFlatInTitle.x * scale, SAMPLE_PROBES.paperFlatInTitle.y * scale);
    assert(y < 0.3, `白纸位置输出亮度过高: ${y.toFixed(3)}`);
    metrics.paperOutputLuma = Number(y.toFixed(3));
  });

  run('黑色标题映射为亮字', () => {
    const box = scaledBox(SAMPLE_PROBES.blackTitleBox.box, scale);
    const srcStats = bandStats(src, W, box);
    const outStats = bandStats(result.output.data, W, box);
    assert(srcStats.lo < 0.25, `样例标题缺少黑字（源暗端亮度 ${srcStats.lo.toFixed(3)}）`);
    assert(outStats.hi > 0.55, `标题输出亮端不足: ${outStats.hi.toFixed(3)}`);
    metrics.titleOutputHighLuma = Number(outStats.hi.toFixed(3));
  });

  run('淡色小字（#9aa0a6/白纸）转换后对比度达标且源样本确实低对比', () => {
    const box = scaledBox(SAMPLE_PROBES.paleNoteBand.box, scale);
    const m = colorPairMetrics(src, result.output.data, W, box, [154, 160, 166], [255, 255, 255]);
    assert(m.textPixels > 80, `淡色小字样块像素不足: ${m.textPixels}`);
    assert(m.sourceContrast < 4.5, `淡色小字样本源对比度应 <4.5，实际 ${m.sourceContrast.toFixed(2)}`);
    assert(m.outputContrast >= 4.5, `淡色小字输出对比度不足: ${m.outputContrast.toFixed(2)}`);
    metrics.paleNote = { sourceContrast: round2(m.sourceContrast), outputContrast: round2(m.outputContrast) };
  });

  run('浅底灰字表格行（#a8abb2/#f6f7f9）转换后对比度达标', () => {
    const box = scaledBox(SAMPLE_PROBES.paleTableRowBand.box, scale);
    const m = colorPairMetrics(src, result.output.data, W, box, [168, 171, 178], [246, 247, 249]);
    assert(m.textPixels > 80, `灰阶表格样块像素不足: ${m.textPixels}`);
    assert(m.sourceContrast < 4.5, `灰阶表格样本源对比度应 <4.5，实际 ${m.sourceContrast.toFixed(2)}`);
    assert(m.outputContrast >= 4.5, `灰阶表格输出对比度不足: ${m.outputContrast.toFixed(2)}`);
    metrics.paleTableRow = { sourceContrast: round2(m.sourceContrast), outputContrast: round2(m.outputContrast) };
  });

  run('低对比提示瓦片检出淡色区域并给出坐标', () => {
    const band = scaledBox(SAMPLE_PROBES.paleNoteBand.box, scale);
    const hit = result.report.hints.find((h) => h.regionId === 'r-title' &&
      h.x < band.x + band.width && h.x + h.width > band.x &&
      h.y < band.y + band.height && h.y + h.height > band.y);
    assert(hit, '报告中缺少淡色小字对应的低对比提示瓦片');
    assert(hit.sourceContrast < 4.5, `提示瓦片源对比度异常: ${hit.sourceContrast}`);
    metrics.hintCount = result.report.hints.length;
  });

  run('处理报告包含交叉关系与明确胜者', () => {
    const winners = result.report.overlaps.map((o) => o.winnerId).sort();
    assert(result.report.overlaps.length >= 4, `交叉关系数量不足: ${result.report.overlaps.length}`);
    assert(winners.includes('r-stamp') && winners.includes('r-banner') && winners.includes('r-photo'),
      `交叉胜者缺少预期区域: ${winners.join(',')}`);
    assert(result.report.summary.regionCount === 8, '示例应有 8 个区域');
  });

  run('区域边缘羽化平滑，无清楚矩形色块台阶', () => {
    const detail = edgeSmoothnessCheck(scale);
    metrics.edge = detail;
  });

  return {
    scale,
    width: W,
    height: H,
    ok: checks.every((c) => c.ok),
    checks,
    metrics,
    reportSummary: result.report.summary,
  };
}

function scaledBox(box, scale) {
  return { x: box.x * scale, y: box.y * scale, width: box.width * scale, height: box.height * scale };
}

function round2(v) {
  return Math.round(v * 100) / 100;
}
