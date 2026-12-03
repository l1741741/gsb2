import { createHash } from 'node:crypto';
import { access, mkdir, readFile, rm, writeFile, rename } from 'node:fs/promises';
import { join, resolve, basename, dirname } from 'node:path';
import type {
  BuildConfig,
  Issue,
  OutputManifest,
  OutputManifestEntry,
  ResolutionResult,
  ResolvedResource,
} from './types.ts';
import { analyzeProject, loadProject, safePackSourcePath, type LoadedProject } from './project.ts';

export const OUTPUT_MANIFEST_NAME = 'manifest.json';
const STAGE_DIR = '.stage';
const BACKUP_DIR = '.backup';

export interface BuildOptions extends BuildConfig {
  /** 配置名，输出落在 <projectDir>/dist/<outputName>/，不同配置互不覆盖。 */
  outputName: string;
}

export interface BuildOutcome {
  ok: boolean;
  outputDir: string;
  manifest?: OutputManifest;
  issues: Issue[];
  /** 失败时说明旧的可用包是否保持原样。 */
  previousOutputPreserved: boolean;
}

function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/**
 * 生成输出目录中资源文件的相对路径。
 * 规则固定为 packs/<提供包>/<包内源路径>：
 * - 不同包里同名文件落到不同目录，字节不会互相覆盖；
 * - 资源移动目录但 ID 不变时，只要 manifest 的 source 同步更新，
 *   游戏侧仍只通过 ID 读取，依赖方清单无需改动。
 */
export function outputRelativePath(resource: ResolvedResource): string {
  const normalizedSource = resource.source.replaceAll('\\\\', '/').replaceAll('\\', '/');
  return join('packs', resource.providerPack, normalizedSource).replaceAll('\\', '/');
}

