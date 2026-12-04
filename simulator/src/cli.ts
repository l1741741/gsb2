#!/usr/bin/env node
/**
 * 命令行入口：离线推演并输出事件表 / JSON 结果 / 双结果对比。
 *
 * 用法：
 *   node src/cli.ts run <config.json> [--from TICK] [--to TICK]
 *       观察时间范围只影响打印，不影响推演本身（事件与全量运行完全相同）。
 *   node src/cli.ts export <config.json> [--out events.csv]
 *   node src/cli.ts diff <left.json> <right.json>
 *       对比两份已导出的 SimResult JSON，定位第一处不同事件。
 *   node src/cli.ts validate <config.json>
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { simulate } from './engine.ts';
import { validateConfig, ConfigValidationError } from './validate.ts';
import { diffResults } from './diff.ts';
import { exportEventsCsv } from './export.ts';
import type { SimConfig, SimResult } from './types.ts';

function loadConfig(path: string): SimConfig {
  const raw = readFileSync(resolve(path), 'utf8');
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(`配置文件 ${path} 不是合法 JSON：${(error as Error).message}`);
  }
  return parsed as SimConfig;
}

function loadResult(path: string): SimResult {
  return JSON.parse(readFileSync(resolve(path), 'utf8')) as SimResult;
}

function parseRange(args: string[]): { from: number; to: number } {
  const fromIndex = args.indexOf('--from');
  const toIndex = args.indexOf('--to');
  return {
    from: fromIndex >= 0 ? Number(args[fromIndex + 1]) : Number.NEGATIVE_INFINITY,
    to: toIndex >= 0 ? Number(args[toIndex + 1]) : Number.POSITIVE_INFINITY,
  };
}

function printEvents(result: SimResult, from: number, to: number): void {
  const events = result.events
    .filter((event) => event.tick >= from && event.tick <= to)
    .sort((a, b) => a.tick - b.tick || a.seq - b.seq);
  console.log('seq  tick  kind     route  window          candidate     planned  defer  detail');
  for (const event of events) {
    const detail = event.reason
      ? `${event.reason.code}: ${event.reason.message}`
      : event.kind === 'spawn'
        ? event.enemies.map((enemy) => enemy.typeId).join('+')
        : event.enemies.map((enemy) => `${enemy.typeId}#${enemy.instanceId}`).join(',');
    console.log(
      [
        String(event.seq).padEnd(4),
        String(event.tick).padEnd(6),
        event.kind.padEnd(8),
        event.routeId.padEnd(6),
        (event.windowId || '-').padEnd(15),
        (event.candidateId ?? '-').padEnd(13),
        String(event.plannedTick).padEnd(8),
        String(event.deferCount).padEnd(6),
        detail,
      ].join(' '),
    );
  }
  console.log('\n统计：', JSON.stringify(result.stats));
}

function main(): void {
  const [command, ...args] = process.argv.slice(2);
  try {
    if (command === 'validate') {
      const errors = validateConfig(loadConfig(args[0]));
      if (errors.length === 0) {
        console.log('配置合法');
      } else {
        throw new ConfigValidationError(errors);
      }
      return;
    }

    if (command === 'run') {
      const result = simulate(loadConfig(args[0]));
      const range = parseRange(args);
      printEvents(result, range.from, range.to);
      return;
    }

    if (command === 'export') {
      const result = simulate(loadConfig(args[0]));
      const csv = exportEventsCsv(result);
      const outIndex = args.indexOf('--out');
      if (outIndex >= 0) {
        writeFileSync(resolve(args[outIndex + 1]), csv, 'utf8');
        console.log(`已写出 ${args[outIndex + 1]}，共 ${result.events.length} 条事件`);
      } else {
        process.stdout.write(csv);
      }
      return;
    }

    if (command === 'diff') {
      const diff = diffResults(loadResult(args[0]), loadResult(args[1]));
      console.log(diff.message);
      if (diff.firstDifferenceIndex >= 0) {
        console.log('左侧：', JSON.stringify(diff.left));
        console.log('右侧：', JSON.stringify(diff.right));
        process.exitCode = 1;
      }
      return;
    }

    console.error('未知命令。可用：run | export | diff | validate');
    process.exitCode = 2;
  } catch (error) {
    if (error instanceof ConfigValidationError) {
      console.error(error.message);
    } else {
      console.error((error as Error).message);
    }
    process.exitCode = 1;
  }
}

main();
