#!/usr/bin/env node
// Offline line-art shrinker CLI.
//
// Usage:
//   node tools/lineart/cli.js shrink <input.png> --width 64 --height 64 [options]
//   node tools/lineart/cli.js sample <sample-id> --width 41 --height 27 [options]
//   node tools/lineart/cli.js samples
//
// Options:
//   --out <dir>            output directory (default: <input>.lineart)
//   --regions <file.json>  protect / ignore regions
//   --trim                 crop fully transparent source borders
//   --zoom <n>             preview magnification (display only, default 8)
//   --line-gain <n>        fraction of lost coverage restored, 0..1
//   --alpha-threshold <n>  connectivity threshold (default 0.35)
//   --help

import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { decodePng } from './png.js';
import { runShrink } from './pipeline.js';
import { buildSample, SAMPLES } from './samples.js';

function parseArgs(argv) {
  const positional = [];
  const flags = {};
  const valueOptions = new Set(['out', 'regions', 'zoom', 'line-gain', 'alpha-threshold', 'width', 'height']);
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token.startsWith('--')) {
      positional.push(token);
      continue;
    }
    const name = token.slice(2);
    if (name === 'trim' || name === 'help') {
      flags[name] = true;
      continue;
    }
    if (valueOptions.has(name)) {
      const value = argv[i + 1];
      if (value === undefined) throw new Error(`--${name} needs a value`);
      flags[name] = value;
      i += 1;
      continue;
    }
    throw new Error(`unknown option --${name}`);
  }
  return { positional, flags };
}

function usage() {
  process.stdout.write(`lineart-shrink: offline downscale + quality check for transparent line art

  node tools/lineart/cli.js shrink <input.png> --width N --height N [--out DIR] [--regions file.json]
  node tools/lineart/cli.js sample <id> --width N --height N [--out DIR]
  node tools/lineart/cli.js samples

Options
  --out DIR             artifact directory (default <input>.lineart)
  --regions FILE        JSON protect/ignore regions in source pixels
  --trim                crop fully transparent borders before shrinking
  --zoom N              preview magnification, display only (default 8)
  --line-gain N         fraction of lost coverage restored, 0..1 (default 1)
  --alpha-threshold N   connectivity threshold in (0,1) (default 0.35)
`);
}

function readRegions(path) {
  if (!path) return null;
  const text = readFileSync(path, 'utf8');
  return JSON.parse(text);
}

function numberFlag(flags, name, fallback) {
  const raw = flags[name];
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value)) throw new Error(`--${name} must be a number`);
  return value;
}

function summarize(report) {
  const line = report.results.linePreserving;
  const plain = report.results.plain;
  const rows = [
    `input      ${report.input.width} x ${report.input.height}  hash ${report.input.pixelHashBefore.slice(0, 16)}`,
    `target     ${report.alignment.targetSize.width} x ${report.alignment.targetSize.height}`,
    `crop       x${report.alignment.crop.x} y${report.alignment.crop.y} ${report.alignment.crop.width} x ${report.alignment.crop.height}`,
    `scale      ${report.alignment.scale.x.toFixed(4)} x ${report.alignment.scale.y.toFixed(4)}`,
    `plain      alpha mean ${plain.meanAlpha.toFixed(4)}  breaks ${plain.breaks.length}`,
    `line       alpha mean ${line.meanAlpha.toFixed(4)}  breaks ${line.breaks.length}  lifted ${line.liftedPixels}`,
    `transparent colour clean: ${report.checks.transparentPixelsClean}`,
    `source untouched: ${report.checks.sourceUntouched}`,
    `verdict    ${report.verdict}`,
  ];
  for (const finding of report.findings ?? []) rows.push(`finding    ${finding}`);
  for (const warning of report.warnings) rows.push(`warning    ${warning}`);
  return `${rows.join('\n')}\n`;
}

function main() {
  const { positional, flags } = parseArgs(process.argv.slice(2));
  if (flags.help || positional.length === 0) {
    usage();
    process.exitCode = positional.length === 0 ? 1 : 0;
    return;
  }
  const command = positional[0];
  if (command === 'samples') {
    process.stdout.write(`\n${SAMPLES.map((sample) => `  ${sample.id.padEnd(20)} ${sample.title}  ${sample.width}x${sample.height} -> ${sample.target.width}x${sample.target.height}`).join('\n')}\n\n`);
    return;
  }
  if (command !== 'shrink' && command !== 'sample') {
    throw new Error(`unknown command ${command}`);
  }
  const width = numberFlag(flags, 'width');
  const height = numberFlag(flags, 'height');
  if (!width || !height) throw new Error('--width and --height are required');
  const target = { width, height };

  const regionsConfig = readRegions(flags.regions);
  const shrinkOptions = {};
  if (flags['line-gain'] !== undefined) shrinkOptions.lineGain = numberFlag(flags, 'line-gain');
  const connectivityOptions = {};
  if (flags['alpha-threshold'] !== undefined) {
    connectivityOptions.alphaThreshold = numberFlag(flags, 'alpha-threshold');
  }
  const zoom = numberFlag(flags, 'zoom', 8);

  if (command === 'shrink') {
    const inputPath = positional[1];
    if (!inputPath) throw new Error('shrink needs an input PNG path');
    const bytes = readFileSync(inputPath);
    const sourceImage = decodePng(bytes);
    const outputDir = resolve(flags.out ?? `${inputPath}.lineart`);
    const result = runShrink({
      inputPath,
      inputBytes: bytes,
      sourceImage,
      target,
      outputDir,
      regionsConfig,
      shrinkOptions,
      connectivityOptions,
      trim: Boolean(flags.trim),
      zoom,
    });
    process.stdout.write(summarize(result.report));
    process.stdout.write(`artifacts  ${outputDir}\n`);
    if (result.report.verdict !== 'pass') process.exitCode = 2;
    return;
  }

  // sample
  const sampleId = positional[1];
  if (!sampleId) throw new Error('sample needs an id; run "samples" to list them');
  const sample = buildSample(sampleId);
  const outputDir = resolve(flags.out ?? join(import.meta.dirname, '..', '..', 'samples', 'lineart', sampleId));
  const result = runShrink({
    sourceImage: sample.image,
    target,
    outputDir,
    regionsConfig,
    shrinkOptions,
    connectivityOptions,
    trim: Boolean(flags.trim),
    zoom,
    samples: sampleId,
  });
  process.stdout.write(summarize(result.report));
  process.stdout.write(`artifacts  ${outputDir}\n`);
  if (result.report.verdict !== 'pass') process.exitCode = 2;
}

try {
  main();
} catch (error) {
  process.stderr.write(`lineart-shrink: ${error.message}\n`);
  process.exitCode = 1;
}
