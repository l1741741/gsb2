import { readFile, readdir } from 'node:fs/promises';
import { join, resolve, isAbsolute, relative, sep } from 'node:path';
import { BASE_PACK_ID, type Issue, type PackManifest, type ResolutionResult } from './types.ts';
import { resolveMapping, validateManifestShape } from './resolve.ts';

function makeIssue(
  code: Issue['code'],
  message: string,
  context: { packId?: string; resourceId?: string; referenceId?: string } = {},
): Issue {
  return { code, severity: 'error', message, ...context };
}

export interface LoadedProject {
  projectDir: string;
  /** 按包目录名排序，保证遍历次序确定。 */
  manifests: PackManifest[];
  /** 加载阶段的结构问题（manifest 损坏、id 与目录不符等）。 */
  issues: Issue[];
}

/** 读取项目目录下所有包：每个子目录含一份 manifest.json。 */
export async function loadProject(projectDir: string): Promise<LoadedProject> {
  const root = resolve(projectDir);
  const issues: Issue[] = [];
  const entries = await readdir(root, { withFileTypes: true });
  // dist 是构建输出目录、以 '.' 开头的是暂存/备份目录，都不是包。
  const packDirs = entries
    .filter((e) => e.isDirectory() && e.name !== 'dist' && !e.name.startsWith('.'))
    .map((e) => e.name)
    .sort();

  if (!packDirs.includes(BASE_PACK_ID)) {
    issues.push(makeIssue('BASE_PACK_MISSING', `项目目录 ${root} 下缺少基础包目录 "${BASE_PACK_ID}"`));
  }

  const manifests: PackManifest[] = [];
  for (const packId of packDirs) {
    const manifestPath = join(root, packId, 'manifest.json');
    let raw: unknown;
    try {
      raw = JSON.parse(await readFile(manifestPath, 'utf8'));
    } catch (err) {
      issues.push(
        makeIssue('INVALID_MANIFEST', `无法读取/解析包 "${packId}" 的 manifest.json: ${(err as Error).message}`, {
          packId,
        }),
      );
      continue;
    }
    const { manifest, issues: shapeIssues } = validateManifestShape(raw, packId);
    issues.push(...shapeIssues);
    if (manifest === undefined) {
      continue;
    }
    if (manifest.id !== packId) {
      issues.push(
        makeIssue(
          'PACK_ID_MISMATCH',
          `目录名为 "${packId}"，但其中 manifest.json 声明的 id 为 "${manifest.id}"，两者必须一致`,
          { packId },
        ),
      );
      continue;
    }
    manifests.push(manifest);
  }
  return { projectDir: root, manifests, issues };
}

/**
 * 解析启用列表并补充源文件层面的检查（文件是否存在、路径是否越界）。
 * 返回的 issues 为空时配置合法，可以打包。
 */
export async function analyzeProject(
  project: LoadedProject,
  enabledPacks: readonly string[],
): Promise<ResolutionResult & { sourceIssues: Issue[] }> {
  const result = resolveMapping(project.manifests, enabledPacks);
  const sourceIssues: Issue[] = [];

  const manifestByPack = new Map(project.manifests.map((m) => [m.id, m]));
  for (const resource of result.mapping.values()) {
    const sourcePath = safePackSourcePath(project.projectDir, resource.providerPack, resource.source);
    if (sourcePath === undefined) {
      sourceIssues.push(
        makeIssue(
          'SOURCE_FILE_MISSING',
          `资源 "${resource.id}"（包 "${resource.providerPack}"）的源路径 "${resource.source}" 越界，不允许引用包目录之外的文件`,
          { packId: resource.providerPack, resourceId: resource.id },
        ),
      );
      continue;
    }
    try {
      await readFile(sourcePath);
    } catch {
      sourceIssues.push(
        makeIssue(
          'SOURCE_FILE_MISSING',
          `资源 "${resource.id}"（包 "${resource.providerPack}"）声明的源文件不存在: ${relative(
            project.projectDir,
            sourcePath,
          )}`,
          { packId: resource.providerPack, resourceId: resource.id },
        ),
      );
    }
  }

  return { ...result, issues: [...project.issues, ...result.issues, ...sourceIssues], sourceIssues };
}

/**
 * 把包内相对源路径安全地拼成绝对路径；任何试图逃出包目录的写法（../、绝对路径）
 * 都返回 undefined。
 */
export function safePackSourcePath(projectDir: string, packId: string, source: string): string | undefined {
  if (isAbsolute(source) || source.split(sep).includes('..')) {
    return undefined;
  }
  const packRoot = resolve(projectDir, packId);
  const target = resolve(packRoot, source);
  const rel = relative(packRoot, target);
  if (rel.startsWith('..') || isAbsolute(rel)) {
    return undefined;
  }
  return target;
}

export function manifestByPackId(project: LoadedProject): Map<string, PackManifest> {
  return new Map(project.manifests.map((m) => [m.id, m]));
}
