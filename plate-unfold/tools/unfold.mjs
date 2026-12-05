#!/usr/bin/env node
// Command-line front end: analyse an OBJ, then write one SVG per plate, a CSV
// dimension table and a JSON report. Plate IDs, units and directions come from
// the single analysis result used by every output.

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { analyze } from '../src/analyze.js';
import { dimensionTableCsv, plateToSvg, reportJson, svgFileName } from '../src/exporters.js';

const USAGE = `Usage: node tools/unfold.mjs <model.obj> [options]

Options:
  --tolerance <mm>            positional weld tolerance (default 0.05)
  --angle <degrees>           coplanarity tolerance between neighbours (default 0.5)
  --up <x,y,z>                reference up direction (default 0,1,0)
  --units <label>             unit label written to SVG and table (default mm)
  --out <dir>                 output directory (default ./out/<model>)
  --no-svg                    skip SVG files
  --help                      show this message

Outputs: <plate>.svg, dimensions.csv, report.json`;

export function parseArgs(argv) {
  const options = { input: null, out: null, tolerance: undefined, angle: undefined, up: undefined, units: undefined, svg: true };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    switch (arg) {
      case '--help':
      case '-h':
        options.help = true;
        break;
      case '--tolerance':
        options.tolerance = Number(argv[++i]);
        break;
      case '--angle':
        options.angle = Number(argv[++i]);
        break;
      case '--up': {
        const value = argv[++i] ?? '';
        const parts = value.split(',').map(Number);
        if (parts.length !== 3 || parts.some((v) => !Number.isFinite(v))) throw new Error(`--up expects x,y,z; got "${value}"`);
        options.up = parts;
        break;
      }
      case '--units':
        options.units = argv[++i];
        break;
      case '--out':
        options.out = argv[++i];
        break;
      case '--no-svg':
        options.svg = false;
        break;
      default:
        if (arg.startsWith('-')) throw new Error(`unknown option ${arg}`);
        if (options.input) throw new Error(`unexpected argument ${arg}`);
        options.input = arg;
    }
  }
  return options;
}

export function run(argv, { log = console.log } = {}) {
  const args = parseArgs(argv);
  if (args.help || !args.input) {
    log(USAGE);
    return { help: true };
  }
  const text = readFileSync(args.input, 'utf8');
  const name = basename(args.input, '.obj');
  const analysis = analyze(text, {
    name,
    ...(args.tolerance !== undefined ? { tolerance: args.tolerance } : {}),
    ...(args.angle !== undefined ? { angleToleranceDeg: args.angle } : {}),
    ...(args.up ? { referenceUp: args.up } : {}),
    ...(args.units ? { units: args.units } : {}),
  });
  const outDir = resolve(args.out ?? join(dirname(resolve(args.input)), '..', 'out', name));
  mkdirSync(outDir, { recursive: true });

  const written = [];
  if (args.svg) {
    for (const plate of analysis.plates) {
      const file = join(outDir, svgFileName(plate));
      writeFileSync(file, plateToSvg(plate));
      written.push(file);
    }
  }
  const csvFile = join(outDir, 'dimensions.csv');
  writeFileSync(csvFile, dimensionTableCsv(analysis));
  written.push(csvFile);
  const reportFile = join(outDir, 'report.json');
  writeFileSync(reportFile, `${JSON.stringify(reportJson(analysis), null, 2)}\n`);
  written.push(reportFile);

  log(`model: ${name} (${analysis.report.inputStats.rawFaceCount} faces)`);
  log(`plates: ${analysis.plates.map((plate) => plate.id).join(', ') || '(none)'}`);
  for (const issue of analysis.report.issues) {
    log(`  [${issue.type}] faces ${issue.faces.join(', ')} — ${issue.resolution}`);
  }
  for (const file of written) log(`wrote ${file}`);
  return { analysis, written, outDir };
}

const invokedDirectly = process.argv[1] && resolve(process.argv[1]) === resolve(new URL(import.meta.url).pathname);
if (invokedDirectly) {
  try {
    run(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
}
