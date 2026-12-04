/**
 * 项目配置、包清单与 profile 的加载和结构校验。
 *
 * 设计要点：
 * - 只有 asset-project.json 本身无法读取/解析才是致命错误（抛 ToolError）。
 * - 单个包清单的结构问题收集为 PackageRecord.diagnostics，不影响其它包加载，
 *   这样 check 能一次报出全部问题，resolve 也能把诊断归属到具体启用配置。
 */
import fs from 'node:fs';
import path from 'node:path';
import { ToolError, errorDiagnostic } from './diagnostics.ts';
import type {
  Diagnostic,
  LoadedProject,
  PackageManifest,
  PackageRecord,
  Profile,
  ProjectConfigFile,
  ResourceDef,
} from './types.ts';

export const PROJECT_CONFIG_NAME = 'asset-project.json';
export const MANIFEST_NAME = 'manifest.json';
export const ID_PATTERN = /^[a-z0-9_-]+(\.[a-z0-9_-]+)+$/;
export const TYPE_PATTERN = /^[a-z][a-z0-9-]*$/;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readJsonFile(absPath: string): unknown {
  const text = fs.readFileSync(absPath, 'utf8');
  return JSON.parse(text);
}

/** 校验 source 是包目录内的相对安全路径；返回 normalize 后的相对路径或 null。 */
export function safePackageRelative(packageDir: string, rel: unknown): string | null {
  if (typeof rel !== 'string' || rel.trim() === '') return null;
  if (path.isAbsolute(rel)) return null;
  // 统一成 posix 语义后检查，避免 `a/../../b` 跳出包目录。
  const normalized = path.normalize(rel);
  if (normalized === '..' || normalized.split(path.sep).includes('..')) return null;
  const abs = path.resolve(packageDir, normalized);
  const rootWithSep = packageDir.endsWith(path.sep) ? packageDir : packageDir + path.sep;
  if (abs !== packageDir && !abs.startsWith(rootWithSep)) return null;
  return normalized;
}

interface ParsedManifest {
  manifest: PackageManifest | null;
  diagnostics: Diagnostic[];
}

