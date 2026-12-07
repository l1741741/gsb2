#!/usr/bin/env node
/**
 * workshop-sim 命令行：
 *
 *   node src/cli.ts run <input.json>                      推演并把完整 Markdown 账表打到 stdout
 *   node src/cli.ts run <input.json> --out <dir>          写 <名>.ledger.md 与 <名>.report.json
 *   node src/cli.ts run <input.json> --md a.md --json a.json
 *   node src/cli.ts order <input.json> <orderId>          反查某张订单为什么没开始
 *   node src/cli.ts material <input.json> <materialId>   按物料查实存/预留/可用流水
 *   node src/cli.ts check <input.json>                    校验输入 + 不变量 + 死锁分析（CI 用）
 *
 * 也可用 npm 脚本：npm run sample / npm run check:sample。
 */
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, basename, join, resolve } from 'node:path';
import { simulate, SimValidationError } from './engine.ts';
import { renderMarkdown, renderOrderTrace, renderMaterialTrace, renderCheckSummary } from './report.ts';
import type { SimInput } from './types.ts';

const HELP = `workshop-sim — 工坊配方排产本地推演工具

用法:
  node src/cli.ts run <输入.json> [--out <目录> | --md <文件> --json <文件>]
      运行推演。不给输出参数时，完整中文账表（Markdown）输出到 stdout。
  node src/cli.ts order <输入.json> <订单编号>
      按订单反查：状态、缺料原因、争料对手、工位与实际起止、台账轨迹。
  node src/cli.ts material <输入.json> <物料编号>
      按物料输出逐笔实存/预留/可用台账与流量对账。
  node src/cli.ts check <输入.json>
      校验输入、执行不变量自检并打印死锁/阻塞摘要；自检失败退出码为 1。

示例:
  node src/cli.ts run samples/workshop-two-stations.json
  node src/cli.ts order samples/workshop-two-stations.json O6
  node src/cli.ts material samples/workshop-two-stations.json plank
  node src/cli.ts run samples/workshop-two-stations.json --out reports
`;

interface ParsedArgs {
  command: string;
  positional: string[];
  flags: Map<string, string>;
  booleans: Set<string>;
}

function parseArgs(argv: string[]): ParsedArgs {
  const [command, ...rest] = argv;
  const positional: string[] = [];
  const flags = new Map<string, string>();
  const booleans = new Set<string>();
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = rest[i + 1];
      if (next !== undefined && !next.startsWith('--')) {
        flags.set(key, next);
        i++;
      } else {
        booleans.add(key);
      }
    } else {
      positional.push(a);
    }
  }
  return { command: command ?? 'help', positional, flags, booleans };
}

function loadInput(pathArg: string): SimInput {
  const path = resolve(pathArg);
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (err) {
    throw new Error(`无法读取输入文件 ${path}：${(err as Error).message}`);
  }
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch (err) {
    throw new Error(`输入文件不是合法 JSON（${path}）：${(err as Error).message}`);
  }
  return data as SimInput;
}

function stemOf(pathArg: string): string {
  return basename(pathArg).replace(/\.json$/i, '');
}

function main(): number {
  const parsed = parseArgs(process.argv.slice(2));
  if (parsed.command === 'help' || parsed.booleans.has('help') || parsed.flags.has('help')) {
    process.stdout.write(HELP);
    return 0;
  }

  try {
    if (parsed.command === 'run') {
      const inputPath = parsed.positional[0];
      if (!inputPath) {
        process.stderr.write('缺少输入文件路径。\n\n');
        process.stdout.write(HELP);
        return 2;
      }
      const input = loadInput(inputPath);
      const report = simulate(input);
      const md = renderMarkdown(inputPath, report);
      const json = JSON.stringify(report, null, 2);

      const outDir = parsed.flags.get('out');
      const mdPath = parsed.flags.get('md');
      const jsonPath = parsed.flags.get('json');

      if (outDir) {
        mkdirSync(outDir, { recursive: true });
        const stem = stemOf(inputPath);
        const mdTarget = mdPath ?? join(outDir, `${stem}.ledger.md`);
        const jsonTarget = jsonPath ?? join(outDir, `${stem}.report.json`);
        writeFileSync(mdTarget, md, 'utf8');
        writeFileSync(jsonTarget, json, 'utf8');
        process.stdout.write(`${renderCheckSummary(report)}\n\n已写出：\n  ${resolve(mdTarget)}\n  ${resolve(jsonTarget)}\n`);
        return report.invariants.ok ? 0 : 1;
      }
      if (mdPath || jsonPath) {
        if (mdPath) {
          mkdirSync(dirname(resolve(mdPath)), { recursive: true });
          writeFileSync(mdPath, md, 'utf8');
        }
        if (jsonPath) {
          mkdirSync(dirname(resolve(jsonPath)), { recursive: true });
          writeFileSync(jsonPath, json, 'utf8');
        }
        process.stdout.write(`${renderCheckSummary(report)}\n\n已写出：${mdPath ? `\n  ${resolve(mdPath)}` : ''}${jsonPath ? `\n  ${resolve(jsonPath)}` : ''}\n`);
        return report.invariants.ok ? 0 : 1;
      }

      process.stdout.write(md + '\n');
      return report.invariants.ok ? 0 : 1;
    }

    if (parsed.command === 'order') {
      const [inputPath, orderId] = parsed.positional;
      if (!inputPath || !orderId) {
        process.stderr.write('用法：node src/cli.ts order <输入.json> <订单编号>\n');
        return 2;
      }
      const report = simulate(loadInput(inputPath));
      process.stdout.write(renderOrderTrace(report, orderId) + '\n');
      return report.invariants.ok ? 0 : 1;
    }

    if (parsed.command === 'material') {
      const [inputPath, materialId] = parsed.positional;
      if (!inputPath || !materialId) {
        process.stderr.write('用法：node src/cli.ts material <输入.json> <物料编号>\n');
        return 2;
      }
      const report = simulate(loadInput(inputPath));
      process.stdout.write(renderMaterialTrace(report, materialId) + '\n');
      return report.invariants.ok ? 0 : 1;
    }

    if (parsed.command === 'check') {
      const inputPath = parsed.positional[0];
      if (!inputPath) {
        process.stderr.write('缺少输入文件路径。\n');
        return 2;
      }
      const report = simulate(loadInput(inputPath));
      process.stdout.write(renderCheckSummary(report) + '\n');
      return report.invariants.ok ? 0 : 1;
    }

    process.stderr.write(`未知命令：${parsed.command}\n\n`);
    process.stdout.write(HELP);
    return 2;
  } catch (err) {
    if (err instanceof SimValidationError) {
      process.stderr.write(`输入校验失败：\n${err.message}\n`);
      return 2;
    }
    process.stderr.write(`推演失败：${(err as Error).stack ?? String(err)}\n`);
    return 1;
  }
}

process.exitCode = main();
