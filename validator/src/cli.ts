#!/usr/bin/env node
/**
 * 本地关卡校验器 CLI。
 *
 * 用法：
 *   node dist/src/cli.js validate <level.json> [--set path=value]... [--json] [--trace]
 *   node dist/src/cli.js compare  <level.json> [--a path=value]... [--b path=value]... [--json]
 *
 * 覆盖路径支持点号与 id 下标，例如：
 *   --set 'barriers[gate].schedule.phase=6'
 *   --set 'platforms[lift].motion.period=10'
 */

import { readFile } from 'node:fs/promises';
import process from 'node:process';
import { parseLevelJsonText, parseLevel, applyOverride, LevelValidationError } from './level.js';
import { validateLevel } from './validate.js';
import { formatReport, formatCompare } from './report-text.js';
import type { LevelFile, ValidationReport } from './types.js';

interface ParsedArgs {
  command: string;
  file: string;
  sets: string[];
  aSets: string[];
  bSets: string[];
  json: boolean;
  trace: boolean;
}

function parseArgs(argv: string[]): ParsedArgs {
  const args = argv.slice(2);
  const command = args[0];
  if (command !== 'validate' && command !== 'compare') {
    throw new Error(`未知命令：${String(command)}。支持 validate / compare`);
  }
  const file = args[1];
  if (!file || file.startsWith('--')) throw new Error('缺少关卡 JSON 路径');

  const out: ParsedArgs = { command, file, sets: [], aSets: [], bSets: [], json: false, trace: false };
  for (let i = 2; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--json') out.json = true;
    else if (arg === '--trace') out.trace = true;
    else if (arg === '--set') {
      const v = args[++i];
      if (!v) throw new Error('--set 需要 path=value 参数');
      out.sets.push(v);
    } else if (arg === '--a') {
      const v = args[++i];
      if (!v) throw new Error('--a 需要 path=value 参数');
      out.aSets.push(v);
    } else if (arg === '--b') {
      const v = args[++i];
      if (!v) throw new Error('--b 需要 path=value 参数');
      out.bSets.push(v);
    } else if (arg.startsWith('--')) {
      throw new Error(`未知选项：${arg}`);
    } else {
      throw new Error(`多余参数：${arg}`);
    }
  }
  return out;
}

async function loadLevel(file: string, sets: string[]): Promise<LevelFile> {
  const text = await readFile(file, 'utf8');
  let level = parseLevelJsonText(text, file);
  for (const assignment of sets) {
    level = applyOverride(level, assignment);
    // 覆盖后重新校验结构（例如把 phase 改成非法值）
    level = parseLevel(level);
  }
  return level;
}

function writeStdout(text: string): Promise<void> {
  return new Promise((resolve, reject) => {
    process.stdout.write(text, (err) => (err ? reject(err) : resolve()));
  });
}

function writeStderrAndExit(message: string, code: number): void {
  process.stderr.write(message, () => process.exit(code));
}

async function main(): Promise<number> {
  const args = parseArgs(process.argv);

  if (args.command === 'validate') {
    const level = await loadLevel(args.file, args.sets);
    const report = validateLevel(level);
    if (args.json) {
      await writeStdout(JSON.stringify(report, null, 2) + '\n');
    } else {
      await writeStdout(formatReport(report, { trace: args.trace }) + '\n');
    }
    // 退出码：found=0；impossible=2（关卡确证不可通过）；search-limited=3；配置错误=1
    return report.verdict === 'found' ? 0 : report.verdict === 'impossible' ? 2 : 3;
  }

  // compare
  const baseText = await readFile(args.file, 'utf8');
  let levelA = parseLevelJsonText(baseText, args.file);
  let levelB = parseLevelJsonText(baseText, args.file);
  for (const s of args.aSets) levelA = parseLevel(applyOverride(levelA, s));
  for (const s of args.bSets) levelB = parseLevel(applyOverride(levelB, s));

  const reportA: ValidationReport = validateLevel(levelA);
  const reportB: ValidationReport = validateLevel(levelB);

  if (args.json) {
    await writeStdout(
      JSON.stringify({ file: args.file, aSets: args.aSets, bSets: args.bSets, a: reportA, b: reportB }, null, 2) + '\n',
    );
  } else {
    await writeStdout(formatCompare(args.file, reportA, reportB, args.aSets, args.bSets) + '\n');
  }
  // A 原样 + B 变体：以 B 的结论决定退出码，便于脚本串联
  return reportB.verdict === 'found' ? 0 : reportB.verdict === 'impossible' ? 2 : 3;
}

main()
  .then((code) => process.exit(code))
  .catch((err: unknown) => {
    if (err instanceof LevelValidationError) {
      writeStderrAndExit(`关卡配置错误：${err.message}\n`, 1);
    } else {
      writeStderrAndExit(`校验器运行失败：${(err as Error).stack ?? String(err)}\n`, 1);
    }
  });