/** 解析并结构校验一个包清单；尽力返回资源数组（即使有诊断）。 */
export function parsePackageManifest(raw: unknown, ctx: {
  manifestAbsPath: string;
  registryId: string;
  /** 项目根；用于把诊断 location 渲染成相对路径。缺省回退 process.cwd()。 */
  baseDir?: string;
}): ParsedManifest {
  const diagnostics: Diagnostic[] = [];
  const packageDir = path.dirname(ctx.manifestAbsPath);
  const relLocation = (p: string) => path.relative(ctx.baseDir ?? process.cwd(), p) || p;

  if (!isPlainObject(raw)) {
    diagnostics.push(
      errorDiagnostic('PACKAGE_MANIFEST_INVALID', `包清单根节点必须是对象`, {
        packageId: ctx.registryId,
        location: relLocation(ctx.manifestAbsPath),
      }),
    );
    return { manifest: null, diagnostics };
  }

  if (raw.schemaVersion !== 1) {
    diagnostics.push(
      errorDiagnostic(
        'PACKAGE_MANIFEST_INVALID',
        `包清单 schemaVersion 必须为 1（实际为 ${JSON.stringify(raw.schemaVersion)}）`,
        { packageId: ctx.registryId, location: relLocation(ctx.manifestAbsPath) },
      ),
    );
  }

  const manifestId = typeof raw.id === 'string' ? raw.id : null;
  if (!manifestId) {
    diagnostics.push(
      errorDiagnostic('PACKAGE_MANIFEST_INVALID', `包清单缺少字符串字段 "id"`, {
        packageId: ctx.registryId,
        location: relLocation(ctx.manifestAbsPath),
      }),
    );
  } else if (manifestId !== ctx.registryId) {
    diagnostics.push(
      errorDiagnostic(
        'PACKAGE_ID_MISMATCH',
        `清单 id "${manifestId}" 与 asset-project.json 登记键 "${ctx.registryId}" 不一致；启用列表按登记键引用包`,
        {
          packageId: ctx.registryId,
          location: `${relLocation(ctx.manifestAbsPath)}#id`,
          related: [{ packageId: manifestId, detail: '清单内声明的 id' }],
        },
      ),
    );
  }

  if (!Array.isArray(raw.resources)) {
    diagnostics.push(
      errorDiagnostic('PACKAGE_MANIFEST_INVALID', `包清单缺少数组字段 "resources"`, {
        packageId: ctx.registryId,
        location: `${relLocation(ctx.manifestAbsPath)}#resources`,
      }),
    );
    return { manifest: null, diagnostics };
  }

  const resources: ResourceDef[] = [];
  const seenIds = new Map<string, number>();

  raw.resources.forEach((item, index) => {
    const location = `${relLocation(ctx.manifestAbsPath)}#resources[${index}]`;
    if (!isPlainObject(item)) {
      diagnostics.push(
        errorDiagnostic('PACKAGE_MANIFEST_INVALID', `resources[${index}] 必须是对象`, {
          packageId: ctx.registryId,
          location,
        }),
      );
      return;
    }

    const id = typeof item.id === 'string' ? item.id : null;
    if (!id) {
      diagnostics.push(
        errorDiagnostic('RESOURCE_ID_INVALID', `resources[${index}] 缺少字符串 "id"`, {
          packageId: ctx.registryId,
          location,
        }),
      );
    } else if (!ID_PATTERN.test(id)) {
      diagnostics.push(
        errorDiagnostic(
          'RESOURCE_ID_INVALID',
          `资源 ID "${id}" 不合法：需为小写字母/数字/连字符且至少含一个点命名空间（例如 tex.title）`,
          { packageId: ctx.registryId, resourceId: id, location },
        ),
      );
    } else if (seenIds.has(id)) {
      diagnostics.push(
        errorDiagnostic(
          'DUPLICATE_RESOURCE_ID',
          `包 ${ctx.registryId} 内资源 ID "${id}" 重复：resources[${seenIds.get(id)}] 与 resources[${index}]`,
          {
            packageId: ctx.registryId,
            resourceId: id,
            location,
            related: [
              { packageId: ctx.registryId, resourceId: id, detail: `首次出现于 resources[${seenIds.get(id)}]` },
            ],
          },
        ),
      );
    } else {
      seenIds.set(id, index);
    }

    const type = typeof item.type === 'string' ? item.type : null;
    if (!type) {
      diagnostics.push(
        errorDiagnostic('RESOURCE_TYPE_INVALID', `资源 ${id ?? `resources[${index}]`} 缺少字符串 "type"`, {
          packageId: ctx.registryId,
          resourceId: id ?? undefined,
          location,
        }),
      );
    } else if (!TYPE_PATTERN.test(type)) {
      diagnostics.push(
        errorDiagnostic('RESOURCE_TYPE_INVALID', `资源 ${id ?? index} 的类型 "${type}" 不合法`, {
          packageId: ctx.registryId,
          resourceId: id ?? undefined,
          location,
        }),
      );
    }

    const source = safePackageRelative(packageDir, item.source);
    if (source === null) {
      diagnostics.push(
        errorDiagnostic(
          'RESOURCE_SOURCE_INVALID',
          `资源 ${id ?? `resources[${index}]`} 的 source 无效：${JSON.stringify(item.source)}；必须是包目录内的相对路径，不能绝对路径或含 ".."`,
          { packageId: ctx.registryId, resourceId: id ?? undefined, location: `${location}#source` },
        ),
      );
    }

    let references: string[] = [];
    if (item.references === undefined) {
      references = [];
    } else if (!Array.isArray(item.references) || item.references.some((r) => typeof r !== 'string')) {
      diagnostics.push(
        errorDiagnostic('PACKAGE_MANIFEST_INVALID', `资源 ${id ?? index} 的 "references" 必须是字符串数组`, {
          packageId: ctx.registryId,
          resourceId: id ?? undefined,
          location: `${location}#references`,
        }),
      );
    } else {
      references = item.references as string[];
      references.forEach((ref, refIndex) => {
        if (!ID_PATTERN.test(ref)) {
          diagnostics.push(
            errorDiagnostic(
              'REFERENCE_ID_INVALID',
              `资源 ${id ?? index} 的 references[${refIndex}] = "${ref}" 不是合法资源 ID`,
              {
                packageId: ctx.registryId,
                resourceId: id ?? undefined,
                reference: ref,
                referenceIndex: refIndex,
                location: `${location}#references[${refIndex}]`,
              },
            ),
          );
        }
      });
    }

    // 即使个别字段有问题也保留条目，供上层尽量解析。
    if (id && type && source) {
      resources.push({ id, type, source, references, resourceIndex: index });
    }
  });

  const manifest: PackageManifest | null =
    manifestId && raw.schemaVersion === 1
      ? {
          schemaVersion: 1,
          id: manifestId,
          name: typeof raw.name === 'string' ? raw.name : undefined,
          resources,
          manifestPath: ctx.manifestAbsPath,
          packageDir,
        }
      : null;

  return { manifest, diagnostics };
}

