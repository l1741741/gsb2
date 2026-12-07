#!/usr/bin/env node
/**
 * 房间事件编排检查器 CLI。
 *
 * 命令：
 *   orchestrate <config> [--out dir] [--seed n]      完整流水线：报告 + 可发布配置（有解时）
 *   check       <config> [--seed n] [--json]         只检查候选安排（配置 assignment 或种子生成）
 *   solve       <config> [--write file] [--json]     确定性 CSP 求解
 *   reproduce   <config> [--seed n] [--trace]        同配置同种子复现安排
 *   find-seed   <config> [--from 1] [--count 2000]  搜索第一个能通过全部约束的种子
 *   verify      <published.json> [--json]            复查发布文件中的 assignment
 *   graph       <config> [--json]                   只输出图分析
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve, basename } from 'node:path';
import { loadConfigFile, normalizeConfig, ConfigError } from './config.ts';
import { analyzeGraph } from './graph.ts';
import { generateArrangement } from './generate.ts';
import { evaluateAssignment } from './constraints.ts';
import { solveAssignment } from './solver.ts';
import { runPipeline, inspectAssignment } from './pipeline.ts';
import { renderMarkdown, renderJson, contentFingerprint } from './report.ts';
import type { CheckConfig } from './types.ts';

interface ParsedArgs {
  command: string;
  positional: string[];
  flags: Map<string, string | boolean>;
}

function parseArgs(argv: string[]): ParsedArgs {
  const [command, ...rest] = argv;
  const positional: string[] = [];
  const flags = new Map<string, string | boolean>();
  for (let i = 0; i < rest.length; i += 1) {
    const token = rest[i]!;
    if (token.startsWith('--')) {
      const key = token.slice(2);
      const next = rest[i + 1];
      if (next !== undefined && !next.startsWith('--')) {
        flags.set(key, next);
        i += 1;
      } else {
        flags.set(key, true);
      }
    } else if (token.startsWith('-') && token.length > 1) {
      flags.set(token.slice(1), true);
    } else {
      positional.push(token);
    }
  }
  return { command: command ?? 'help', positional, flags };
}

function flagString(flags: Map<string, string | boolean>, key: string): string | undefined {
  const v = flags.get(key);
  return typeof v === 'string' ? v : undefined;
}

function flagBool(flags: Map<string, string | boolean>, key: string): boolean {
  return flags.get(key) === true;
}

function printHelp(): void {
  console.log(`
房间事件编排检查器 (room-event-orchestrator-checker)

用法:
  node src/cli.ts orchestrate <config.json> [--out reports] [--seed <seed>]
      完整检查流水线：图分析 → 种子生成/候选检查 → CSP 求解 → 诊断；
      写出 <out>/<id>.report.md、<id>.report.json；有可行解时另写 <id>.published.json。
      退出码: 0 存在可发布配置; 2 图不受支持; 3 无解或违规。

  node src/cli.ts check <config.json> [--seed <seed>] [--json]
      检查配置内 assignment（若有）或按种子生成的安排，打印违规路线与触发条件。

  node src/cli.ts solve <config.json> [--write <file>] [--json]
      运行确定性 CSP 求解，输出可行安排；--write 写出可发布配置 JSON。

  node src/cli.ts reproduce <config.json> [--seed <seed>] [--trace]
      按配置与种子确定性复现房间事件安排（同一输入逐字节一致）。

  node src/cli.ts find-seed <config.json> [--from 1] [--count 2000]
      顺序搜索第一个生成安排即满足全部约束的种子。

  node src/cli.ts verify <published.json> [--json]
      复查发布配置中内嵌的 assignment。

  node src/cli.ts graph <config.json> [--json]
      输出房间图分析：环、断开房间、全部 start→exit 路线。

配置文件可用 { "base": "./demo-level.json", ...覆盖 } 共享同一张关卡图。
`);
}

function resolveSeed(raw: CheckConfig, flags: Map<string, string | boolean>): number | string {
  const s = flagString(flags, 'seed');
  if (s !== undefined) {
    if (/^-?\d+$/.test(s)) return Number(s);
    return s;
  }
  return raw.seed ?? 1;
}

function cmdOrchestrate(args: ParsedArgs): number {
  const configPath = args.positional[0];
  if (!configPath) throw new Error('orchestrate 需要 <config.json> 路径');
  const raw = loadConfigFile(configPath);
  const outDir = resolve(flagString(args.flags, 'out') ?? 'reports');
  const seedOverride = args.flags.has('seed') ? resolveSeed(raw, args.flags) : undefined;
  const now = new Date().toISOString();

  const result = runPipeline(raw, {
    now,
    seedOverride,
    publishedFileName: `${raw.id}.published.json`,
  });

  mkdirSync(outDir, { recursive: true });
  const mdPath = resolve(outDir, `${result.report.configId}.report.md`);
  const jsonPath = resolve(outDir, `${result.report.configId}.report.json`);
  writeFileSync(mdPath, renderMarkdown(result.report, result.norm), 'utf8');
  writeFileSync(jsonPath, renderJson(result.report), 'utf8');

  let publishedPath: string | undefined;
  if (result.publishedConfig) {
    publishedPath = resolve(outDir, `${result.report.configId}.published.json`);
    writeFileSync(publishedPath, JSON.stringify(result.publishedConfig, null, 2) + '\n', 'utf8');
  }

  console.log(`[orchestrate] 配置: ${configPath}`);
  console.log(`[orchestrate] 状态: ${result.report.status}`);
  console.log(`[orchestrate] 报告(Markdown): ${mdPath}`);
  console.log(`[orchestrate] 报告(JSON):      ${jsonPath}`);
  if (publishedPath) console.log(`[orchestrate] 可发布配置:     ${publishedPath}`);
  for (const line of result.report.summary) console.log(`  · ${line}`);
  if (result.report.diagnosis) {
    console.log(`[orchestrate] 冲突 ${result.report.diagnosis.conflicts.length} 个；放松探针 ${result.report.diagnosis.probes.length} 项，其中 ${result.report.diagnosis.recommendedChanges.length} 项验证可恢复可解。`);
  }
  return result.exitCode;
}

function cmdCheck(args: ParsedArgs): number {
  const configPath = args.positional[0];
  if (!configPath) throw new Error('check 需要 <config.json> 路径');
  const raw = loadConfigFile(configPath);
  const seed = resolveSeed(raw, args.flags);
  const norm = normalizeConfig(raw);
  const analysis = analyzeGraph(norm.raw.graph);

  let assignment: Record<string, string>;
  let seedMeta: { seedInput?: number | string; seedHash?: number; algorithm?: string } | undefined;
  if (raw.assignment) {
    assignment = { ...raw.assignment };
  } else {
    const generated = generateArrangement(norm, analysis, seed);
    assignment = generated.assignment;
    seedMeta = { seedInput: generated.seedInput, seedHash: generated.seedHash, algorithm: generated.algorithm };
  }

  const inspected = inspectAssignment(raw, assignment, seedMeta);
  if (flagBool(args.flags, 'json')) {
    console.log(renderJson(inspected.report));
  } else {
    console.log(renderMarkdown(inspected.report, inspected.norm));
  }
  return inspected.exitCode;
}

function cmdVerify(args: ParsedArgs): number {
  const filePath = args.positional[0];
  if (!filePath) throw new Error('verify 需要 <published.json> 路径');
  const raw = loadConfigFile(filePath);
  if (!raw.assignment) throw new Error(`文件 ${filePath} 不是带 assignment 的发布配置（缺少 assignment 字段）`);
  const inspected = inspectAssignment(raw, raw.assignment);
  if (flagBool(args.flags, 'json')) {
    console.log(renderJson(inspected.report));
  } else {
    console.log(renderMarkdown(inspected.report, inspected.norm));
    console.log(`[verify] ${basename(filePath)}: ${inspected.exitCode === 0 ? '✅ 全部路线约束通过' : `❌ ${inspected.violations.length} 条违规`}`);
  }
  return inspected.exitCode;
}

function cmdSolve(args: ParsedArgs): number {
  const configPath = args.positional[0];
  if (!configPath) throw new Error('solve 需要 <config.json> 路径');
  const raw = loadConfigFile(configPath);
  const norm = normalizeConfig(raw);
  const analysis = analyzeGraph(norm.raw.graph);
  if (!analysis.isDag || analysis.roomLimitExceeded || analysis.structuralIssues.length > 0) {
    console.error('图不受支持（环/超限/结构问题），无法求解。请先用 graph/orchestrate 查看图报告。');
    return 2;
  }
  const result = solveAssignment(norm, analysis);

  if (flagBool(args.flags, 'json')) {
    console.log(JSON.stringify(result, null, 2));
  } else if (result.assignment) {
    const violations = evaluateAssignment(norm, analysis, result.assignment);
    console.log(`[solve] status=${result.status} nodes=${result.nodes} pruned=${result.pruned} elapsed=${result.elapsedMs}ms violations=${violations.length}`);
    for (const [rid, eid] of Object.entries(result.assignment)) {
      const room = norm.roomsById.get(rid);
      const ev = norm.eventsById.get(eid);
      console.log(`  ${rid.padEnd(8)} ${room?.name ?? ''} -> ${ev?.name ?? eid}(${eid})`);
    }
  } else {
    console.log(`[solve] status=${result.status} nodes=${result.nodes} pruned=${result.pruned} elapsed=${result.elapsedMs}ms`);
  }

  const writePath = flagString(args.flags, 'write');
  if (writePath) {
    if (!result.assignment) {
      console.error('[solve] 无解或搜索受限，不写出可发布配置。');
      return 3;
    }
    const published = {
      ...raw,
      assignment: result.assignment,
      published: {
        tool: 'room-event-orchestrator-checker',
        reportVersion: 1 as const,
        generatedAt: new Date().toISOString(),
        provenance: `csp-solver(nodes=${result.nodes})`,
        contentSha256: contentFingerprint(result.assignment),
      },
    };
    mkdirSync(resolve(writePath, '..'), { recursive: true });
    writeFileSync(writePath, JSON.stringify(published, null, 2) + '\n', 'utf8');
    console.log(`[solve] 已写出: ${resolve(writePath)}`);
  }
  return result.status === 'solution' ? 0 : 3;
}

function cmdReproduce(args: ParsedArgs): number {
  const configPath = args.positional[0];
  if (!configPath) throw new Error('reproduce 需要 <config.json> 路径');
  const raw = loadConfigFile(configPath);
  const seed = resolveSeed(raw, args.flags);
  const norm = normalizeConfig(raw);
  const analysis = analyzeGraph(norm.raw.graph);
  const generated = generateArrangement(norm, analysis, seed);
  if (flagBool(args.flags, 'trace')) {
    console.log(JSON.stringify(generated, null, 2));
  } else {
    console.log(JSON.stringify({
      seedInput: generated.seedInput,
      seedHash: generated.seedHash,
      algorithm: generated.algorithm,
      roomOrder: generated.roomOrder,
      assignment: generated.assignment,
    }, null, 2));
  }
  return 0;
}

function cmdFindSeed(args: ParsedArgs): number {
  const configPath = args.positional[0];
  if (!configPath) throw new Error('find-seed 需要 <config.json> 路径');
  const raw = loadConfigFile(configPath);
  const from = Number(flagString(args.flags, 'from') ?? '1');
  const count = Number(flagString(args.flags, 'count') ?? '2000');
  const norm = normalizeConfig(raw);
  const analysis = analyzeGraph(norm.raw.graph);
  if (!analysis.isDag || analysis.roomLimitExceeded || analysis.routes.length === 0) {
    console.error('图不受支持或无路线，无法搜索种子。');
    return 2;
  }
  for (let i = 0; i < count; i += 1) {
    const seed = from + i;
    const generated = generateArrangement(norm, analysis, seed);
    const violations = evaluateAssignment(norm, analysis, generated.assignment);
    if (violations.length === 0) {
      console.log(JSON.stringify({ seed, seedHash: generated.seedHash, assignment: generated.assignment }, null, 2));
      console.error(`[find-seed] 第 ${i + 1}/${count} 个种子命中：seed=${seed}`);
      return 0;
    }
  }
  console.error(`[find-seed] 在种子 ${from}..${from + count - 1} 内未找到通过全部约束的种子（配置本身可能无解，请用 orchestrate 查看诊断）。`);
  return 3;
}

function cmdGraph(args: ParsedArgs): number {
  const configPath = args.positional[0];
  if (!configPath) throw new Error('graph 需要 <config.json> 路径');
  const raw = loadConfigFile(configPath);
  const norm = normalizeConfig(raw);
  const analysis = analyzeGraph(norm.raw.graph);

  if (flagBool(args.flags, 'json')) {
    console.log(JSON.stringify({
      roomCount: analysis.roomCount,
      edgeCount: analysis.edgeCount,
      isDag: analysis.isDag,
      roomLimitExceeded: analysis.roomLimitExceeded,
      structuralIssues: analysis.structuralIssues,
      cycles: analysis.cycles.map((c) => ({ id: c.id, roomIds: c.roomIds })),
      disconnected: analysis.disconnected,
      routes: analysis.routes.map((r) => ({ id: r.id, roomIds: r.roomIds })),
      topoOrder: analysis.topoOrder,
    }, null, 2));
    return analysis.structuralIssues.length > 0 || !analysis.isDag || analysis.roomLimitExceeded ? 2 : 0;
  }

  console.log(`图: ${norm.id}（${norm.title}）`);
  console.log(`房间 ${analysis.roomCount} / 边 ${analysis.edgeCount} / DAG=${analysis.isDag} / 上限 18 超限=${analysis.roomLimitExceeded}`);
  if (analysis.structuralIssues.length) {
    console.log('结构问题:');
    for (const i of analysis.structuralIssues) console.log(`  - [${i.code}] ${i.message}`);
  }
  if (analysis.cycles.length) {
    console.log(`环（${analysis.cycles.length}）:`);
    for (const c of analysis.cycles) console.log(`  - ${c.roomIds.join(' -> ')}`);
  }
  if (analysis.disconnected.length) {
    console.log(`断开房间（${analysis.disconnected.length}）:`);
    for (const d of analysis.disconnected) console.log(`  - ${d.roomId}(${d.name}): ${d.reasons.join('；')}`);
  } else {
    console.log('断开房间: 无');
  }
  console.log(`start→exit 路线（${analysis.routes.length}）:`);
  analysis.routes.forEach((r, i) => {
    console.log(`  ${i + 1}. ${r.roomIds.map((id) => `${norm.roomsById.get(id)?.name ?? id}(${id})`).join(' → ')}`);
  });
  return analysis.structuralIssues.length > 0 || !analysis.isDag || analysis.roomLimitExceeded ? 2 : 0;
}

async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2));
  if (args.command === 'help' || args.command === '--help' || args.command === '-h') {
    printHelp();
    return 0;
  }
  try {
    switch (args.command) {
      case 'orchestrate':
        return cmdOrchestrate(args);
      case 'check':
        return cmdCheck(args);
      case 'verify':
        return cmdVerify(args);
      case 'solve':
        return cmdSolve(args);
      case 'reproduce':
        return cmdReproduce(args);
      case 'find-seed':
        return cmdFindSeed(args);
      case 'graph':
        return cmdGraph(args);
      default:
        console.error(`未知命令: ${args.command}\n`);
        printHelp();
        return 1;
    }
  } catch (err) {
    if (err instanceof ConfigError) {
      console.error(err.message);
      return 1;
    }
    console.error(`[fatal] ${(err as Error).stack ?? (err as Error).message}`);
    return 1;
  }
}

main().then((code) => {
  process.exitCode = code;
});
