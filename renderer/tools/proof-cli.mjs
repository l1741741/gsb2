#!/usr/bin/env node
// 视差校样命令行：无头运行路径检测 / 定点渲染，导出与浏览器预览同一套核心的 PNG。
//
// 用法（在 renderer/ 目录下）：
//   node tools/proof-cli.mjs analyze --project samples/parallax/project.json \
//       [--step 2] [--out out/proof]
//   node tools/proof-cli.mjs render --project samples/parallax/project.json \
//       --vx 244.72 --vy 108.93 --out out/frame
//
// analyze 产出：
//   <out>/first-gap-composite.png   首漏位置合成图
//   <out>/first-gap-diagnostic.png   首漏位置诊断图（红=出底层画布，橙=底层空像素）
//   <out>/report.json                首漏位置、计数、分类、完整采样轨迹
//   <out>/trace.csv                 每个采样点的坐标与露空计数（供核对留边）

import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateProject, attachImages, formatView } from '../src/parallax/geometry.js';
import { findFirstGap } from '../src/parallax/path.js';
import { renderFrame } from '../src/parallax/composite.js';
import { encodePng, decodePng } from '../src/parallax/png-codec.js';

const here = dirname(fileURLToPath(import.meta.url));
const rendererRoot = resolve(here, '..');

function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token.startsWith('--')) {
      const key = token.slice(2);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) {
        args[key] = true;
      } else {
        args[key] = next;
        i += 1;
      }
    } else {
      args._.push(token);
    }
  }
  return args;
}

function loadProject(projectPath) {
  const absolute = resolve(process.cwd(), projectPath);
  const raw = JSON.parse(readFileSync(absolute, 'utf8'));
  const projectDir = dirname(absolute);

  // 先解码图片，再让清单校验补全缺省 canvas 并核对 canvas 不越界。
  const imageMap = new Map();
  for (const layer of raw.layers ?? []) {
    const imagePath = resolve(projectDir, layer.src);
    const decoded = decodePng(readFileSync(imagePath));
    imageMap.set(layer.id, decoded);
    console.log(`  载入图层 ${layer.id}：${layer.src}（${decoded.width}×${decoded.height}）`);
  }
  const project = validateProject(raw, imageMap);
  attachImages(project, imageMap);
  return { project, imageMap, projectDir, projectPath: absolute };
}

function writePngFile(path, buffer) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, encodePng(buffer.width, buffer.height, buffer.data));
  console.log(`  写出 ${path}（${buffer.width}×${buffer.height}）`);
}

function writeTraceCsv(path, trace) {
  const header = 'sampleIndex,x,y,distance,gapCount,outsideBottom,bottomEmpty,boundMinX,boundMinY,boundMaxX,boundMaxY';
  const rows = trace.map((p) => [
    p.index, p.x, p.y, p.distance, p.gapCount, p.outsideCount, p.bottomEmptyCount,
    p.gapBounds ? p.gapBounds.minX : '',
    p.gapBounds ? p.gapBounds.minY : '',
    p.gapBounds ? p.gapBounds.maxX : '',
    p.gapBounds ? p.gapBounds.maxY : '',
  ].join(','));
  writeFileSync(path, `${header}\n${rows.join('\n')}\n`);
  console.log(`  写出 ${path}（${trace.length} 个采样点）`);
}

