#!/usr/bin/env node
/**
 * 通用回放 CLI：
 *   node scripts/replay.ts <conflicted|fixed|配置模块路径> <事件 JSON 路径>
 *
 * 事件 JSON 为 InputEvent[]，例如：
 *   [
 *     { "t": 0, "device": 0, "type": "connect" },
 *     { "t": 10, "device": 0, "type": "button", "code": "LB", "pressed": true }
 *   ]
 *
 * 输出按时间排序的触发/释放记录；也支持 --report 只输出静态分析。
 */
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { InputEngine, analyze, type InputConfig, type InputEvent } from '../src/index.ts';
import { formatRecords, formatReport } from './format.ts';

async function loadConfig(spec: string): Promise<{ name: string; config: InputConfig }> {
  if (spec === 'conflicted') {
    const mod = await import('../configs/conflicted.ts');
    return { name: 'conflicted', config: mod.conflictedConfig };
  }
  if (spec === 'fixed') {
    const mod = await import('../configs/fixed.ts');
    return { name: 'fixed', config: mod.fixedConfig };
  }
  const abs = path.resolve(process.cwd(), spec);
  const mod = await import(pathToFileURL(abs).href);
  const config = mod.config ?? mod.default ?? mod.conflictedConfig ?? mod.fixedConfig;
  if (!config || !Array.isArray(config.bindings)) {
    throw new Error(`无法从 ${spec} 加载 InputConfig（需导出 config/default）`);
  }
  return { name: path.basename(spec), config: config as InputConfig };
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const reportOnly = args.includes('--report');
  const positional = args.filter((a) => !a.startsWith('--'));
  if (positional.length < (reportOnly ? 1 : 2)) {
    console.error('用法: replay.ts <conflicted|fixed|配置路径> [事件 JSON] [--report]');
    process.exitCode = 1;
    return;
  }

  const { name, config } = await loadConfig(positional[0]!);
  console.log(formatReport(name, analyze(config)));
  if (reportOnly) return;

  const raw = await readFile(path.resolve(process.cwd(), positional[1]!), 'utf8');
  const events = JSON.parse(raw) as InputEvent[];
  const engine = new InputEngine(config);
  const records = engine.replay(events);
  console.log(formatRecords(name, path.basename(positional[1]!), records));
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
});
