#!/usr/bin/env node
/**
 * asset-packer CLI：资源清单检查、加载映射查看、打包、差异查询与输出校验。
 *
 * 用法：
 *   node src/cli.ts [--project <项目目录>] <command> [args]
 *
 * 命令：
 *   list                         列出登记包与 profile
 *   check [profile] [--all]     检查一个/全部配置（默认 --all），打印全部诊断
 *   resolve <profile> [--json]   打印实际加载映射
 *   build <profile> [--out DIR]  校验并原子打包一个配置
 *   build-all [--out DIR]        打包 profiles 目录下全部配置（失败的配置不影响其它）
 *   diff <a> <b> [--json]        两个合法配置的资源差异
 *   verify <profile> [--out DIR] 校验已生成包目录的 manifest 与哈希
 *   help                         显示帮助
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ToolError, formatDiagnostics, formatDiagnostic } from './diagnostics.ts';
import { loadProject, loadProfile } from './project.ts';
import { resolveProfile } from './resolve.ts';
import { buildPackage, verifyPackage } from './build.ts';
import { diffProfilesById } from './diff.ts';
import { renderMapping, renderDiff, diffToJson } from './render.ts';
import type { Diagnostic, ResolvedProfile } from './types.ts';

const TOOL_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_EXAMPLE_PROJECT = path.join(TOOL_ROOT, 'examples', 'game-assets');

interface ParsedArgs {
  project?: string;
  json: boolean;
  out?: string;
  all: boolean;
  positional: string[];
}

function parseArgs(argv: string[]): ParsedArgs {
  const parsed: ParsedArgs = { json: false, all: false, positional: [] };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--project' || arg === '-p') {
      parsed.project = argv[++i];
    } else if (arg.startsWith('--project=')) {
      parsed.project = arg.slice('--project='.length);
    } else if (arg === '--json') {
      parsed.json = true;
    } else if (arg === '--out') {
      parsed.out = argv[++i];
    } else if (arg.startsWith('--out=')) {
      parsed.out = arg.slice('--out='.length);
    } else if (arg === '--all') {
      parsed.all = true;
    } else if (arg === '--help' || arg === '-h') {
      parsed.positional.push('help');
    } else {
      parsed.positional.push(arg);
    }
  }
  return parsed;
}

function resolveProjectDir(explicit?: string): string {
  if (explicit) return path.resolve(explicit);
  if (process.env.ASSET_PACKER_PROJECT) return path.resolve(process.env.ASSET_PACKER_PROJECT);
  if (fs.existsSync(path.join(process.cwd(), 'asset-project.json'))) return process.cwd();
  return DEFAULT_EXAMPLE_PROJECT;
}

function printHelp(): void {
  console.log(`asset-packer — 多语言/扩展包资源清单检查与打包工具（TypeScript，零运行时依赖）

用法: asset-packer [--project <项目目录>] <command> [参数]

命令:
  list                          列出项目登记的包与 profiles
  check [profile] [--all]       检查配置（不带 profile 时等价 --all）；有 error 退出码为 1
  resolve <profile> [--json]    按启用顺序输出实际加载映射（含替换链/引用/哈希）
  build <profile> [--out <dir>] 校验通过后原子生成包目录与 manifest.json
  build-all [--out <dir>]       依次打包全部 profile；某个配置失败不影响其它配置
  diff <profileA> <profileB> [--json]
                                查询两个合法配置间资源新增/移除/换提供包/同内容
  verify <profile> [--out <dir>] 重新校验已生成包的文件存在性与 sha256
  help                          显示本帮助

示例:
  node src/cli.ts list
  node src/cli.ts check combo-broken
  node src/cli.ts build lang-zh
  node src/cli.ts diff base-only lang-zh
  node src/cli.ts diff lang-zh lang-legacy --json
`);
}

/** 把 ResolvedProfile 转成可 JSON 序列化的普通对象。 */
function resolvedToJson(resolved: ResolvedProfile): unknown {
  return {
    profile: resolved.profile.id,
    description: resolved.profile.description ?? null,
    enabledPackages: resolved.enabledPackages,
    ok: resolved.ok,
    diagnostics: resolved.diagnostics,
    entries: resolved.entries.map((e) => ({
      id: e.id,
      type: e.type,
      outputPath: e.outputPath,
      providerPackageId: e.providerPackageId,
      sourceRel: e.sourceRel,
      sha256: e.sha256,
      size: e.size,
      references: e.references,
      replaced: e.replaced,
      candidates: e.candidates.map((c) => ({
        packageId: c.packageId,
        orderIndex: c.orderIndex,
        type: c.type,
        sourceRel: c.sourceRel,
      })),
    })),
  };
}

