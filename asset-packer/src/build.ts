/**
 * 打包器：把解析结果落成“游戏可读的包目录 + manifest.json”。
 *
 * 确定性保证：
 * - manifest 字段按固定顺序构造，resources 已按 ID 排序，packages 按启用顺序；
 * - 输出文件路径由资源 ID 与源扩展名确定性派生（outputPathForId），与源文件目录无关；
 * - manifest 不含时间戳/随机数；源内容与关系不变时，重复生成的文件路径与清单字节一致。
 *
 * 失败保可用包：
 * - 解析有 error 时直接抛 ToolError，绝不触碰已有输出目录；
 * - 先在同卷临时 staging 目录写齐并校验，再用 rename 交换；
 * - 交换前把旧目录改名备份，交换失败自动回滚，清理失败不影响旧包。
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { ToolError } from './diagnostics.ts';
import { sha256File } from './resolve.ts';
import type {
  BuildResult,
  GameManifest,
  GameResourceEntry,
  ResolvedProfile,
  VerifyResult,
} from './types.ts';

export const GAME_MANIFEST_NAME = 'manifest.json';
export const GAME_MANIFEST_FORMAT = 'gsb2-asset-package/v1';

/** 把解析结果构造成游戏侧 manifest（纯数据，键顺序固定）。 */
export function buildGameManifest(resolved: ResolvedProfile): GameManifest {
  const { profile, project, entries } = resolved;
  const packages = profile.packages.map((id, order) => ({
    id,
    order,
    role: id === project.config.basePackage ? ('base' as const) : ('optional' as const),
  }));

  const resources: GameResourceEntry[] = entries.map((e) => ({
    id: e.id,
    type: e.type,
    path: e.outputPath.split(path.sep).join('/'),
    sourcePackage: e.providerPackageId,
    sha256: e.sha256,
    size: e.size,
    references: [...e.references],
  }));

  return {
    format: GAME_MANIFEST_FORMAT,
    project: project.config.id,
    profile: profile.id,
    basePackage: project.config.basePackage,
    packages,
    resources,
  };
}

