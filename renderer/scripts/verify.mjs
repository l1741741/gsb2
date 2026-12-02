#!/usr/bin/env node
// 端到端验证：
//  1. 对 scale=1/2/3 的程序生成示例运行 src/verify-properties.js 的全部属性断言；
//  2. 产出 S1 的输入/深色输出/区域图/并排对比 PNG 与 verification-report.json；
//  3. 若本机有 ffmpeg，用它生成外部编码器 PNG，检验自带解码器的兼容性。
// 退出码非 0 表示有断言失败。
import { mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { runScaleChecks } from '../src/verify-properties.js';
import { buildLibraryFixture } from '../src/sample.js';
import { convertImage } from '../src/darkify.js';
import { encodePNG, decodePNG } from '../src/png-codec.js';
import { SoftwareCanvas } from '../src/software-canvas.js';
import { drawRegionMap } from '../src/region-map.js';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..');
const examplesDir = resolve(root, 'examples');
mkdirSync(examplesDir, { recursive: true });

function writePng(path, image) {
  writeFileSync(path, encodePNG(image));
  console.log(`  产物 ${path.replace(root + '/', '')}`);
}

// ---- 1. 多缩放级别断言 ----
const scaleReports = [];
let allPassed = true;
for (const scale of [1, 2, 3]) {
  const report = runScaleChecks(scale);
  scaleReports.push(report);
  allPassed = allPassed && report.ok;
  const failed = report.checks.filter((c) => !c.ok);
  console.log(`\n[scale=${scale}] ${report.width}x${report.height} — ${report.checks.length - failed.length}/${report.checks.length} 项通过`);
  for (const check of report.checks) {
    console.log(`  ${check.ok ? 'PASS' : 'FAIL'}  ${check.name}${check.ok ? '' : `  -> ${check.error}`}`);
  }
  if (report.metrics.paleNote) {
    console.log(`  对比度 淡色小字 源=${report.metrics.paleNote.sourceContrast} -> 输出=${report.metrics.paleNote.outputContrast}`);
    console.log(`  对比度 灰阶表格 源=${report.metrics.paleTableRow.sourceContrast} -> 输出=${report.metrics.paleTableRow.outputContrast}`);
  }
}

// ---- 2. S1 证据产物 ----
console.log('\n生成 S1 证据图像...');
const fixture = buildLibraryFixture(1);
const result = convertImage(fixture, fixture.regions);
writePng(resolve(examplesDir, 'library-page.png'), fixture);
writePng(resolve(examplesDir, 'library-page-dark.png'), result.output);

const mapCanvas = new SoftwareCanvas(fixture.width, fixture.height);
drawRegionMap(mapCanvas, {
  width: fixture.width,
  height: fixture.height,
  regions: result.report.regions,
  hints: result.report.hints,
  overlaps: result.report.overlaps,
  legend: true,
  scale: 1,
});
writePng(resolve(examplesDir, 'library-page-map.png'), mapCanvas.toImage());

// 并排对比图：原图 | 深色预览 | 处理区域图
const gap = 24;
const labelH = 64;
const sheetW = 24 + fixture.width * 3 + gap * 2 + 24;
const sheetH = labelH + fixture.height + 24;
const sheet = new SoftwareCanvas(sheetW, sheetH);
sheet.fillRect(0, 0, sheetW, sheetH, '#0b0f16');
sheet.text('01 ORIGINAL — program-generated library page', 24, 22, { size: 22, color: '#e7eef4', weight: 'bold' });
sheet.text('02 DARK PREVIEW — priority feathered composite', 24 + fixture.width + gap, 22, { size: 22, color: '#e7eef4', weight: 'bold' });
sheet.text('03 REGION MAP — regions / overlaps / low-contrast hints', 24 + (fixture.width + gap) * 2, 22, { size: 22, color: '#e7eef4', weight: 'bold' });
sheet.drawImageBuffer(fixture, 24, labelH);
sheet.drawImageBuffer(result.output, 24 + fixture.width + gap, labelH);
sheet.drawImageBuffer(mapCanvas.toImage(), 24 + (fixture.width + gap) * 2, labelH);
writePng(resolve(examplesDir, 'library-page-compare.png'), sheet.toImage());

// ---- 3. 外部 PNG 编码器兼容性（ffmpeg testsrc） ----
let codecConformance;
const ffmpegPng = resolve(examplesDir, 'external-ffmpeg.png');
const ffmpegDark = resolve(examplesDir, 'external-ffmpeg-dark.png');
try {
  execFileSync('ffmpeg', [
    '-y', '-hide_banner', '-loglevel', 'error',
    '-f', 'lavfi', '-i', 'testsrc=size=480x320:rate=1',
    '-frames:v', '1', ffmpegPng,
  ], { stdio: 'pipe' });
  const external = decodePNG(readFileSync(ffmpegPng));
  const externalResult = convertImage(external, []);
  writePng(ffmpegDark, externalResult.output);
  codecConformance = {
    encoder: 'ffmpeg lavfi testsrc (libpng)',
    decoded: `${external.width}x${external.height}`,
    decodeOk: true,
    convertOk: true,
    outputHints: externalResult.report.summary.hintCount,
  };
  console.log(`\nPNG 解码器兼容外部编码器: ${codecConformance.decoded}`);
} catch (error) {
  codecConformance = { decodeOk: false, skipped: true, reason: String(error.message ?? error).slice(0, 200) };
  console.log(`\n跳过 ffmpeg 外部编码兼容检查: ${codecConformance.reason}`);
}

const report = {
  schema: 'library-darkify/verification-report@1',
  generatedAt: new Date().toISOString(),
  allPassed,
  scales: scaleReports.map((r) => ({
    scale: r.scale,
    width: r.width,
    height: r.height,
    ok: r.ok,
    checks: r.checks.map((c) => ({ name: c.name, ok: c.ok, error: c.error ?? null })),
    metrics: r.metrics,
    summary: r.reportSummary,
  })),
  codecConformance,
  artifacts: [
    'examples/library-page.png',
    'examples/library-page-dark.png',
    'examples/library-page-map.png',
    'examples/library-page-compare.png',
    'examples/regions.json',
  ],
};
writeFileSync(resolve(examplesDir, 'verification-report.json'), JSON.stringify(report, null, 2) + '\n');
console.log(`\n报告写入 examples/verification-report.json`);
console.log(allPassed ? '\n✅ 全部缩放级别验证通过' : '\n❌ 存在失败断言，见上方输出');
process.exit(allPassed ? 0 : 1);