/** 加载并解析一个 profile；profile 级错误转成诊断数组抛出 ToolError。 */
function resolveOrThrow(project: ReturnType<typeof loadProject>, profileId: string): ResolvedProfile {
  const profile = loadProfile(project, profileId);
  return resolveProfile(project, profile);
}

function collectAllChecks(project: ReturnType<typeof loadProject>): Diagnostic[] {
  const all: Diagnostic[] = [];
  const enabledPackageIds = new Set<string>();
  for (const profileId of project.profileIds) {
    try {
      const resolved = resolveOrThrow(project, profileId);
      // resolved.diagnostics 已包含启用包的清单诊断（带 profileId 归因），不再重复 push 包级原始诊断。
      all.push(...resolved.diagnostics);
      for (const pkgId of resolved.profile.packages) enabledPackageIds.add(pkgId);
    } catch (err) {
      if (err instanceof ToolError) {
        all.push(...err.diagnostics.map((d) => ({ ...d, profileId })));
      } else throw err;
    }
  }
  // 没有被任何 profile 启用的包，其清单自身的诊断仍要报告。
  for (const record of project.packages.values()) {
    if (!enabledPackageIds.has(record.id)) all.push(...record.diagnostics);
  }
  return dedupeDiagnostics(all);
}

function dedupeDiagnostics(diags: Diagnostic[]): Diagnostic[] {
  const seen = new Set<string>();
  const out: Diagnostic[] = [];
  for (const d of diags) {
    const key = JSON.stringify([d.code, d.profileId ?? '', d.packageId ?? '', d.resourceId ?? '', d.reference ?? '', d.referenceIndex ?? '', d.message]);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(d);
  }
  return out;
}

