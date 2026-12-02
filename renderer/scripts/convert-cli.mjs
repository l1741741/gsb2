#!/usr/bin/env node
// 本地 PNG 深色化转换 CLI：
//   node scripts/convert-cli.mjs --input page.png --regions regions.json \
//     --output page-dark.png [--map map.png] [--report report.json] [--probe 123,456]
// 不联网、不依赖第三方包；只读输入文件，从不修改原文件。
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { decodePNG, encodePNG } from '../src/png-codec.js';
import { parseRegionsJSON, normalizeRegions } from '../src/regions.js';
import { convertImage, probePixel } from '../src/darkify.js';
import { SoftwareCanvas } from '../src/software-canvas.js';
import { drawRegionMap } from '../src/region-map.js';

function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '--help' || token === '-h') args.help = true;
    else if (token.startsWith('--')) {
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

const HELP = `馆藏页深色预览转换工具（本地 PNG，无 OCR）

用法:
  node scripts/convert-cli.mjs --input <原图.png> [选项]

选项:
  --regions <regions.json>   区域标注文件（library-darkify/regions@1）；缺省则全图默认深色化
  --output <out.png>         深色预览输出 PNG（默认 <input>-dark.png）
  --map <map.png>            同时输出处理区域图（含区域/交叉/低对比提示）
  --report <report.json>     输出分析报告（对比度、提示瓦片、交叉关系）
  --probe <x,y>              输出指定原坐标点的源/输出 RGBA 与覆盖区域
  --boost <0..1>             局部细节补偿强度（默认 0.55）
  --radius <px>              局部模糊半径（默认按图像尺寸自适应）
  -h, --help                 显示本帮助

示例:
  node scripts/convert-cli.mjs --input examples/library-page.png \\
    --regions examples/regions.json --output examples/library-page-dark.png \\
    --map examples/library-page-map.png --report examples/library-page-report.json
`;

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    process.stdout.write(HELP);
    return;
  }
  if (!args.input) {
    process.stderr.write('错误：缺少 --input <原图.png>\n\n' + HELP);
    process.exit(2);
  }

  const inputPath = resolve(args.input);
  const image = decodePNG(readFileSync(inputPath));

  let regionDoc = null;
  let rawRegions = [];
  if (args.regions) {
    const regionsPath = resolve(args.regions);
    regionDoc = parseRegionsJSON(readFileSync(regionsPath, 'utf8'));
    // 区域文件声明的尺寸必须与输入一致（坐标才能回到原坐标）
    if (regionDoc.image.width && (regionDoc.image.width !== image.width || regionDoc.image.height !== image.height)) {
      throw new Error(
        `区域文件对应图像尺寸 ${regionDoc.image.width}×${regionDoc.image.height}，` +
        `与输入 ${image.width}×${image.height} 不一致`,
      );
    }
    rawRegions = regionDoc.regions;
  }

  const options = {};
  if (args.boost !== undefined && args.boost !== true) options.boost = Number(args.boost);
  if (args.radius !== undefined && args.radius !== true) options.localRadius = Number(args.radius);

  const started = Date.now();
  const { output, report } = convertImage(image, rawRegions, options);
  const elapsed = Date.now() - started;

  const outputPath = resolve(args.output ?? inputPath.replace(/\.png$/i, '') + '-dark.png');
  writeFileSync(outputPath, encodePNG({ width: image.width, height: image.height, data: output.data }));

  if (args.map) {
    const mapCanvas = new SoftwareCanvas(image.width, image.height);
    drawRegionMap(mapCanvas, {
      width: image.width,
      height: image.height,
      regions: report.regions,
      hints: report.hints,
      overlaps: report.overlaps,
      legend: true,
      scale: 1,
    });
    writeFileSync(resolve(args.map), encodePNG(mapCanvas.toImage()));
  }

  if (args.report) {
    writeFileSync(resolve(args.report), JSON.stringify(report, null, 2) + '\n');
  }

  if (args.probe && args.probe !== true) {
    const [x, y] = String(args.probe).split(',').map(Number);
    if (!Number.isFinite(x) || !Number.isFinite(y)) throw new Error('--probe 格式应为 x,y');
    const normalized = normalizeRegions(rawRegions, { imageWidth: image.width, imageHeight: image.height });
    const probe = probePixel(image, output.data, normalized, x, y);
    process.stdout.write(JSON.stringify(probe, null, 2) + '\n');
  }

  process.stdout.write(
    [
      `✓ 转换完成（${elapsed} ms）`,
      `  输入: ${inputPath}（${image.width}×${image.height}，原文件未修改）`,
      `  输出: ${outputPath}`,
      `  区域: ${report.summary.regionCount}（文字 ${report.summary.textCount} / 照片 ${report.summary.photoCount} / 不转换 ${report.summary.keepCount}）`,
      `  交叉: ${report.summary.overlapCount} 组；低对比提示瓦片: ${report.summary.hintCount}（转换后仍不达标 ${report.summary.stillLowContrastCount}）`,
      args.map ? `  区域图: ${resolve(args.map)}` : null,
      args.report ? `  报告: ${resolve(args.report)}` : null,
    ].filter(Boolean).join('\n') + '\n',
  );
}

try {
  main();
} catch (error) {
  process.stderr.write(`错误: ${error.message}\n`);
  process.exit(1);
}
