import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { runScenario, ScenarioError } from './engine.ts';
import { formatEventReport, formatPointReport } from './report.ts';

interface CliOptions {
  scenarioPath: string;
  timePoints: number[];
  atFromArgs: string[];
  json: boolean;
  print: 'both' | 'events' | 'points';
  exportDir: string | null;
}

const USAGE = `Usage: node src/cli.ts <scenario.json> [options]

Options:
  --at <list>        Comma-separated integer milliseconds, e.g. --at 0,1499,1500
                     (also accepts repeated --at flags: --at 0 --at 1500)
  --events           Print only the per-event work sheet
  --points           Print only the per-time-point reconciliation sheet
  --json             Print one machine-readable JSON document instead of text
  --export <dir>     Write events.txt, points.txt and report.json into <dir>
  -h, --help         Show this help text

Exit codes:
  0  scenario simulated (warnings may still be printed)
  1  scenario failed validation (diagnostics are printed, nothing is simulated)
  2  bad command line
`;

function parseCli(argv: string[]): CliOptions {
  let scenarioPath: string | null = null;
  const atFromArgs: string[] = [];
  let json = false;
  let print: CliOptions['print'] = 'both';
  let exportDir: string | null = null;

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!;
    if (arg === '-h' || arg === '--help') {
      process.stdout.write(USAGE);
      process.exit(0);
    }
    if (arg === '--json') {
      json = true;
      continue;
    }
    if (arg === '--events') {
      print = 'events';
      continue;
    }
    if (arg === '--points') {
      print = 'points';
      continue;
    }
    if (arg.startsWith('--export=')) {
      exportDir = arg.slice('--export='.length);
      continue;
    }
    if (arg === '--export') {
      const value = argv[index + 1];
      if (value === undefined) throw new CliError('--export requires a directory');
      exportDir = value;
      index += 1;
      continue;
    }
    if (arg.startsWith('--at=')) {
      atFromArgs.push(arg.slice('--at='.length));
      continue;
    }
    if (arg === '--at') {
      const value = argv[index + 1];
      if (value === undefined) throw new CliError('--at requires integer milliseconds');
      atFromArgs.push(value);
      index += 1;
      continue;
    }
    if (arg.startsWith('-')) throw new CliError(`unknown option: ${arg}`);
    if (scenarioPath !== null) throw new CliError(`unexpected extra argument: ${arg}`);
    scenarioPath = arg;
  }

  if (scenarioPath === null) throw new CliError('a scenario JSON path is required');
  if (json && print !== 'both') throw new CliError('--json cannot be combined with --events/--points');
  if (exportDir !== null && json) throw new CliError('--export writes all three files; do not combine with --json');

  const timePoints = parseTimePoints(atFromArgs);
  return { scenarioPath, timePoints, atFromArgs, json, print, exportDir };
}

class CliError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CliError';
  }
}

function parseTimePoints(raw: string[]): number[] {
  const values: number[] = [];
  for (const chunk of raw) {
    for (const piece of chunk.split(',')) {
      const text = piece.trim();
      if (text === '') continue;
      if (!/^\d+$/.test(text)) throw new CliError(`--at values must be integer milliseconds (got "${text}")`);
      values.push(Number.parseInt(text, 10));
    }
  }
  return [...new Set(values)].sort((a, b) => a - b);
}

function loadScenario(path: string): unknown {
  const absolute = resolve(path);
  let text: string;
  try {
    text = readFileSync(absolute, 'utf8');
  } catch (error) {
    throw new CliError(`cannot read ${path}: ${(error as Error).message}`);
  }
  try {
    return JSON.parse(text) as unknown;
  } catch (error) {
    throw new CliError(`cannot parse ${path} as JSON: ${(error as Error).message}`);
  }
}

function main(argv: string[]): number {
  let options: CliOptions;
  try {
    options = parseCli(argv);
  } catch (error) {
    if (error instanceof CliError) {
      process.stderr.write(`error: ${error.message}\n\n${USAGE}`);
      return 2;
    }
    throw error;
  }

  let raw: unknown;
  try {
    raw = loadScenario(options.scenarioPath);
  } catch (error) {
    if (error instanceof CliError) {
      process.stderr.write(`error: ${error.message}\n`);
      return 2;
    }
    throw error;
  }

  const title = options.scenarioPath;
  let result;
  try {
    result = runScenario(raw, { timePoints: options.timePoints });
  } catch (error) {
    if (error instanceof ScenarioError) {
      process.stderr.write(`Scenario did not simulate.\n${error.message}\n`);
      return 1;
    }
    throw error;
  }

  const diagnostics = result.diagnostics;
  for (const diagnostic of diagnostics) {
    const stream = diagnostic.severity === 'error' ? process.stderr : process.stderr;
    stream.write(
      `[${diagnostic.severity}] ${diagnostic.code} at ${diagnostic.path}: ${diagnostic.message}\n`,
    );
  }
  if (diagnostics.some((diagnostic) => diagnostic.severity === 'error')) {
    process.stderr.write('Cannot simulate: fix the errors above and re-run.\n');
    return 1;
  }

  const scope = options.timePoints.length > 0 ? ` @ ${options.timePoints.join(',')}ms` : '';
  const eventTitle = `state-effect event report — ${title}`;
  const pointTitle = `state-effect time-point report — ${title}${scope}`;
  const eventReport = formatEventReport(result, { title: eventTitle });
  const pointReport = formatPointReport(result, {
    title: pointTitle,
    timePoints: options.timePoints,
  });

  if (options.exportDir !== null) {
    mkdirSync(resolve(options.exportDir), { recursive: true });
    writeFileSync(resolve(options.exportDir, 'events.txt'), `${eventReport}\n`);
    writeFileSync(resolve(options.exportDir, 'points.txt'), `${pointReport}\n`);
    writeFileSync(
      resolve(options.exportDir, 'report.json'),
      `${JSON.stringify(result, null, 2)}\n`,
    );
    process.stdout.write(`wrote events.txt, points.txt and report.json to ${resolve(options.exportDir)}\n`);
  }

  if (options.json) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } else if (options.print === 'events') {
    process.stdout.write(`${eventReport}\n`);
  } else if (options.print === 'points') {
    process.stdout.write(`${pointReport}\n`);
  } else {
    process.stdout.write(`${eventReport}\n\n${pointReport}\n`);
  }
  return 0;
}

const exitCode = main(process.argv.slice(2));
process.exitCode = exitCode;