export async function main(argv: string[]): Promise<number> {
  const args = parseArgs(argv);
  const command = args.positional[0] ?? 'help';

  if (command === 'help' || command === '--help') {
    printHelp();
    return 0;
  }

  const projectDir = resolveProjectDir(args.project);
  const project = loadProject(projectDir);

  switch (command) {
    case 'list': {
      console.log(`项目: ${project.config.id}  (${project.rootDir})`);
      console.log(`基础包: ${project.config.basePackage}`);
      console.log('');
      console.log('已登记包:');
      for (const record of project.packages.values()) {
        const resCount = record.manifest?.resources.length ?? 0;
        const status = record.diagnostics.length > 0 ? `  诊断 ${record.diagnostics.length} 条` : '';
        console.log(`  - ${record.id.padEnd(14)} ${record.manifestRelPath}  (${resCount} 资源)${status}`);
      }
      console.log('');
      console.log('Profiles:');
      let listFailed = false;
      for (const id of project.profileIds) {
        try {
          const profile = loadProfile(project, id);
          console.log(`  - ${id.padEnd(16)} [${profile.packages.join(', ')}]${profile.description ? `  // ${profile.description}` : ''}`);
        } catch (err) {
          listFailed = true;
          if (err instanceof ToolError) {
            const codes = [...new Set(err.diagnostics.map((d) => d.code))].join(',');
            console.log(`  - ${id.padEnd(16)} ✖ profile 无效（${codes}），运行 check ${id} 查看详情`);
          } else throw err;
        }
      }
      return listFailed ? 1 : 0;
    }

    case 'check': {
      const target = args.positional[1];
      if (target) {
        const resolved = resolveOrThrow(project, target);
        if (args.json) {
          console.log(JSON.stringify(resolvedToJson(resolved), null, 2));
        } else {
          console.log(renderMapping(resolved));
          console.log('');
          console.log(formatDiagnostics(resolved.diagnostics));
        }
        return resolved.ok ? 0 : 1;
      }
      const diags = collectAllChecks(project);
      if (args.json) {
        console.log(JSON.stringify({ project: project.config.id, diagnostics: diags }, null, 2));
      } else {
        console.log(`检查项目 ${project.config.id}：${project.profileIds.length} 个 profile，${project.packages.size} 个包`);
        for (const id of project.profileIds) {
          try {
            const r = resolveOrThrow(project, id);
            const errors = r.diagnostics.filter((d) => d.severity === 'error').length;
            const warnings = r.diagnostics.length - errors;
            console.log(`  profile ${id.padEnd(16)} 资源 ${String(r.entries.length).padStart(2)} 个  诊断 ${errors} 错 / ${warnings} 警  ${r.ok ? '✔ 合法' : '✖ 不合法'}`);
          } catch (err) {
            if (err instanceof ToolError) {
              console.log(`  profile ${id.padEnd(16)} ✖ profile 本身无效`);
              for (const d of err.diagnostics) console.log(formatDiagnostic(d));
            } else throw err;
          }
        }
        console.log('');
        console.log(formatDiagnostics(diags));
      }
      return diags.some((d) => d.severity === 'error') ? 1 : 0;
    }

    case 'resolve': {
      const profileId = args.positional[1];
      if (!profileId) throw new ToolError('resolve 需要 profile 参数，例如：asset-packer resolve lang-zh');
      const resolved = resolveOrThrow(project, profileId);
      if (args.json) console.log(JSON.stringify(resolvedToJson(resolved), null, 2));
      else {
        console.log(renderMapping(resolved));
        if (resolved.diagnostics.length > 0) {
          console.log('');
          console.log(formatDiagnostics(resolved.diagnostics));
        }
      }
      return resolved.ok ? 0 : 1;
    }

    case 'build': {
      const profileId = args.positional[1];
      if (!profileId) throw new ToolError('build 需要 profile 参数，例如：asset-packer build lang-zh');
      const resolved = resolveOrThrow(project, profileId);
      if (!resolved.ok) {
        console.error(formatDiagnostics(resolved.diagnostics));
        return 1;
      }
      const outDir = args.out ? path.resolve(args.out) : undefined;
      const result = buildPackage(resolved, outDir);
      const verify = verifyPackage(result.outDir);
      console.log(`✔ 已打包 "${profileId}" -> ${result.outDir}`);
      console.log(`  manifest: ${result.manifestPath}`);
      console.log(`  资源条目: ${result.entryCount}；写入文件 ${result.files.length} 个`);
      for (const f of result.files) console.log(`    ${f}`);
      if (verify.ok) {
        console.log(`  校验通过：${verify.checked} 个资源哈希/大小全部一致`);
      } else {
        console.error(`  输出校验失败：`);
        for (const p of verify.problems) console.error(`    - ${p}`);
        return 1;
      }
      for (const warning of result.warnings ?? []) console.warn(`  ⚠ ${warning}`);
      return 0;
    }

    case 'build-all': {
      let failed = 0;
      for (const profileId of project.profileIds) {
        try {
          const resolved = resolveOrThrow(project, profileId);
          if (!resolved.ok) {
            failed += 1;
            console.log(`✖ 跳过 "${profileId}"：解析存在错误，旧输出（如有）保持不变`);
            for (const d of resolved.diagnostics.filter((x) => x.severity === 'error')) {
              console.log(`    ${formatDiagnostic(d).split('\n').join('\n    ')}`);
            }
            continue;
          }
          const outDir = args.out ? path.join(path.resolve(args.out), profileId) : undefined;
          const result = buildPackage(resolved, outDir);
          const verify = verifyPackage(result.outDir);
          console.log(`✔ "${profileId}" -> ${result.outDir}（${result.entryCount} 资源，${result.files.length} 文件，校验${verify.ok ? '通过' : '失败'}）`);
          if (!verify.ok) {
            failed += 1;
            for (const p of verify.problems) console.error(`    - ${p}`);
          }
        } catch (err) {
          failed += 1;
          if (err instanceof ToolError) {
            console.log(`✖ "${profileId}" 打包失败：`);
            for (const d of err.diagnostics) console.log(formatDiagnostic(d));
          } else throw err;
        }
      }
      return failed === 0 ? 0 : 1;
    }

    case 'diff': {
      const a = args.positional[1];
      const b = args.positional[2];
      if (!a || !b) throw new ToolError('diff 需要两个 profile 参数，例如：asset-packer diff base-only lang-zh');
      const report = diffProfilesById(project, a, b);
      console.log(args.json ? diffToJson(report) : renderDiff(report));
      return 0;
    }

    case 'verify': {
      const profileId = args.positional[1];
      if (!profileId) throw new ToolError('verify 需要 profile 参数，例如：asset-packer verify lang-zh');
      const outDir = args.out ? path.resolve(args.out) : path.join(project.outRoot, profileId);
      const result = verifyPackage(outDir);
      if (result.ok) {
        console.log(`✔ ${outDir}：${result.checked} 个资源全部通过 sha256/大小校验`);
        return 0;
      }
      console.error(formatDiagnostics([
        {
          severity: 'error',
          code: 'VERIFY_FAILED',
          message: `输出包校验失败：${result.problems.length} 个问题`,
          location: result.manifestPath,
        },
      ]));
      for (const p of result.problems) console.error(`  - ${p}`);
      return 1;
    }

    default:
      console.error(`未知命令: ${command}\n`);
      printHelp();
      return 2;
  }
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : '';
if (invokedPath === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err: unknown) => {
      if (err instanceof ToolError) {
        console.error(formatDiagnostics(err.diagnostics));
      } else {
        console.error(err);
      }
      process.exitCode = 1;
    });
}
