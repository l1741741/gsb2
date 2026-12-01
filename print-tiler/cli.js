#!/usr/bin/env node
/**
 * 壁画分幅 CLI（本地运行，零第三方依赖）。
 *
 * 命令：
 *   tile <input.png> [选项]    对真实 PNG 分幅并输出全套预检产物
 *   sample [--out DIR]         生成不整除的带刻度合成图并跑完整流程
 *
 * 输出（在输出目录内）：
 *   pages/plain/P-*.png        无标记页面（数字回拼用）
 *   pages/marked/P-*.png       带修剪线/对位标记/页号的打印页
 *   reassembly.png             无标记数字回拼图
 *   diff-aligned.png           零位移对位差异图（预检基线，应为全白）
 *   diff-shifted-*.png         注入物理位移后的对位差异图（演示错位后果）
 *   manifest.json / manifest.txt 物理尺寸清单
 */
import { parseArgs } from 'node:util';
import { resolve, basename } from 'node:path';
import { readPng, writePng, writeBytes } from './src/node-io.js';
import { computeLayout } from './src/layout.js';
import {
  renderPlainPage, renderMarkedPage,
  countInkInsideContentBox, countInkOutsidePrintable,
} from './src/pages.js';
import {
  reassembleFromSource, reassemblePlainPages, verifyOverlapPairs,
  diffRasters, physicalShiftToPx,
} from './src/reassemble.js';
import { buildManifest, manifestToText } from './src/manifest.js';
import { generateSyntheticMural } from './src/synthetic.js';
import { resolvePaper, PAPER_PRESETS } from './src/paper.js';

function parsePositionals(values, names) {
  const result = {};
  for (const name of names) {
    if (values[name] === undefined) continue;
    const parts = String(values[name]).split(',').map(Number);
    if (parts.some((n) => !Number.isFinite(n) || n <= 0)) {
      throw new RangeError(`--${name} 需要逗号分隔的正数，收到 ${values[name]}`);
    }
    result[name] = parts.length === 1 ? parts[0] : { width: parts[0], height: parts[1] };
  }
  return result;
}

function buildConfig(args) {
  const { values, positionals } = parseArgs({
    args,
    options: {
      out: { type: 'string', default: 'tiler-output' },
      paper: { type: 'string', default: 'A4' },
      orientation: { type: 'string', default: 'portrait' },
      'mural-size': { type: 'string' },
      'mural-width': { type: 'string' },
      'mural-height': { type: 'string' },
      'printable': { type: 'string' },
      overlap: { type: 'string', default: '20' },
      'mark-band': { type: 'string', default: '8' },
      'mark-dpi': { type: 'string', default: '300' },
      'shift-mm': { type: 'string', default: '2,1' },
    },
    allowPositionals: true,
  });

  const pos = parsePositionals(values, ['mural-size', 'printable']);
  const { paper, printable } = resolvePaper(values.paper, pos.printable ? { printable: pos.printable } : null);

  let mural = {};
  if (pos['mural-size']) mural = pos['mural-size'];
  if (values['mural-width']) mural.width = Number(values['mural-width']);
  if (values['mural-height']) mural.height = Number(values['mural-height']);

  return {
    outDir: resolve(values.out),
    paper, printable,
    orientation: values.orientation,
    mural,
    overlap: Number(values.overlap),
    markBand: Number(values['mark-band']),
    markDpi: Number(values['mark-dpi']),
    shiftMm: values['shift-mm'].split(',').map(Number),
    input: positionals[0],
  };
}

