#!/usr/bin/env node
// board-clean 命令行：
//   node src/cli.js gen-samples [--out samples]
//   node src/cli.js process --config samples/sample.config.json [--out DIR] [--strict-warnings] [--no-compare]
//   node src/cli.js serve [--port 4180]

import { mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { writePNGFile, readPNGFile } from './io/png.js';
import { generateBoard, generateEdgeFixture, toGrayImage } from './sample/generate.js';
import { runPipeline } from './core/pipeline.js';

const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function parseFlags(argv) {
  const flags = { _: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg.startsWith('--')) {
      const key = arg.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('--')) {
        flags[key] = next;
        i += 1;
      } else {
        flags[key] = true;
      }
    } else {
      flags._.push(arg);
    }
  }
  return flags;
}

function printHelp() {
  console.log(`
board-clean —— 旧展板扫描件本地排版清稿工具（零第三方依赖）

用法:
  node src/cli.js gen-samples [--out <目录>]
      生成网格/弱线/图章/照片合成样本、灰度样本与三份配套配置。

  node src/cli.js process --config <config.json> [--out <输出目录>]
      按配置处理 PNG，输出:
        brightness-corrected.png   亮度修正图（明暗不匀校正）
        clean-master.png           排版清稿（纸白/墨线，保护区保留图章照片）
        uncertainty-map.png        未确信区域图（置信热力 + 警告框 + 编号）
        compare-side-by-side.png   四图并排定位页（同坐标网格与框）
        report.json                机器可读报告（警告/重叠/采样测量）
        warnings.txt              中文提示清单

      --strict-warnings   存在 warning 级提示时以退出码 2 结束（便于校验流水线）
      --no-compare        不生成并排对比页

  node src/cli.js serve [--port 4180]
      启动本地标注台与并排查看网页（浏览器打开 http://127.0.0.1:4180/web/）。
`);
}

function resolveOutDir(flagOut, rawConfig, configPath) {
  if (flagOut && typeof flagOut === 'string' && flagOut !== true) {
    return path.isAbsolute(flagOut) ? flagOut : path.resolve(process.cwd(), flagOut);
  }
  const configDir = path.dirname(configPath);
  if (rawConfig.outputDir) {
    return path.isAbsolute(rawConfig.outputDir) ? rawConfig.outputDir : path.resolve(configDir, rawConfig.outputDir);
  }
  return path.join(configDir, 'out');
}

function commandGenSamples(flags) {
  const outArg = flags.out && typeof flags.out === 'string' ? flags.out : path.join(PACKAGE_ROOT, 'samples');
  const outDir = path.isAbsolute(outArg) ? outArg : path.resolve(process.cwd(), outArg);
  mkdirSync(outDir, { recursive: true });

  const board = generateBoard({ seed: Number(flags.seed) || 20240517 });
  const edge = generateEdgeFixture({ seed: Number(flags['edge-seed']) || 77123 });

  writePNGFile(path.join(outDir, 'board.png'), board.image);
  writePNGFile(path.join(outDir, 'board-gray.png'), toGrayImage(board.image));
  writePNGFile(path.join(outDir, 'edge.png'), edge.image);
  writeFileSync(path.join(outDir, 'sample.config.json'), `${JSON.stringify(board.config, null, 2)}\n`, 'utf8');
  writeFileSync(path.join(outDir, 'sample-darkgap.config.json'), `${JSON.stringify(board.darkGapConfig, null, 2)}\n`, 'utf8');
  writeFileSync(path.join(outDir, 'edge.config.json'), `${JSON.stringify(edge.config, null, 2)}\n`, 'utf8');
  const grayConfig = { ...board.config, image: 'board-gray.png', outputDir: 'out-gray', note: '灰度扫描输入：图章/照片在灰度图中无彩色，按灰阶内容处理' };
  writeFileSync(path.join(outDir, 'sample-gray.config.json'), `${JSON.stringify(grayConfig, null, 2)}\n`, 'utf8');

  console.log('已生成样本与配置：');
  for (const name of ['board.png', 'board-gray.png', 'edge.png', 'sample.config.json', 'sample-darkgap.config.json', 'sample-gray.config.json', 'edge.config.json']) {
    console.log(`  ${path.join(outDir, name)}`);
  }
  console.log('\n下一步：');
  console.log(`  node ${path.join(PACKAGE_ROOT, 'src/cli.js')} process --config ${path.join(outDir, 'sample.config.json')}`);
  console.log(`  node ${path.join(PACKAGE_ROOT, 'src/cli.js')} process --config ${path.join(outDir, 'edge.config.json')}`);
  return 0;
}

