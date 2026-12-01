// Command-line slicer: local CSV/PLY in, report + raster out.
//
// Usage:
//   node scripts/cli.js <points.csv|points.ply> \
//     [--out dir] [--thickness 2] [--cell-size 1] [--offset 0] \
//     [--normal x,y,z] [--origin x,y,z] [--mode nearest|accumulate] \
//     [--boundary closed|half-open|open] [--pixels-per-cell 4]
//
// Everything is local: no network access, no third-party packages.

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, isAbsolute, join, resolve } from 'node:path';
import { parsePointText } from '../src/importers.js';
import { computeSlice } from '../src/slicer.js';
import { buildSliceReport, toPpm } from '../src/report.js';

function parseArgs(argv) {
  const args = { _: [] };
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token.startsWith('--')) {
      const key = token.slice(2);
      const next = argv[index + 1];
      if (next === undefined || next.startsWith('--')) {
        args[key] = true;
      } else {
        args[key] = next;
        index += 1;
      }
    } else {
      args._.push(token);
    }
  }
  return args;
}

function parseVector(text, name) {
  const parts = String(text).split(',').map(Number);
  if (parts.length !== 3 || parts.some((value) => !Number.isFinite(value))) {
    throw new TypeError(`--${name} must be three finite numbers separated by commas`);
  }
  return parts;
}

export function runCli(argv, { cwd = process.cwd() } = {}) {
  const args = parseArgs(argv);
  const input = args._[0];
  if (!input) {
    throw new TypeError('usage: cli.js <points.csv|points.ply> [options]');
  }
  const filePath = isAbsolute(input) ? input : join(cwd, input);
  const text = readFileSync(filePath, 'utf8');
  const points = parsePointText(text, input);

  const options = {
    thickness: Number(args.thickness ?? 2),
    cellSize: Number(args['cell-size'] ?? 1),
    mode: args.mode ?? 'nearest',
    boundaryRule: args.boundary ?? 'closed',
  };
  if (args.normal) options.planeNormal = parseVector(args.normal, 'normal');
  if (args.origin) options.planeOrigin = parseVector(args.origin, 'origin');
  if (args.offset !== undefined) options.planeOffset = Number(args.offset);

  const result = computeSlice(points, options);
  const mode = options.mode;
  const report = buildSliceReport({
    selection: result,
    grid: result.grid,
    mode,
    sourceName: basename(input),
  });

  const outArg = args.out ?? 'slice-output';
  const outDir = isAbsolute(outArg) ? outArg : resolve(cwd, outArg);
  mkdirSync(outDir, { recursive: true });
  const stem = basename(input).replace(/\.[^.]+$/, '');
  const reportPath = join(outDir, `${stem}.report.json`);
  const ppmPath = join(outDir, `${stem}.ppm`);
  writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`);
  writeFileSync(ppmPath, toPpm(result.grid, {
    pixelsPerCell: Number(args['pixels-per-cell'] ?? 4),
  }));

  return { reportPath, ppmPath, report, result };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  try {
    const { reportPath, ppmPath, report } = runCli(process.argv.slice(2));
    console.log(`points in slab : ${report.pointCount}`);
    console.log(`occupied cells : ${report.grid.occupiedCells} (${report.grid.columns} x ${report.grid.rows})`);
    console.log(`depth range    : ${report.depthRange.min} .. ${report.depthRange.max}`);
    console.log(`content hash   : ${report.contentHash}`);
    console.log(`report         : ${reportPath}`);
    console.log(`raster (PPM)   : ${ppmPath}`);
  } catch (error) {
    console.error(`error: ${error.message}`);
    process.exitCode = 1;
  }
}
