#!/usr/bin/env node
/**
 * Command-line entry point.
 *
 *   node src/cli.ts --job <job.json> --out <directory> [--svg] [--csv] [--json]
 *   node src/cli.ts --job <job.json> --print-json
 *
 * Input is a declarative job file (see src/job.ts). Outputs are written with fixed
 * names derived from the input file, so two runs on the same input produce the
 * same files.
 */

import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { basename, dirname, extname, resolve } from 'node:path';
import { runJob, type JobInput } from './job.ts';
import { buildExportDocument, lineCsv, renderSVG } from './export.ts';

interface CliOptions {
  jobPath?: string;
  outDir?: string;
  printJson: boolean;
  svg: boolean;
  csv: boolean;
  json: boolean;
  showHeights: boolean;
}

function parseArgs(argv: string[]): CliOptions {
  const options: CliOptions = {
    printJson: false,
    svg: false,
    csv: false,
    json: false,
    showHeights: true,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    switch (arg) {
      case '--job': options.jobPath = argv[++index]; break;
      case '--out': options.outDir = argv[++index]; break;
      case '--print-json': options.printJson = true; break;
      case '--svg': options.svg = true; break;
      case '--csv': options.csv = true; break;
      case '--json': options.json = true; break;
      case '--no-heights': options.showHeights = false; break;
      default:
        throw new Error(`unknown argument: ${arg}`);
    }
  }
  return options;
}

async function main(argv: string[]): Promise<number> {
  let options: CliOptions;
  try {
    options = parseArgs(argv);
  } catch (error) {
    process.stderr.write(`${(error as Error).message}\nusage: node src/cli.ts --job <job.json> --out <dir> [--svg] [--csv] [--json] [--print-json]\n`);
    return 2;
  }
  if (!options.jobPath) {
    process.stderr.write('usage: node src/cli.ts --job <job.json> --out <dir> [--svg] [--csv] [--json] [--print-json]\n');
    return 2;
  }

  let job: JobInput;
  try {
    job = JSON.parse(await readFile(options.jobPath, 'utf8')) as JobInput;
  } catch (error) {
    process.stderr.write(`cannot read job ${options.jobPath}: ${(error as Error).message}\n`);
    return 1;
  }

  let result;
  try {
    result = runJob(job);
  } catch (error) {
    process.stderr.write(`invalid job ${options.jobPath}: ${(error as Error).message}\n`);
    return 1;
  }

  if (options.printJson) {
    process.stdout.write(`${JSON.stringify(buildExportDocument(result), null, 2)}\n`);
    return 0;
  }

  const stem = basename(options.jobPath, extname(options.jobPath));
  const outDir = resolve(options.outDir ?? dirname(options.jobPath));
  await mkdir(outDir, { recursive: true });

  const wantSvg = options.svg || !(options.csv || options.json);
  const wantCsv = options.csv || !(options.svg || options.json);
  const wantJson = options.json || !(options.svg || options.csv);
  const written: string[] = [];

  if (wantSvg) {
    const path = resolve(outDir, `${stem}.svg`);
    await writeFile(path, renderSVG(result, { showHeights: options.showHeights, showGrid: true, showMarkers: true }), 'utf8');
    written.push(path);
  }
  if (wantCsv) {
    const path = resolve(outDir, `${stem}.lines.csv`);
    await writeFile(path, lineCsv(result), 'utf8');
    written.push(path);
  }
  if (wantJson) {
    const path = resolve(outDir, `${stem}.analysis.json`);
    await writeFile(path, `${JSON.stringify(buildExportDocument(result), null, 2)}\n`, 'utf8');
    written.push(path);
  }

  for (const path of written) process.stdout.write(`wrote ${path}\n`);
  process.stdout.write(`levels=${result.levels.join(',')} lines=${result.summary.contourLines} closed=${result.summary.closedLines} open=${result.summary.openLines} missingCells=${result.summary.missingCells}\n`);
  for (const warning of result.warnings) process.stdout.write(`warning: ${warning}\n`);
  return 0;
}

main(process.argv.slice(2)).then((code) => {
  process.exitCode = code;
}).catch((error: unknown) => {
  process.stderr.write(`${(error as Error).stack ?? String(error)}\n`);
  process.exitCode = 1;
});