function buildWarningsText(report) {
  const lines = [];
  lines.push('board-clean 处理提示清单');
  lines.push('========================');
  lines.push(`图像：${report.image.source}（${report.image.width}x${report.image.height}）`);
  lines.push(`概览：${report.summary}`);
  lines.push('');
  if (report.overlaps.length) {
    lines.push('保护区重叠规则与结果：');
    for (const o of report.overlaps) lines.push(`  - ${o.a} × ${o.b}：重叠 ${o.areaPx} px；${o.rule}；上层 ${o.topId}（${o.note}）`);
    lines.push('');
  }
  const warns = report.warnings;
  if (!warns.length) {
    lines.push('未发现需要人工确认的区域。');
  } else {
    lines.push(`共 ${warns.length} 条提示：`);
    for (const w of warns) {
      const tag = w.severity === 'warning' ? '[需确认]' : '[信息]';
      lines.push(`  ${tag} ${w.id ?? w.code} ${w.code}：${w.message}`);
      if (w.bbox && w.code === 'dark-without-blank-reference') {
        lines.push(`         位置（原图坐标）：x ${w.bbox.x0}..${w.bbox.x1}，y ${w.bbox.y0}..${w.bbox.y1}，面积约 ${w.areaPx} px`);
      }
    }
  }
  lines.push('');
  lines.push('请对照 uncertainty-map.png 中的同编号框，在配置中补充空白采样或调整保护区后重跑。');
  return `${lines.join('\n')}\n`;
}

function commandProcess(flags) {
  const configArg = flags.config;
  if (!configArg || configArg === true) {
    console.error('错误：process 需要 --config <config.json>');
    printHelp();
    return 1;
  }
  const configPath = path.resolve(process.cwd(), String(configArg));
  if (!existsSync(configPath)) {
    console.error(`错误：找不到配置文件 ${configPath}`);
    return 1;
  }
  const rawConfig = JSON.parse(readFileSync(configPath, 'utf8'));
  if (!rawConfig.image) {
    console.error('错误：配置缺少 image 字段（输入 PNG 路径，相对于配置文件）');
    return 1;
  }
  const configDir = path.dirname(configPath);
  const imagePath = path.isAbsolute(rawConfig.image) ? rawConfig.image : path.resolve(configDir, rawConfig.image);
  if (!existsSync(imagePath)) {
    console.error(`错误：找不到输入图片 ${imagePath}`);
    return 1;
  }

  const inputBytes = readFileSync(imagePath);
  const inputSha256 = crypto.createHash('sha256').update(inputBytes).digest('hex');
  const decoded = readPNGFile(imagePath);

  const outDir = resolveOutDir(flags.out, rawConfig, configPath);
  mkdirSync(outDir, { recursive: true });

  const result = runPipeline(decoded, rawConfig, { compare: flags['no-compare'] !== true });
  const names = result.cfg.outputNames;

  writePNGFile(path.join(outDir, names.corrected), result.images.corrected);
  writePNGFile(path.join(outDir, names.clean), result.images.clean);
  writePNGFile(path.join(outDir, names.uncertainty), result.images.uncertainty);
  if (result.compare) writePNGFile(path.join(outDir, names.compare), result.compare);

  const report = {
    ...result.report,
    generatedAt: new Date().toISOString(),
    configPath,
    imagePath,
    inputSha256,
    outputFiles: {
      corrected: path.join(outDir, names.corrected),
      clean: path.join(outDir, names.clean),
      uncertainty: path.join(outDir, names.uncertainty),
      ...(result.compare ? { compare: path.join(outDir, names.compare) } : {}),
      report: path.join(outDir, names.report),
      warnings: path.join(outDir, names.warnings),
    },
  };
  writeFileSync(path.join(outDir, names.report), `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  writeFileSync(path.join(outDir, names.warnings), buildWarningsText(report), 'utf8');

  console.log(result.report.summary);
  console.log('\n输出目录：', outDir);
  for (const [key, file] of Object.entries(report.outputFiles)) {
    if (key === 'report' || key === 'warnings') continue;
    console.log(`  ${key.padEnd(12)} ${path.basename(file)}`);
  }
  console.log(`  ${'report'.padEnd(12)} ${names.report}`);
  console.log(`  ${'warnings'.padEnd(12)} ${names.warnings}`);

  const warningCount = result.report.warningCount;
  if (warningCount > 0) {
    console.log(`\n⚠ 有 ${warningCount} 个需确认区域，详见 ${names.warnings} 与 ${names.uncertainty}`);
    for (const w of result.report.warnings.filter((x) => x.severity === 'warning')) {
      console.log(`  - [${w.id}] ${w.message}`);
    }
    if (flags['strict-warnings'] === true) return 2;
  }
  return 0;
}

async function commandServe(flags) {
  const port = Number(flags.port) || 4180;
  const { startServer } = await import('../web/server.js');
  const server = startServer({ root: PACKAGE_ROOT, port });
  await new Promise((resolve) => server.once('listening', resolve));
  const actualPort = server.address().port;
  console.log(`board-clean 标注台已启动：http://127.0.0.1:${actualPort}/web/`);
  console.log('按 Ctrl+C 停止。');
}

async function main() {
  const [command, ...rest] = process.argv.slice(2);
  const flags = parseFlags(rest);
  try {
    if (command === 'gen-samples') process.exitCode = commandGenSamples(flags);
    else if (command === 'process') process.exitCode = commandProcess(flags);
    else if (command === 'serve') await commandServe(flags);
    else {
      printHelp();
      if (command) process.exitCode = 1;
    }
  } catch (err) {
    console.error(`\n处理失败：${err?.stack || err?.message || err}`);
    process.exitCode = 1;
  }
}

main();
