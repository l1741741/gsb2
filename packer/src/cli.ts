#!/usr/bin/env node
/**
 * respack 命令行入口。
 *
 * 用法：
 *   respack validate <projectDir> --name <配置名> [--config respack.config.json] [--json]
 *   respack build    <projectDir> --name <配置名> [--config ...] [--json]
 *   respack build    <projectDir> --all [--config ...] [--json]
 *   respack diff     <projectDir> <配置A> <配置B> [--config ...] [--json]
 */
import { readFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { loadConfig } from './config.ts';
import { analyzeProject, loadProject } from './project.ts';
import { buildPack, OUTPUT_MANIFEST_NAME } from './build.ts';
import { diffManifests } from './diff.ts';
import type { DiffResult, Issue, OutputManifest } from './types.ts';

interface ParsedArgs {
  positional: string[];
  flags: Map<string, string | boolean>;
}

const VALUE_FLAGS = new Set(['name', 'config']);

function parseArgs(argv: string[]): ParsedArgs {
  const positional: string[] = [];
  const flags = new Map<string, string | boolean>();
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (!arg.startsWith('--')) {
      positional.push(arg);
      continue;
    }
    const eqIndex = arg.indexOf('=');
    if (eqIndex !== -1) {
      flags.set(arg.slice(2, eqIndex), arg.slice(eqIndex + 1));
      continue;
    }
    const key = arg.slice(2);
    if (VALUE_FLAGS.has(key)) {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith('--')) {
        throw new Error(`参数 --${key} 需要一个值`);
      }
      flags.set(key, value);
      i++;
    } else {
      flags.set(key, true);
    }
  }
  return { positional, flags };
}

function flagString(flags: Map<string, string | boolean>, key: string): string | undefined {
  const value = flags.get(key);
  return typeof value === 'string' ? value : undefined;
}

function printIssues(issues: readonly Issue[]): void {
  if (issues.length === 0) {
    console.log('  校验通过，未发现问题。');
    return;
  }
  for (const issue of issues) {
    console.log(`  [${issue.code}] ${issue.message}`);
  }
}

function printMapping(manifest: OutputManifest): void {
  console.log('  实际加载映射（资源 ID -> 提供包 / 输出路径）:');
  for (const entry of manifest.resources) {
    const refs = entry.references.length > 0 ? `，引用: ${entry.references.join(', ')}` : '';
    console.log(`  - ${entry.id} (${entry.type}) <- ${entry.providerPack} | ${entry.path}${refs}`);
  }
}

function printDiff(result: DiffResult): void {
  console.log(`  配置 A 启用: [${result.enabledPacksA.join(', ')}]`);
  console.log(`  配置 B 启用: [${result.enabledPacksB.join(', ')}]`);
  for (const entry of result.entries) {
    switch (entry.status) {
      case 'added':
        console.log(`  + 新增 ${entry.id}（由包 ${entry.packB} 提供，仅 B 加载）`);
        break;
      case 'removed':
        console.log(`  - 移除 ${entry.id}（原由包 ${entry.packA} 提供，B 不再加载）`);
        break;
      case 'provider-changed':
        console.log(
          `  ~ 换包 ${entry.id}: ${entry.packA} -> ${entry.packB}` +
            (entry.sameContent ? '（两边字节内容相同）' : '（两边字节内容不同）'),
        );
        break;
      case 'unchanged':
        console.log(`  = 不变 ${entry.id}（仍由包 ${entry.packA} 提供）`);
        break;
    }
  }
  console.log(`  仍会加载同样内容的资源: ${result.sameContentIds.length > 0 ? result.sameContentIds.join(', ') : '（无）'}`);
}

