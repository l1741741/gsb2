#!/usr/bin/env node
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { decodePng, encodePng } from './png.js';
import { createAlignment, downscalePlain, downscalePreserveLines } from './downscale.js';
import { analyzeConnectivity } from './qc.js';
import { composeDiff, composePreview } from './report.js';
import { sampleSuite } from './samples.js';

const ALIGNMENT_CONVENTION = 'source occupies continuous rect [0,w]x[0,h]; '
  + 'target pixel (tx,ty) covers [tx*w/tw,(tx+1)*w/tw) x [ty*h/th,(ty+1)*h/th); '
  + 'source pixel (sx,sy) center (sx+0.5,sy+0.5) maps to target '
  + '(floor((sx+0.5)*tw/sw), floor((sy+0.5)*th/sh)); corners are aligned';

const USAGE = `Usage:
  node src/cli.js <input.png> (--size WxH | --scale N) --out DIR [options]
  node src/cli.js --make-samples --out DIR

Options:
  --size WxH           target pixel size, e.g. --size 16x16
  --scale N            shrink factor; target = round(source/N) per axis
  --out DIR            output directory (created if missing)
  --regions FILE       JSON with "protect" and "ignore" rect lists
                       (rects are source-space: {"x","y","w","h"} or [x,y,w,h])
  --threshold N        alpha threshold for connectivity QA (default 16)
  --contrast N         local-contrast divisor for line detection (default 48)
  --min-component N    ignore source components smaller than N px (default 1)
  --fail-on-break      exit with code 2 when the preserved result has breaks
  --make-samples       write the procedural sample suite instead of downscaling
`;

function parseArgs(argv) {
  const options = {
    positional: [],
    threshold: 16,
    contrast: 48,
    minComponentSize: 1,
    makeSamples: false,
    failOnBreak: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    switch (arg) {
      case '--size': options.size = argv[++i]; break;
      case '--scale': options.scale = Number(argv[++i]); break;
      case '--out': options.out = argv[++i]; break;
      case '--regions': options.regions = argv[++i]; break;
      case '--threshold': options.threshold = Number(argv[++i]); break;
      case '--contrast': options.contrast = Number(argv[++i]); break;
      case '--min-component': options.minComponentSize = Number(argv[++i]); break;
      case '--make-samples': options.makeSamples = true; break;
      case '--fail-on-break': options.failOnBreak = true; break;
      case '--help': options.help = true; break;
      default:
        if (arg.startsWith('--')) throw new Error(`unknown option: ${arg}`);
        options.positional.push(arg);
    }
  }
  return options;
}

function makeSamples(outDir) {
  mkdirSync(outDir, { recursive: true });
  for (const [name, raster] of sampleSuite()) {
    const file = path.join(outDir, `${name}.png`);
    writeFileSync(file, encodePng(raster));
    console.log(`wrote ${file} (${raster.width}x${raster.height})`);
  }
}

function loadRegions(file) {
  if (!file) return { protect: [], ignore: [] };
  const parsed = JSON.parse(readFileSync(file, 'utf8'));
  return {
    protect: Array.isArray(parsed.protect) ? parsed.protect : [],
    ignore: Array.isArray(parsed.ignore) ? parsed.ignore : [],
  };
}

function qcForReport(qc) {
  return {
    threshold: qc.threshold,
    summary: qc.summary,
    breaks: qc.breaks,
    components: qc.components,
    markerPixels: qc.markerPixels,
  };
}

function run(argv) {
  const options = parseArgs(argv);
  if (options.help) {
    process.stdout.write(USAGE);
    return 0;
  }
  if (options.makeSamples) {
    if (!options.out) throw new Error('--make-samples requires --out DIR');
    makeSamples(options.out);
    return 0;
  }

  const input = options.positional[0];
  if (!input) throw new Error('missing input PNG path');
  if (!options.out) throw new Error('missing --out DIR');
  const source = decodePng(readFileSync(input));

  let targetWidth;
  let targetHeight;
  if (options.size) {
    const match = /^(\d+)x(\d+)$/.exec(options.size);
    if (!match) throw new Error(`invalid --size "${options.size}", expected WxH`);
    targetWidth = Number(match[1]);
    targetHeight = Number(match[2]);
  } else if (Number.isFinite(options.scale) && options.scale > 0) {
    targetWidth = Math.max(1, Math.round(source.width / options.scale));
    targetHeight = Math.max(1, Math.round(source.height / options.scale));
  } else {
    throw new Error('provide --size WxH or --scale N');
  }

  const regions = loadRegions(options.regions);
  const plain = downscalePlain(source, targetWidth, targetHeight);
  const preserved = downscalePreserveLines(source, targetWidth, targetHeight, {
    contrast: options.contrast,
    protect: regions.protect,
  });
  const qcOptions = {
    threshold: options.threshold,
    ignore: regions.ignore,
    minComponentSize: options.minComponentSize,
  };
  const qcPreserved = analyzeConnectivity(source, preserved, qcOptions);
  const qcPlain = analyzeConnectivity(source, plain, qcOptions);

  mkdirSync(options.out, { recursive: true });
  writeFileSync(path.join(options.out, 'result.png'), encodePng(preserved));
  writeFileSync(path.join(options.out, 'plain.png'), encodePng(plain));
  writeFileSync(path.join(options.out, 'preview.png'), encodePng(composePreview(plain, preserved)));
  writeFileSync(path.join(options.out, 'diff.png'), encodePng(composeDiff(plain, preserved, qcPreserved.markerPixels)));

  const alignment = createAlignment(source.width, source.height, targetWidth, targetHeight);
  const report = {
    input: path.basename(input),
    generatedBy: 'linetool (offline line-art downscale + QA)',
    alignment: {
      convention: ALIGNMENT_CONVENTION,
      sourceWidth: alignment.sourceWidth,
      sourceHeight: alignment.sourceHeight,
      targetWidth: alignment.targetWidth,
      targetHeight: alignment.targetHeight,
      scaleX: alignment.scaleX,
      scaleY: alignment.scaleY,
    },
    options: {
      threshold: options.threshold,
      contrast: options.contrast,
      minComponentSize: options.minComponentSize,
    },
    regions,
    outputs: {
      result: 'result.png (line-preserving, actual pixel size)',
      plain: 'plain.png (plain area-average, actual pixel size)',
      preview: 'preview.png (magnified side-by-side on checkerboard: left plain, right preserved)',
      diff: 'diff.png (alpha difference x4, red = break markers of the preserved result)',
    },
    qualityControl: {
      preserved: qcForReport(qcPreserved),
      plain: qcForReport(qcPlain),
    },
  };
  writeFileSync(path.join(options.out, 'report.json'), `${JSON.stringify(report, null, 2)}\n`);

  const s = qcPreserved.summary;
  console.log(
    `${input} ${source.width}x${source.height} -> ${targetWidth}x${targetHeight}: `
    + `${s.componentsChecked} components, ${s.broken} broken, ${s.vanished} vanished`
    + (s.ignored ? `, ${s.ignored} ignored` : '')
    + ` (plain: ${qcPlain.summary.broken} broken, ${qcPlain.summary.vanished} vanished)`,
  );
  console.log(`outputs written to ${options.out}`);
  if (options.failOnBreak && qcPreserved.breaks.length > 0) return 2;
  return 0;
}

try {
  process.exitCode = run(process.argv.slice(2));
} catch (error) {
  console.error(`error: ${error.message}`);
  process.exitCode = 1;
}