/** 加载整个资源项目（含所有登记包的清单与 profile 列表）。 */
export function loadProject(projectDir: string): LoadedProject {
  const rootDir = path.resolve(projectDir);
  const configPath = path.join(rootDir, PROJECT_CONFIG_NAME);

  let rawConfig: unknown;
  try {
    rawConfig = readJsonFile(configPath);
  } catch (err) {
    throw new ToolError(
      `无法读取项目配置 ${configPath}：${(err as Error).message}`,
      `无法读取项目配置 ${configPath}`,
    );
  }

  if (!isPlainObject(rawConfig)) {
    throw new ToolError([
      errorDiagnostic('PROJECT_CONFIG_INVALID', `项目配置 ${configPath} 根节点必须是对象`, {
        location: configPath,
      }),
    ]);
  }

  const configErrors: Diagnostic[] = [];
  if (rawConfig.schemaVersion !== 1) {
    configErrors.push(
      errorDiagnostic(
        'PROJECT_CONFIG_INVALID',
        `asset-project.json 的 schemaVersion 必须为 1（实际 ${JSON.stringify(rawConfig.schemaVersion)}）`,
        { location: configPath },
      ),
    );
  }
  if (typeof rawConfig.id !== 'string' || !rawConfig.id) {
    configErrors.push(errorDiagnostic('PROJECT_CONFIG_INVALID', 'asset-project.json 缺少字符串 "id"', { location: configPath }));
  }
  if (typeof rawConfig.basePackage !== 'string' || !rawConfig.basePackage) {
    configErrors.push(
      errorDiagnostic('PROJECT_CONFIG_INVALID', 'asset-project.json 缺少字符串 "basePackage"', { location: configPath }),
    );
  }
  if (!isPlainObject(rawConfig.packages) || Object.keys(rawConfig.packages).length === 0) {
    configErrors.push(
      errorDiagnostic('PROJECT_CONFIG_INVALID', 'asset-project.json 缺少非空 "packages" 登记对象', { location: configPath }),
    );
  } else if (
    typeof rawConfig.basePackage === 'string' &&
    !Object.prototype.hasOwnProperty.call(rawConfig.packages, rawConfig.basePackage)
  ) {
    configErrors.push(
      errorDiagnostic(
        'PROJECT_CONFIG_INVALID',
        `basePackage "${rawConfig.basePackage}" 没有在 packages 登记表中声明；基础包必须是已登记的包`,
        { location: configPath, packageId: rawConfig.basePackage },
      ),
    );
  }
  if (configErrors.length > 0) throw new ToolError(configErrors);

  const config = rawConfig as unknown as ProjectConfigFile;
  const rootWithSep = rootDir.endsWith(path.sep) ? rootDir : rootDir + path.sep;
  const isInsideRoot = (abs: string): boolean => abs === rootDir || abs.startsWith(rootWithSep);
  const profilesDir = path.resolve(rootDir, config.profilesDir ?? 'profiles');
  const outRoot = path.resolve(rootDir, config.outDir ?? 'dist');

  // 配置声明的目录按约定相对项目根；拒绝绝对路径或 ".." 逃逸，与 manifest/source 的防护口径一致。
  const dirErrors: Diagnostic[] = [];
  if (!isInsideRoot(profilesDir)) {
    dirErrors.push(
      errorDiagnostic(
        'PROJECT_CONFIG_INVALID',
        `profilesDir "${config.profilesDir ?? 'profiles'}" 解析到项目根之外：${profilesDir}`,
        { location: configPath },
      ),
    );
  }
  if (!isInsideRoot(outRoot)) {
    dirErrors.push(
      errorDiagnostic(
        'PROJECT_CONFIG_INVALID',
        `outDir "${config.outDir ?? 'dist'}" 解析到项目根之外：${outRoot}（命令行 --out 不受此限制）`,
        { location: configPath },
      ),
    );
  }
  if (dirErrors.length > 0) throw new ToolError(dirErrors);

  const packages = new Map<string, PackageRecord>();

  for (const [packageId, entry] of Object.entries(config.packages)) {
    const recordDiagnostics: Diagnostic[] = [];
    const manifestRelPath = isPlainObject(entry) ? entry.manifest : undefined;
    if (typeof manifestRelPath !== 'string' || !manifestRelPath) {
      recordDiagnostics.push(
        errorDiagnostic('PROJECT_PACKAGE_PATH_INVALID', `包 "${packageId}" 缺少 "manifest" 路径`, {
          packageId,
          location: configPath,
        }),
      );
      packages.set(packageId, {
        id: packageId,
        manifestRelPath: String(manifestRelPath ?? ''),
        manifestAbsPath: '',
        manifest: null,
        diagnostics: recordDiagnostics,
      });
      continue;
    }

    const manifestAbsPath = path.resolve(rootDir, manifestRelPath);
    if (!isInsideRoot(manifestAbsPath)) {
      recordDiagnostics.push(
        errorDiagnostic(
          'PROJECT_PACKAGE_PATH_INVALID',
          `包 "${packageId}" 的 manifest 路径 "${manifestRelPath}" 跳出了项目根目录`,
          { packageId, location: configPath },
        ),
      );
      packages.set(packageId, { id: packageId, manifestRelPath, manifestAbsPath, manifest: null, diagnostics: recordDiagnostics });
      continue;
    }

    let rawManifest: unknown;
    try {
      rawManifest = readJsonFile(manifestAbsPath);
    } catch (err) {
      recordDiagnostics.push(
        errorDiagnostic(
          'PACKAGE_MANIFEST_READ_FAILED',
          `包 "${packageId}" 清单无法读取 ${path.relative(rootDir, manifestAbsPath)}：${(err as Error).message}`,
          { packageId, location: manifestAbsPath },
        ),
      );
      packages.set(packageId, { id: packageId, manifestRelPath, manifestAbsPath, manifest: null, diagnostics: recordDiagnostics });
      continue;
    }

    const parsed = parsePackageManifest(rawManifest, { manifestAbsPath, registryId: packageId, baseDir: rootDir });
    recordDiagnostics.push(...parsed.diagnostics);
    packages.set(packageId, {
      id: packageId,
      manifestRelPath,
      manifestAbsPath,
      manifest: parsed.manifest,
      diagnostics: recordDiagnostics,
    });
  }

  let profileIds: string[] = [];
  try {
    profileIds = fs
      .readdirSync(profilesDir)
      .filter((name) => name.endsWith('.json') && fs.statSync(path.join(profilesDir, name)).isFile())
      .map((name) => name.replace(/\.json$/, ''))
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  } catch {
    // profiles 目录缺失时交由 loadProfile 报 PROFILE_NOT_FOUND；list 命令仍可工作。
    profileIds = [];
  }

  return { rootDir, configPath, config, profilesDir, outRoot, packages, profileIds };
}