/** 纯函数：由解析结果与文件字节构建输出 manifest（同时承担重复目标路径检查）。 */
export function buildManifest(
  enabledPacks: readonly string[],
  mapping: ResolutionResult['mapping'],
  fileBytes: ReadonlyMap<string, Uint8Array>,
): { manifest?: OutputManifest; issues: Issue[] } {
  const issues: Issue[] = [];
  const usedPaths = new Map<string, string>();
  const entries: OutputManifestEntry[] = [];

  for (const id of [...mapping.keys()].sort()) {
    const resource = mapping.get(id)!;
    const relPath = outputRelativePath(resource);
    const owner = usedPaths.get(relPath);
    if (owner !== undefined) {
      // 理论上不会发生（路径含 providerPack 且同包源路径唯一），仍显式拦截。
      issues.push({
        code: 'SOURCE_FILE_MISSING',
        severity: 'error',
        message: `资源 "${id}" 与资源 "${owner}" 映射到同一输出路径 ${relPath}，无法同时打包`,
        resourceId: id,
      });
      continue;
    }
    usedPaths.set(relPath, id);
    const bytes = fileBytes.get(id);
    if (bytes === undefined) {
      issues.push({
        code: 'SOURCE_FILE_MISSING',
        severity: 'error',
        message: `资源 "${id}" 的源文件字节缺失，无法打包`,
        resourceId: id,
      });
      continue;
    }
    entries.push({
      id,
      type: resource.type,
      providerPack: resource.providerPack,
      path: relPath,
      sha256: sha256(bytes),
      size: bytes.byteLength,
      references: [...resource.references],
    });
  }

  if (issues.length > 0) {
    return { issues };
  }
  return { manifest: { enabledPacks: [...enabledPacks], resources: entries }, issues: [] };
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * 原子构建：
 * 1. 先做完全部校验，任何 error 都直接返回，输出目录原封不动；
 * 2. 写入独立暂存目录 .stage；
 * 3. 把现有输出改名成 .backup，再把暂存目录改名就位；
 * 4. 就位后删除备份。若改名就位失败，尝试用备份回滚，保住已有可用包。
 */
export async function buildPack(options: BuildOptions): Promise<BuildOutcome> {
  const { outputName } = options;
  if (
    outputName.length === 0 ||
    outputName === '.' ||
    outputName === '..' ||
    outputName.includes('/') ||
    outputName.includes('\\')
  ) {
    return {
      ok: false,
      outputDir: resolve(options.projectDir, 'dist', outputName),
      issues: [
        {
          code: 'INVALID_MANIFEST',
          severity: 'error',
          message: `非法的输出配置名 "${outputName}"，只能是单级目录名`,
        },
      ],
      previousOutputPreserved: true,
    };
  }
  const outputDir = resolve(options.projectDir, 'dist', outputName);
  const project: LoadedProject = await loadProject(options.projectDir);
  const analysis = await analyzeProject(project, options.enabledPacks);

  if (analysis.issues.length > 0) {
    return {
      ok: false,
      outputDir,
      issues: analysis.issues,
      previousOutputPreserved: true, // 尚未触碰输出目录
    };
  }

  // 读取全部生效源文件字节。
  const fileBytes = new Map<string, Uint8Array>();
  for (const resource of analysis.mapping.values()) {
    const sourcePath = safePackSourcePath(project.projectDir, resource.providerPack, resource.source);
    if (sourcePath === undefined) {
      return {
        ok: false,
        outputDir,
        issues: [
          {
            code: 'SOURCE_FILE_MISSING',
            severity: 'error',
            message: `资源 "${resource.id}" 的源路径越界: ${resource.source}`,
            packId: resource.providerPack,
            resourceId: resource.id,
          },
        ],
        previousOutputPreserved: true,
      };
    }
    fileBytes.set(resource.id, await readFile(sourcePath));
  }

  const { manifest, issues: manifestIssues } = buildManifest(
    analysis.enabledPacks,
    analysis.mapping,
    fileBytes,
  );
  if (manifest === undefined) {
    return { ok: false, outputDir, issues: manifestIssues, previousOutputPreserved: true };
  }

  const distDir = dirname(outputDir);
  const stageDir = join(distDir, `${STAGE_DIR}-${outputName}`);
  const backupDir = join(distDir, `${basename(outputDir)}.${BACKUP_DIR}`);

  try {
    await rm(stageDir, { recursive: true, force: true });
    await mkdir(stageDir, { recursive: true });

    // 按输出路径排序后写入，写入次序本身也是确定的。
    const writes = manifest.resources
      .map((entry) => ({ entry, bytes: fileBytes.get(entry.id)! }))
      .sort((a, b) => (a.entry.path < b.entry.path ? -1 : a.entry.path > b.entry.path ? 1 : 0));
    for (const { entry, bytes } of writes) {
      const target = join(stageDir, entry.path);
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, bytes);
    }
    await writeFile(join(stageDir, OUTPUT_MANIFEST_NAME), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');

    const hadOutput = await pathExists(outputDir);
    await mkdir(distDir, { recursive: true });
    if (hadOutput) {
      await rm(backupDir, { recursive: true, force: true });
      await rename(outputDir, backupDir);
    }
    try {
      await rename(stageDir, outputDir);
    } catch (err) {
      // 就位失败：尽可能回滚旧包。
      if (hadOutput) {
        await rm(outputDir, { recursive: true, force: true });
        await rename(backupDir, outputDir);
      }
      throw err;
    }
    await rm(backupDir, { recursive: true, force: true });

    return { ok: true, outputDir, manifest, issues: [], previousOutputPreserved: false };
  } catch (err) {
    await rm(stageDir, { recursive: true, force: true });
    return {
      ok: false,
      outputDir,
      issues: [
        {
          code: 'INVALID_MANIFEST',
          severity: 'error',
          message: `写入输出目录失败，已有可用包保持原样: ${(err as Error).message}`,
        },
      ],
      previousOutputPreserved: true,
    };
  }
}