function cmdAnalyze(args) {
  const projectArg = args.project ?? join(rendererRoot, 'samples', 'parallax', 'project.json');
  const outDir = resolve(process.cwd(), args.out ?? 'out/proof');
  const stepOverride = args.step === true ? undefined : (args.step !== undefined ? Number(args.step) : undefined);
  if (stepOverride !== undefined && !(stepOverride > 0)) {
    throw new Error('--step 必须是正数');
  }

  console.log(`[analyze] 工程：${projectArg}`);
  const { project, imageMap } = loadProject(projectArg);
  console.log(`  取景框 ${project.frame.width}×${project.frame.height}，图层 ${project.layers.length} 个，路径步长 ${stepOverride ?? project.path?.step ?? 4}px`);

  const result = findFirstGap(project, imageMap, stepOverride !== undefined ? { step: stepOverride } : {});

  if (!result.found) {
    const report = {
      project: projectArg,
      name: project.name,
      step: result.step,
      sampleCount: result.sampleCount,
      totalLength: result.totalLength,
      found: false,
      trace: result.trace,
    };
    mkdirSync(outDir, { recursive: true });
    writeFileSync(join(outDir, 'report.json'), `${JSON.stringify(report, null, 2)}\n`);
    writeTraceCsv(join(outDir, 'trace.csv'), result.trace);
    console.log(`\n结论：路径全程 ${result.sampleCount} 个采样点均无露空（步长 ${result.step}px，总长 ${result.totalLength}px）。`);
    return;
  }

  const first = result.first;
  const a = result.render.analysis;
  const compositePath = join(outDir, 'first-gap-composite.png');
  const diagnosticPath = join(outDir, 'first-gap-diagnostic.png');
  writePngFile(compositePath, result.render.composite);
  writePngFile(diagnosticPath, result.render.diagnostic);
  writeTraceCsv(join(outDir, 'trace.csv'), result.trace);

  const report = {
    project: projectArg,
    name: project.name,
    frame: project.frame,
    step: result.step,
    sampleCount: result.sampleCount,
    totalLength: result.totalLength,
    found: true,
    firstGap: {
      sampleIndex: first.index,
      view: { x: first.x, y: first.y },
      viewText: formatView(first),
      pathDistance: first.distance,
      segmentIndex: first.segmentIndex,
      gapPixelCount: first.gapCount,
      outsideBottomCanvas: first.outsideCount,
      bottomTransparentPixels: first.bottomEmptyCount,
      gapBounds: first.gapBounds,
      renderedView: a.view,
    },
    outputs: {
      composite: compositePath,
      diagnostic: diagnosticPath,
      report: join(outDir, 'report.json'),
      traceCsv: join(outDir, 'trace.csv'),
    },
    trace: result.trace,
  };
  writeFileSync(join(outDir, 'report.json'), `${JSON.stringify(report, null, 2)}\n`);
  console.log('\n================ 首个露空采样 ================');
  console.log(`  采样序号      : #${first.index}（共 ${result.sampleCount} 点，步长 ${result.step}px）`);
  console.log(`  视点坐标 (x,y): ${formatView(first)}（路径弧长 ${first.distance}px）`);
  console.log(`  露空像素数    : ${first.gapCount}`);
  console.log(`    出底层画布  : ${first.outsideCount}（红）`);
  console.log(`    底层空像素  : ${first.bottomEmptyCount}（橙）`);
  if (first.gapBounds) {
    const b = first.gapBounds;
    console.log(`  露空包围盒    : x ${b.minX}..${b.maxX}, y ${b.minY}..${b.maxY}（${b.width}×${b.height}）`);
  }
  console.log('  导出 PNG      :');
  console.log(`    合成     ${compositePath}`);
  console.log(`    诊断     ${diagnosticPath}`);
  console.log('==============================================');
}

function cmdRender(args) {
  const projectArg = args.project ?? join(rendererRoot, 'samples', 'parallax', 'project.json');
  if (args.vx === undefined || args.vy === undefined) {
    throw new Error('render 需要 --vx <数> --vy <数>');
  }
  const vx = Number(args.vx);
  const vy = Number(args.vy);
  if (!Number.isFinite(vx) || !Number.isFinite(vy)) throw new Error('--vx/--vy 必须是数字');
  const outPrefix = resolve(process.cwd(), args.out ?? 'out/frame');

  console.log(`[render] 工程：${projectArg}，视点 ${formatView({ x: vx, y: vy })}`);
  const { project, imageMap } = loadProject(projectArg);
  const rendered = renderFrame(project, imageMap, { x: vx, y: vy });

  writePngFile(`${outPrefix}.composite.png`, rendered.composite);
  writePngFile(`${outPrefix}.diagnostic.png`, rendered.diagnostic);
  const stats = {
    project: projectArg,
    requestedView: { x: vx, y: vy },
    actualView: rendered.view,
    frame: project.frame,
    gapPixelCount: rendered.gapCount,
    outsideBottomCanvas: rendered.outsideCount,
    bottomTransparentPixels: rendered.bottomEmptyCount,
    gapBounds: rendered.gapBounds,
    outputs: { composite: `${outPrefix}.composite.png`, diagnostic: `${outPrefix}.diagnostic.png` },
  };
  writeFileSync(`${outPrefix}.report.json`, `${JSON.stringify(stats, null, 2)}\n`);
  console.log(`  露空 ${rendered.gapCount} px（出底层画布 ${rendered.outsideCount} / 底层空像素 ${rendered.bottomEmptyCount}）`);
}

const args = parseArgs(process.argv.slice(2));
const command = args._[0] ?? 'analyze';
try {
  if (command === 'analyze') cmdAnalyze(args);
  else if (command === 'render') cmdRender(args);
  else if (command === 'help' || args.help) {
    console.log('用法：node tools/proof-cli.mjs <analyze|render> [选项]\n见 renderer/docs/PROOF-TOOL.md');
  } else {
    throw new Error(`未知命令：${command}（支持 analyze / render）`);
  }
} catch (error) {
  console.error(`\n[proof-cli] 错误：${error.message}`);
  process.exitCode = 1;
}