async function runPipeline(source, config, fileName) {
  const { outDir } = config;
  const layoutInput = {
    imageWidth: source.width,
    imageHeight: source.height,
    mural: config.mural,
    paper: config.paper,
    printable: config.printable,
    overlap: config.overlap,
    markBand: config.markBand,
    orientation: config.orientation,
  };
  const layout = computeLayout(layoutInput);

  // 无标记页 + 重叠配对校核。
  const plainPages = layout.pages.map((_, i) => renderPlainPage(layout, i, source));
  const overlapReport = verifyOverlapPairs(layout, plainPages);
  if (!overlapReport.pass) {
    throw new Error(`重叠区配对失败：${overlapReport.mismatchPixels} 个像素不一致`);
  }

  // 数字回拼（源空间与页面空间各做一次，互相印证）。
  const sourceReassembly = reassembleFromSource(layout, source);
  if (sourceReassembly.uncoveredPixels !== 0) {
    throw new Error(`回拼存在未覆盖像素：${sourceReassembly.uncoveredPixels}`);
  }
  const pageReassembly = reassemblePlainPages(layout, plainPages);

  for (let i = 0; i < layout.pages.length; i += 1) {
    const page = layout.pages[i];
    await writePng(resolve(outDir, 'pages/plain', `${page.id}.png`), plainPages[i], layout.effectiveDpi);
    const marked = renderMarkedPage(layout, i, source, { markDpi: config.markDpi });
    // 校核 1：内容框内不得出现任何标记墨迹（逐像素对比源图采样）。
    const dirty = countInkInsideContentBox(layout, i, source, marked, config.markDpi);
    if (dirty > 0) {
      throw new Error(`页 ${page.id} 内容框内发现标记墨迹 ${dirty} 像素`);
    }
    // 校核 2：打印机硬边距（可打印区外）必须全白。
    const outside = countInkOutsidePrintable(layout, marked, config.markDpi);
    if (outside > 0) {
      throw new Error(`页 ${page.id} 标记侵入打印机硬边距 ${outside} 像素`);
    }
    await writePng(resolve(outDir, 'pages/marked', `${page.id}.png`), marked, config.markDpi);
  }

  await writePng(resolve(outDir, 'reassembly.png'), pageReassembly.raster, layout.effectiveDpi);

  // 对位差异：零位移基线（应全白）+ 注入物理位移的演示。
  const aligned = diffRasters(source, pageReassembly.raster);
  await writePng(resolve(outDir, 'diff-aligned.png'), aligned.raster);
  const [shiftXmm, shiftYmm] = config.shiftMm;
  const shiftPx = physicalShiftToPx(layout, shiftXmm, shiftYmm);
  const shifted = diffRasters(source, pageReassembly.raster, shiftPx);
  await writePng(
    resolve(outDir, `diff-shifted-${shiftXmm}x${shiftYmm}mm.png`),
    shifted.raster, layout.effectiveDpi,
  );

  const manifest = buildManifest(layout, {
    generatedAt: new Date().toISOString(),
    fileName,
  });
  await writeBytes(resolve(outDir, 'manifest.json'),
    new TextEncoder().encode(JSON.stringify(manifest, null, 2)));
  await writeBytes(resolve(outDir, 'manifest.txt'),
    new TextEncoder().encode(manifestToText(manifest)));

  const report = {
    outDir,
    pageCount: layout.pageCount,
    grid: `${layout.gridX.count}x${layout.gridY.count}`,
    muralMm: layout.mural,
    overlapCheck: overlapReport,
    alignedDiff: { mismatchPixels: aligned.mismatchPixels, maxDelta: aligned.maxDelta },
    shiftedDiff: { shiftMm: [shiftXmm, shiftYmm], ...shiftPx, mismatchPixels: shifted.mismatchPixels },
    uncoveredPixels: pageReassembly.uncoveredPixels,
  };
  return report;
}

async function main() {
  const [command, ...rest] = process.argv.slice(2);
  if (!command || ['-h', '--help', 'help'].includes(command)) {
    process.stdout.write([
      '用法：',
      '  node cli.js tile <input.png> [--mural-size 宽,高 mm] [--paper A4]',
      '         [--orientation portrait|landscape] [--overlap 20] [--mark-band 8]',
      '         [--printable 宽,高 mm] [--mark-dpi 300] [--out DIR]',
      '  node cli.js sample [--out DIR]   生成不整除合成图并跑完整流程',
      `纸张预设: ${Object.keys(PAPER_PRESETS).join(', ')}`,
      '',
    ].join('\n'));
    return;
  }

  if (command === 'sample') {
    const config = buildConfig(rest);
    const { raster, meta } = generateSyntheticMural();
    await writePng(resolve(config.outDir, 'synthetic-input.png'), raster);
    // 合成图默认成品 800×500mm（与生成器一致），未显式给定时补上。
    config.mural = config.mural.width && config.mural.height
      ? config.mural
      : { width: meta.muralWidthMm, height: meta.muralHeightMm };
    const source = { width: raster.width, height: raster.height, data: raster.data };
    const report = await runPipeline(source, config, 'synthetic-input.png');
    process.stdout.write(`合成图: ${meta.width}×${meta.height}px，成品 ${meta.muralWidthMm}×${meta.muralHeightMm}mm\n`);
    printReport(report);
    return;
  }

  if (command === 'tile') {
    const config = buildConfig(rest);
    if (!config.input) throw new Error('tile 命令需要输入 PNG 路径');
    const decoded = await readPng(resolve(config.input));
    const source = { width: decoded.width, height: decoded.height, data: decoded.data };
    const report = await runPipeline(source, config, basename(config.input));
    printReport(report);
    return;
  }

  throw new Error(`未知命令 ${command}，可用: tile | sample`);
}

function printReport(report) {
  process.stdout.write([
    `输出目录: ${report.outDir}`,
    `页数: ${report.pageCount}（${report.grid} 网格），成品 ${report.muralMm.width.toFixed(1)}×${report.muralMm.height.toFixed(1)} mm`,
    `重叠配对: ${report.overlapCheck.pass ? 'PASS' : 'FAIL'}，差异像素 ${report.overlapCheck.mismatchPixels}`,
    `零位移回拼差异: ${report.alignedDiff.mismatchPixels} 像素，最大偏差 ${report.alignedDiff.maxDelta}`,
    `位移演示 (${report.shiftedDiff.shiftMm.join(',')}mm): ${report.shiftedDiff.mismatchPixels} 差异像素`,
    `未覆盖像素: ${report.uncoveredPixels}`,
    '',
  ].join('\n'));
}

main().catch((error) => {
  process.stderr.write(`错误: ${error.message}\n`);
  process.exitCode = 1;
});
