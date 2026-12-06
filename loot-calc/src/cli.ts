/**
 * 命令行入口：
 *   node --experimental-strip-types src/cli.ts <表.json> [--scenario 名称]
 *        [--target 奖励编号] [--no-path]
 *
 * 不指定 --scenario 时使用表内第一个场景；场景名可用 "." 表示不用预置场景，
 * 此时必须通过 --boxes A,B,C 等参数现场指定（见 README）。
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { TableError, validateTable, validateScenario } from './validate.js';
import { initialState } from './engine.js';
import { computeDistribution } from './distribution.js';
import { findPath, PathNotFoundError } from './pathfinder.js';
import {
  renderHeader,
  renderPath,
  renderStep,
  renderTerminals,
} from './report.js';
import type { ScenarioInput } from './types.js';

interface CliArgs {
  tablePath?: string;
  scenario?: string;
  target?: number;
  noPath: boolean;
  boxes?: string[];
  initialEquipment: number[];
  counters: Record<string, number>;
}

function parseArgs(argv: string[]): CliArgs {
  const args: CliArgs = { noPath: false, initialEquipment: [], counters: {} };
  const rest: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === undefined) continue;
    const next = (): string => {
      const v = argv[++i];
      if (v === undefined) throw new TableError(`参数 ${a} 缺少值`);
      return v;
    };
    switch (a) {
      case '--scenario':
        args.scenario = next();
        break;
      case '--target':
        args.target = Number(next());
        break;
      case '--no-path':
        args.noPath = true;
        break;
      case '--boxes':
        args.boxes = next().split(',').map((s) => s.trim()).filter(Boolean);
        break;
      case '--initial-equipment':
        args.initialEquipment = next()
          .split(',')
          .map((s) => Number(s.trim()))
          .filter((n) => !Number.isNaN(n));
        break;
      case '--counters':
        for (const pair of next().split(',')) {
          const [gid, raw] = pair.split('=').map((s) => s.trim());
          if (!gid || raw === undefined || !Number.isInteger(Number(raw))) {
            throw new TableError(`--counters 项 "${pair}" 格式应为 组id=整数`);
          }
          args.counters[gid] = Number(raw);
        }
        break;
      default:
        if (a.startsWith('--')) throw new TableError(`未知参数 ${a}`);
        rest.push(a);
    }
  }
  args.tablePath = rest[0];
  return args;
}

function main(): void {
  let args: CliArgs;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (e) {
    exitError(e);
    return;
  }
  if (!args.tablePath) {
    process.stderr.write('用法: cli.ts <表.json> [--scenario 名称] [--target 编号] [--no-path]\n');
    process.exit(2);
  }

  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(resolve(args.tablePath), 'utf8'));
  } catch (e) {
    exitError(new Error(`读取/解析 JSON 失败: ${(e as Error).message}`));
    return;
  }

  let table;
  try {
    table = validateTable(raw);
  } catch (e) {
    exitError(e);
    return;
  }

  let scenarioName = args.scenario ?? '';
  let scenario: ScenarioInput;
  if (args.boxes) {
    scenario = {
      boxes: args.boxes,
      initialEquipment: args.initialEquipment,
      initialCounters: args.counters,
      pathTarget: args.target,
    };
    scenarioName = '(命令行临时场景)';
    try {
      validateScenario(scenario, scenarioName, table.boxIndex, new Set(table.groups.map((g) => g.id)));
    } catch (e) {
      exitError(e);
      return;
    }
  } else {
    const names = Object.keys(table.scenarios);
    if (scenarioName === '') scenarioName = names[0] ?? '';
    const picked = table.scenarios[scenarioName];
    if (!picked) {
      exitError(
        new TableError(
          names.length
            ? `场景 "${scenarioName}" 不存在，可选: ${names.join(', ')}`
            : '表内没有任何 scenarios，且未提供 --boxes',
        ),
      );
      return;
    }
    scenario = picked;
  }

  const start = initialState(table, scenario.initialEquipment ?? [], scenario.initialCounters ?? {});
  const result = computeDistribution(table, start, scenario);
  const file = raw as Parameters<typeof renderHeader>[0];

  const out: string[] = [renderHeader(file, scenarioName, scenario)];
  for (const step of result.steps) out.push(renderStep(table, step));
  out.push(renderTerminals(table, result));

  const target = args.target ?? scenario.pathTarget;
  if (target !== undefined && !args.noPath) {
    try {
      const path = findPath(table, start, scenario.boxes, target);
      out.push(renderPath(path));
    } catch (e) {
      if (e instanceof PathNotFoundError) {
        out.push(`\n可行路径: ${e.message}`);
      } else {
        throw e;
      }
    }
  }

  process.stdout.write(out.join('\n') + '\n');
}

function exitError(e: unknown): void {
  if (e instanceof TableError) {
    process.stderr.write(`坏表/坏输入: ${e.message}\n`);
  } else {
    process.stderr.write(`错误: ${(e as Error).message}\n`);
  }
  process.exit(1);
}

main();