async function main(): Promise<number> {
  const [command, ...rest] = process.argv.slice(2);
  const args = parseArgs(rest);
  const asJson = args.flags.has('json');

  if (command === undefined || ['-h', '--help', 'help'].includes(command)) {
    console.log(
      [
        'respack — 资源清单检查与打包工具',
        '',
        'respack validate <projectDir> --name <配置名> [--config <file>] [--json]',
        'respack build    <projectDir> (--name <配置名> | --all) [--config <file>] [--json]',
        'respack diff     <projectDir> <配置A> <配置B> [--config <file>] [--json]',
      ].join('\n'),
    );
    return 0;
  }

  const projectDir = resolve(args.positional[0] ?? '.');
  const configPath = resolve(flagString(args.flags, 'config') ?? join(projectDir, 'respack.config.json'));
  const config = await loadConfig(configPath);

  if (command === 'validate') {
    const name = flagString(args.flags, 'name');
    if (name === undefined) {
      console.error('validate 需要 --name <配置名>');
      return 2;
    }
    const order = config.configs[name];
    if (order === undefined) {
      console.error(`配置文件中不存在名为 "${name}" 的配置，可用配置: ${Object.keys(config.configs).join(', ')}`);
      return 2;
    }
    const project = await loadProject(projectDir);
    const analysis = await analyzeProject(project, order);
    if (asJson) {
      console.log(JSON.stringify({ config: name, enabledPacks: order, issues: analysis.issues }, null, 2));
    } else {
      console.log(`配置 "${name}"，启用顺序: ${order.join(' -> ')}（基础包隐式在最前）`);
      printIssues(analysis.issues);
      if (analysis.issues.length === 0) {
        const outcome = await buildPack({ projectDir, enabledPacks: order, outputName: name });
        if (outcome.manifest) {
          printMapping(outcome.manifest);
        }
      }
    }
    return analysis.issues.length === 0 ? 0 : 1;
  }

  if (command === 'build') {
    const all = args.flags.has('all');
    const single = flagString(args.flags, 'name');
    if (!all && single === undefined) {
      console.error('build 需要 --name <配置名> 或 --all');
      return 2;
    }
    const names = all ? Object.keys(config.configs).sort() : [single!];
    const results = [];
    let failed = false;
    for (const name of names) {
      const order = config.configs[name];
      if (order === undefined) {
        console.error(`配置文件中不存在名为 "${name}" 的配置`);
        failed = true;
        continue;
      }
      const outcome = await buildPack({ projectDir, enabledPacks: order, outputName: name });
      results.push({ name, ...outcome });
      if (!outcome.ok) {
        failed = true;
        if (!asJson) {
          console.log(`配置 "${name}" 构建失败，已有可用包保持原样:`);
          printIssues(outcome.issues);
        }
      } else if (!asJson) {
        console.log(`配置 "${name}" 构建成功: ${join(outcome.outputDir, OUTPUT_MANIFEST_NAME)}`);
        printMapping(outcome.manifest!);
      }
    }
    if (asJson) {
      console.log(
        JSON.stringify(
          results.map((r) => ({ name: r.name, ok: r.ok, outputDir: r.outputDir, issues: r.issues })),
          null,
          2,
        ),
      );
    }
    return failed ? 1 : 0;
  }

  if (command === 'diff') {
    const [, nameA, nameB] = args.positional;
    if (nameA === undefined || nameB === undefined) {
      console.error('diff 用法: respack diff <projectDir> <配置A> <配置B>');
      return 2;
    }
    const manifestA = await readOutputManifest(projectDir, nameA);
    const manifestB = await readOutputManifest(projectDir, nameB);
    const result = diffManifests(manifestA, manifestB);
    if (asJson) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.log(`差异: ${nameA} (A) vs ${nameB} (B)`);
      printDiff(result);
    }
    return 0;
  }

  console.error(`未知命令: ${command}`);
  return 2;
}

async function readOutputManifest(projectDir: string, configName: string): Promise<OutputManifest> {
  const path = join(projectDir, 'dist', configName, OUTPUT_MANIFEST_NAME);
  try {
    return JSON.parse(await readFile(path, 'utf8')) as OutputManifest;
  } catch (err) {
    throw new Error(`读取配置 "${configName}" 的输出清单失败（${path}），请先构建: ${(err as Error).message}`);
  }
}

main().then(
  (code) => process.exit(code),
  (err: unknown) => {
    console.error((err as Error).message);
    process.exit(2);
  },
);