function writeJsonDeterministic(absPath: string, value: unknown): void {
  fs.mkdirSync(path.dirname(absPath), { recursive: true });
  fs.writeFileSync(absPath, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

function randomSuffix(): string {
  return crypto.randomBytes(6).toString('hex');
}

/**
 * 执行打包。解析不合法时抛 ToolError（携带全部诊断），已有输出保持不动。
 * @param outDirOverride 可选输出目录（测试用）；默认 <project.outRoot>/<profile.id>。
 */
export function buildPackage(resolved: ResolvedProfile, outDirOverride?: string): BuildResult {
  if (!resolved.ok) {
    throw new ToolError(
      resolved.diagnostics.filter((d) => d.severity === 'error'),
      `配置 "${resolved.profile.id}" 存在错误，已取消打包（现有输出保持不变）`,
    );
  }

  const { project, profile, entries } = resolved;
  const outDir = path.resolve(outDirOverride ?? path.join(project.outRoot, profile.id));
  fs.mkdirSync(path.dirname(outDir), { recursive: true });

  // 1) 同卷 staging：所有写入都先落在临时目录。
  const staging = fs.mkdtempSync(path.join(path.dirname(outDir), `.${profile.id}.stage-`));
  const writtenFiles: string[] = [];
  const warnings: string[] = [];

  try {
    const manifest = buildGameManifest(resolved);

    // 2) 拷贝胜者字节到确定性路径，并立即校验哈希/大小。
    for (const entry of entries) {
      const destRel = entry.outputPath.split(path.sep).join('/');
      const destAbs = path.join(staging, ...destRel.split('/'));
      fs.mkdirSync(path.dirname(destAbs), { recursive: true });
      fs.copyFileSync(entry.sourceAbs, destAbs);

      const copiedHash = sha256File(destAbs);
      const copiedSize = fs.statSync(destAbs).size;
      if (copiedHash !== entry.sha256 || copiedSize !== entry.size) {
        throw new Error(
          `拷贝校验失败：${entry.id} -> ${destRel}（hash ${copiedHash} !== ${entry.sha256}，size ${copiedSize} !== ${entry.size}）`,
        );
      }
      writtenFiles.push(destRel);
    }

    // 3) 写 manifest（最后写，保证它出现时其余文件已就绪）。
    writeJsonDeterministic(path.join(staging, GAME_MANIFEST_NAME), manifest);
    writtenFiles.push(GAME_MANIFEST_NAME);

    // 4) staging 自检：manifest 里每个路径都存在且哈希一致。
    for (const res of manifest.resources) {
      const abs = path.join(staging, ...res.path.split('/'));
      if (!fs.existsSync(abs)) throw new Error(`staging 缺少资源文件 ${res.path}（${res.id}）`);
      const hash = sha256File(abs);
      if (hash !== res.sha256) throw new Error(`staging 哈希校验失败 ${res.path}`);
    }

    // 5) 原子交换：旧目录 -> 备份 -> staging -> 正式目录。
    const backup = path.join(path.dirname(outDir), `.${profile.id}.old-${randomSuffix()}`);
    let oldMovedAside = false;
    try {
      if (fs.existsSync(outDir)) {
        fs.renameSync(outDir, backup);
        oldMovedAside = true;
      }
      fs.renameSync(staging, outDir);
    } catch (swapErr) {
      // 交换失败：尽力把旧包还原，再清理 staging。
      try {
        if (oldMovedAside && !fs.existsSync(outDir) && fs.existsSync(backup)) {
          fs.renameSync(backup, outDir);
        }
      } catch {
        // 回滚失败时保留 backup 供人工恢复；错误信息里给出路径。
      }
      fs.rmSync(staging, { recursive: true, force: true });
      throw new ToolError(
        `原子切换输出目录失败，已有可用包已尝试回滚：${(swapErr as Error).message}（备份：${backup}）`,
      );
    }

    // 6) 新包就位后删除旧备份；清理失败只告警——新包已通过自检并就位，不应把成功误报为失败。
    try {
      fs.rmSync(backup, { recursive: true, force: true });
    } catch (rmErr) {
      warnings.push(
        `旧版本备份目录未能删除：${backup}（${(rmErr as Error).message}）；新包已就位且校验通过，可手动删除该备份目录`,
      );
    }

    const allFiles = listRelativeFiles(outDir).sort();
    return {
      profileId: profile.id,
      outDir,
      manifestPath: path.join(outDir, GAME_MANIFEST_NAME),
      entryCount: entries.length,
      files: allFiles,
      warnings,
    };
  } catch (err) {
    // 任何准备阶段失败：清理 staging，正式目录从未被改动。
    fs.rmSync(staging, { recursive: true, force: true });
    if (err instanceof ToolError) throw err;
    throw new ToolError(`打包 "${profile.id}" 失败：${(err as Error).message}`);
  }
}

/** 递归列出目录下所有文件的相对 POSIX 路径，排序返回。 */
export function listRelativeFiles(rootDir: string): string[] {
  const out: string[] = [];
  const walk = (dir: string, prefix: string): void => {
    for (const name of fs.readdirSync(dir).sort()) {
      const abs = path.join(dir, name);
      const rel = prefix ? `${prefix}/${name}` : name;
      const stat = fs.statSync(abs);
      if (stat.isDirectory()) walk(abs, rel);
      else if (stat.isFile()) out.push(rel);
    }
  };
  if (fs.existsSync(rootDir)) walk(rootDir, '');
  return out.sort();
}

/** 校验一个已生成的包目录：manifest 可解析、每个文件存在且 sha256/size 一致。 */
export function verifyPackage(outDir: string): VerifyResult {
  const manifestPath = path.join(outDir, GAME_MANIFEST_NAME);
  const problems: string[] = [];
  let manifest: GameManifest;
  try {
    manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as GameManifest;
  } catch (err) {
    return {
      outDir,
      manifestPath,
      ok: false,
      checked: 0,
      problems: [`无法读取 manifest：${(err as Error).message}`],
    };
  }

  let checked = 0;
  for (const res of manifest.resources) {
    const abs = path.join(outDir, ...res.path.split('/'));
    if (!fs.existsSync(abs)) {
      problems.push(`[${res.id}] 缺少文件 ${res.path}`);
      continue;
    }
    const stat = fs.statSync(abs);
    if (stat.size !== res.size) {
      problems.push(`[${res.id}] 大小不符：manifest=${res.size} 实际=${stat.size}`);
    }
    const hash = sha256File(abs);
    if (hash !== res.sha256) {
      problems.push(`[${res.id}] sha256 不符：manifest=${res.sha256} 实际=${hash}`);
    }
    checked += 1;
  }

  return { outDir, manifestPath, ok: problems.length === 0, checked, problems };
}