/** 加载指定 profile；profileId 也可以是一个存在的 JSON 文件路径。 */
export function loadProfile(project: LoadedProject, profileIdOrPath: string): Profile {
  const diagnostics: Diagnostic[] = [];
  let profilePath: string;

  if (path.isAbsolute(profileIdOrPath) || profileIdOrPath.endsWith('.json') || profileIdOrPath.includes(path.sep)) {
    profilePath = path.resolve(profileIdOrPath);
  } else {
    profilePath = path.join(project.profilesDir, `${profileIdOrPath}.json`);
  }
  const relProfilePath = path.relative(project.rootDir, profilePath) || path.basename(profilePath);

  let raw: unknown;
  try {
    raw = readJsonFile(profilePath);
  } catch (err) {
    throw new ToolError([
      errorDiagnostic('PROFILE_NOT_FOUND', `找不到配置文件 ${relProfilePath}：${(err as Error).message}`, {
        profileId: profileIdOrPath,
        location: relProfilePath,
      }),
    ]);
  }

  let packageList: unknown;
  let description: string | undefined;
  if (Array.isArray(raw)) {
    packageList = raw;
  } else if (isPlainObject(raw)) {
    packageList = raw.packages;
    if (typeof raw.description === 'string') description = raw.description;
    if (typeof raw.name === 'string' && typeof raw.id !== 'string') {
      // 文件名始终是 profile 的稳定 ID；文件内 name 仅作展示。
      description = description ?? raw.name;
    }
  } else {
    diagnostics.push(errorDiagnostic('PROFILE_INVALID', `profile 根节点必须是包 ID 数组或含 "packages" 的对象`, { location: relProfilePath }));
    throw new ToolError(diagnostics);
  }

  if (!Array.isArray(packageList) || packageList.some((p) => typeof p !== 'string' || !p)) {
    throw new ToolError([
      errorDiagnostic('PROFILE_INVALID', `profile 的 "packages" 必须是非空字符串数组（启用顺序即优先级）`, {
        location: relProfilePath,
      }),
    ]);
  }

  const packages = packageList as string[];
  const id = path.basename(profilePath).replace(/\.json$/, '');

  const seen = new Set<string>();
  packages.forEach((pkgId, index) => {
    if (seen.has(pkgId)) {
      diagnostics.push(
        errorDiagnostic(
          'PROFILE_DUPLICATE_PACKAGE',
          `启用列表中包 "${pkgId}" 出现多次：packages[${packages.indexOf(pkgId)}] 与 packages[${index}]；同一包只能启用一次`,
          { profileId: id, packageId: pkgId, location: `${relProfilePath}#packages[${index}]` },
        ),
      );
    }
    seen.add(pkgId);
    if (!project.packages.has(pkgId)) {
      diagnostics.push(
        errorDiagnostic(
          'PACKAGE_UNKNOWN',
          `启用列表引用了未在 asset-project.json 登记的包 "${pkgId}"（packages[${index}]）`,
          { profileId: id, packageId: pkgId, location: `${relProfilePath}#packages[${index}]` },
        ),
      );
    }
  });

  if (diagnostics.length > 0) throw new ToolError(diagnostics);

  return { id, path: profilePath, description, packages };
}
