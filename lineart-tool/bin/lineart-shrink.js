#!/usr/bin/env node
// Command-line entry point for the offline line-art shrinker.
//
//   node bin/lineart-shrink.js <input.png> <width> <height> [options]
//
// Options:
//   --out <dir>          output directory (default: ./out/<name>-<w>x<h>)
//   --mask <file.json>   protect/ignore regions (source-image pixels)
//   --visibility <0-1>   alpha floor that counts as a visible gap (default 0.25)
//   --support <px>       protection band width around line cores (default 2)
//   --strength <0-1>     how far protected pixels move toward peak (default 1)
//   --json               print the report JSON to stdout
//   --quiet              only print file paths
//
// The input file is only read. Nothing is written inside its directory unless
// --out explicitly points there.

import { readFileSync, existsSync } from 'node:fs';
import { extname, basename, join } from 'node:path';
import { runShrink, renderMarkdown } from '../src/pipeline.js';

function usage(message) {
  if (message) process.stderr.write(`error: ${message}\n\n`);
  const target = message ? process.stderr : process.stdout;
  target.write('usage: lineart-shrink <input.png> <width> <height> [options]\n');
  process.exit(message ? 2 : 0);
}

function parseArgs(argv) {
  const positional = [];
  const options = {
    out: null,
    mask: null,
    visibility: undefined,
    support: undefined,
    strength: undefined,
    json: false,
    quiet: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') usage();
    else if (arg === '--json') options.json = true;
    else if (arg === '--quiet') options.quiet = true;
    else if (arg === '--out') options.out = argv[++i];
    else if (arg === '--mask') options.mask = argv[++i];
    else if (arg === '--visibility') options.visibility = Number(argv[++i]);
    else if (arg === '--support') options.support = Number(argv[++i]);
    else if (arg === '--strength') options.strength = Number(argv[++i]);
    else if (arg.startsWith('--')) usage(`unknown option ${arg}`);
    else positional.push(arg);
  }
  if (positional.length !== 3) usage('expected <input.png> <width> <height>');
  return { positional, options };
}

const { positional, options } = parseArgs(process.argv.slice(2));
const [inputPath, widthText, heightText] = positional;
const width = Number(widthText);
const height = Number(heightText);
if (!Number.isInteger(width) || width <= 0) usage('width must be a positive integer');
if (!Number.isInteger(height) || height <= 0) usage('height must be a positive integer');
if (!existsSync(inputPath)) usage(`input not found: ${inputPath}`);
if (extname(inputPath).toLowerCase() !== '.png') usage('input must be a .png file');

const config = {};
if (options.visibility !== undefined) {
  if (!(options.visibility > 0 && options.visibility < 1)) usage('--visibility must be between 0 and 1');
  config.visibilityFloor = options.visibility;
}
if (options.support !== undefined) {
  if (!Number.isFinite(options.support) || options.support < 0) usage('--support must be a non-negative number');
  config.supportRadius = options.support;
}
if (options.strength !== undefined) {
  if (!(options.strength >= 0 && options.strength <= 1)) usage('--strength must be between 0 and 1');
  config.lineStrength = options.strength;
}

let mask = undefined;
if (options.mask) {
  mask = JSON.parse(readFileSync(options.mask, 'utf8'));
}

const stem = basename(inputPath, '.png');
const outDir = options.out ?? join(process.cwd(), 'out', `${stem}-${width}x${height}`);

const { report } = runShrink({
  input: inputPath,
  width,
  height,
  outDir,
  name: stem,
  mask,
  config,
});

if (options.json) {
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
} else if (options.quiet) {
  for (const [key, path] of Object.entries(report.files)) process.stdout.write(`${key}\t${path}\n`);
} else {
  process.stdout.write(renderMarkdown(report));
  if (!report.verdict.ok) process.exitCode = 1;
}
