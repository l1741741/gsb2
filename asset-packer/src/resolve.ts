/**
 * 核心解析器：把一份有明确顺序的启用列表解析成游戏可用的实际加载映射。
 *
 * 规则：
 * 1. 启用列表顺序即优先级：下标越大越晚加载，同一资源 ID 的候选中最后一个为胜者。
 * 2. 跨包同 ID 属于“替换”，所有候选类型必须相同，否则 TYPE_MISMATCH。
 * 3. 每个启用包内声明的源文件都必须存在（检查整包完整性，不只检查胜者）。
 * 4. 只对胜者的引用做图校验：
 *    - 目标 ID 在任一启用包中提供 -> 正常边；
 *    - 目标 ID 仅由未启用包提供 -> REFERENCE_TO_DISABLED_PACKAGE（点名引用下标与提供包）；
 *    - 项目中根本没有 -> MISSING_REFERENCE。
 * 5. 对已解析的引用边做 DFS 环检测，CYCLE 诊断带完整链路与闭合边下标。
 *
 * 解析器尽量收集全部诊断而不是遇到第一条就停，便于一次修完。
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { errorDiagnostic, warningDiagnostic } from './diagnostics.ts';
import { ID_PATTERN, loadProfile } from './project.ts';
import type {
  Diagnostic,
  LoadedProject,
  Profile,
  ProviderCandidate,
  ResolvedEntry,
  ResolvedProfile,
} from './types.ts';

/** 资源 ID -> 输出包内确定性路径：`files/tex/title.png`。 */
export function outputPathForId(id: string, sourceRel: string): string {
  const segments = id.split('.');
  const ext = path.extname(sourceRel); // 含点，例如 ".png"；无扩展名时为 ""
  return ['files', ...segments].join('/') + ext;
}

export function sha256File(absPath: string): string {
  const hash = crypto.createHash('sha256');
  hash.update(fs.readFileSync(absPath));
  return hash.digest('hex');
}

/** 汇总项目内所有包对某个资源 ID 的提供方（含未启用包，用于“引用停用包”归因）。 */
function findAllProviders(project: LoadedProject, id: string): { packageId: string; sourceRel: string }[] {
  const out: { packageId: string; sourceRel: string }[] = [];
  for (const record of project.packages.values()) {
    const def = record.manifest?.resources.find((r) => r.id === id);
    if (def) out.push({ packageId: record.id, sourceRel: def.source });
  }
  return out;
}

/** 对单个已加载 profile 执行解析。 */
export function resolveProfile(project: LoadedProject, profile: Profile): ResolvedProfile {
  const diagnostics: Diagnostic[] = [];
  diagnostics.push(...collectProfilePackageDiagnostics(project, profile));

  const enabledPackages = profile.packages.filter((id) => project.packages.has(id));

  // 基础包规则：必须启用且排在第一位。
  const baseId = project.config.basePackage;
  const baseIndex = profile.packages.indexOf(baseId);
  if (baseIndex === -1) {
    diagnostics.push(
      errorDiagnostic(
        'BASE_NOT_ENABLED',
        `启用列表缺少基础包 "${baseId}"；基础包一定存在，每个合法配置都必须启用它`,
        { profileId: profile.id, packageId: baseId, location: profile.path },
      ),
    );
  } else if (baseIndex !== 0) {
    diagnostics.push(
      errorDiagnostic(
        'BASE_NOT_FIRST',
        `基础包 "${baseId}" 必须位于启用列表第一位（当前在 packages[${baseIndex}]）；可选包在其后按顺序覆盖`,
        { profileId: profile.id, packageId: baseId, location: `${profile.path}#packages[${baseIndex}]` },
      ),
    );
  }

  // 聚合每个 ID 的候选提供方（保持启用顺序），同时检查所有启用包的源文件存在性。
  const candidatesById = new Map<string, ProviderCandidate[]>();

  profile.packages.forEach((packageId, orderIndex) => {
    const record = project.packages.get(packageId);
    if (!record) return; // PACKAGE_UNKNOWN 已在 loadProfile 阶段报告
    if (record.diagnostics.length > 0) {
      // 清单自身的结构诊断归属到本配置（同一包在别的配置里也会被各自带出）。
      for (const d of record.diagnostics) diagnostics.push({ ...d, profileId: profile.id });
    }
    const manifest = record.manifest;
    if (!manifest) return;

    for (const def of manifest.resources) {
      const sourceAbs = path.join(manifest.packageDir, def.source);
      if (!fs.existsSync(sourceAbs) || !fs.statSync(sourceAbs).isFile()) {
        diagnostics.push(
          errorDiagnostic(
            'SOURCE_MISSING',
            `资源 "${def.id}"（包 ${packageId}）声明的源文件不存在：${def.source}（绝对路径 ${sourceAbs}）`,
            {
              profileId: profile.id,
              packageId,
              resourceId: def.id,
              location: `${record.manifestRelPath}#resources[${def.resourceIndex}]#source`,
              related: [{ detail: `期望文件 ${sourceAbs}` }],
            },
          ),
        );
      }

      const candidate: ProviderCandidate = {
        packageId,
        orderIndex,
        type: def.type,
        sourceRel: def.source,
        sourceAbs,
        manifestPath: manifest.manifestPath,
        resourceIndex: def.resourceIndex,
      };
      const list = candidatesById.get(def.id) ?? [];
      list.push(candidate);
      candidatesById.set(def.id, list);
    }
  });

  // 构造映射条目 + 跨包替换类型校验。
  const entries: ResolvedEntry[] = [];
  for (const [id, candidates] of candidatesById) {
    const types = new Set(candidates.map((c) => c.type));
    if (types.size > 1) {
      const typeDetail = candidates
        .map((c) => `${c.packageId}@order${c.orderIndex}=${c.type}(${c.sourceRel})`)
        .join('；');
      diagnostics.push(
        errorDiagnostic(
          'TYPE_MISMATCH',
          `资源 ID "${id}" 被多个包以不同类型提供，替换只允许同类型：${typeDetail}`,
          {
            profileId: profile.id,
            resourceId: id,
            related: candidates.map((c) => ({
              packageId: c.packageId,
              resourceId: id,
              detail: `type=${c.type}，来源 ${c.sourceRel}（启用序号 ${c.orderIndex}）`,
            })),
          },
        ),
      );
    }

    // 胜者 = 启用顺序中最后一个候选（优先级由配置顺序确定）。
    const winner = candidates[candidates.length - 1];
    const winnerRecord = project.packages.get(winner.packageId);
    const winnerDef = winnerRecord?.manifest?.resources.find(
      (r) => r.id === id && r.resourceIndex === winner.resourceIndex,
    );
    const references = winnerDef?.references ?? [];

    let sha256 = '';
    let size = 0;
    try {
      if (fs.existsSync(winner.sourceAbs) && fs.statSync(winner.sourceAbs).isFile()) {
        sha256 = sha256File(winner.sourceAbs);
        size = fs.statSync(winner.sourceAbs).size;
      }
    } catch {
      // 哈希失败按源缺失处理，诊断已在上面记录。
    }

    entries.push({
      id,
      type: winner.type,
      providerPackageId: winner.packageId,
      sourceRel: winner.sourceRel,
      sourceAbs: winner.sourceAbs,
      outputPath: outputPathForId(id, winner.sourceRel),
      sha256,
      size,
      references,
      referenceEdges: references.map((to, index) => ({ index, to })),
      candidates,
      replaced: candidates.length > 1,
    });
  }

  entries.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const byId = new Map(entries.map((e) => [e.id, e]));

  // 引用校验（只针对胜者声明的引用）。
  for (const entry of entries) {
    entry.referenceEdges.forEach((edge) => {
      const ref = edge.to;
      const refIndex = edge.index;
      if (!ID_PATTERN.test(ref)) {
        // 非法 ID 已在清单结构校验阶段产生 REFERENCE_ID_INVALID（带 references 下标与位置），
        // 该包诊断也已随启用包聚合进本次结果，这里不再重复上报。
        return;
      }

      if (byId.has(ref)) return; // 正常解析到生效资源

      const allProviders = findAllProviders(project, ref);
      if (allProviders.length > 0) {
        const disabled = allProviders.filter((p) => !profile.packages.includes(p.packageId));
        const enabledProviders = allProviders.filter((p) => profile.packages.includes(p.packageId));
        if (enabledProviders.length === 0 && disabled.length > 0) {
          diagnostics.push(
            errorDiagnostic(
              'REFERENCE_TO_DISABLED_PACKAGE',
              `资源 "${entry.id}"（包 ${entry.providerPackageId}）的 references[${refIndex}] 引用了 "${ref}"，` +
                `但该 ID 仅由未启用包提供：${disabled.map((p) => `"${p.packageId}"（${p.sourceRel}）`).join('、')}。` +
                `当前启用列表 [${profile.packages.join(', ')}] 不含这些包。`,
              {
                profileId: profile.id,
                packageId: entry.providerPackageId,
                resourceId: entry.id,
                reference: ref,
                referenceIndex: refIndex,
                related: disabled.map((p) => ({
                  packageId: p.packageId,
                  resourceId: ref,
                  detail: `提供源文件 ${p.sourceRel}，但该包未在启用列表中`,
                })),
              },
            ),
          );
        } else {
          // 理论上不会发生（启用包提供就会进 byId），保守报缺失。
          diagnostics.push(
            errorDiagnostic('MISSING_REFERENCE', `资源 "${entry.id}" 的 references[${refIndex}] 引用 "${ref}" 无法解析`, {
              profileId: profile.id,
              packageId: entry.providerPackageId,
              resourceId: entry.id,
              reference: ref,
              referenceIndex: refIndex,
            }),
          );
        }
      } else {
        diagnostics.push(
          errorDiagnostic(
            'MISSING_REFERENCE',
            `资源 "${entry.id}"（包 ${entry.providerPackageId}）的 references[${refIndex}] = "${ref}" 在所有已登记包中都不存在`,
            {
              profileId: profile.id,
              packageId: entry.providerPackageId,
              resourceId: entry.id,
              reference: ref,
              referenceIndex: refIndex,
            },
          ),
        );
      }
    });
  }

  detectCycles(entries, diagnostics, profile.id);
  detectOutputPathConflicts(entries, diagnostics, profile.id);
  checkSceneEmbeddedRefs(entries, diagnostics, profile.id);

  const ok = !diagnostics.some((d) => d.severity === 'error');
  return { project, profile, enabledPackages, entries, byId, diagnostics, ok };
}

/** 收集 profile 自身的结构性诊断（重复包、未知包等）；loadProfile 抛错时由调用方处理。 */
function collectProfilePackageDiagnostics(project: LoadedProject, profile: Profile): Diagnostic[] {
  const out: Diagnostic[] = [];
  const seen = new Set<string>();
  profile.packages.forEach((pkgId, index) => {
    if (seen.has(pkgId)) {
      out.push(
        errorDiagnostic(
          'PROFILE_DUPLICATE_PACKAGE',
          `启用列表中包 "${pkgId}" 重复出现在 packages[${index}]`,
          { profileId: profile.id, packageId: pkgId, referenceIndex: index, location: profile.path },
        ),
      );
    }
    seen.add(pkgId);
    if (!project.packages.has(pkgId)) {
      out.push(
        errorDiagnostic(
          'PACKAGE_UNKNOWN',
          `启用列表引用了未登记的包 "${pkgId}"（packages[${index}]）`,
          { profileId: profile.id, packageId: pkgId, referenceIndex: index, location: profile.path },
        ),
      );
    }
  });
  return out;
}

/**
 * 在“已解析引用边”构成的图上做 DFS 环检测。
 * 每条回边产生一条 CYCLE 诊断，chain 为首尾相同的 ID 序列，
 * referenceIndex 指向闭合环的那条引用（即“引起循环的引用”）。
 */
function detectCycles(entries: ResolvedEntry[], diagnostics: Diagnostic[], profileId: string): void {
  const byId = new Map(entries.map((e) => [e.id, e]));
  const state = new Map<string, 0 | 1 | 2>(); // 0 未访问 / 1 在当前栈 / 2 完成
  const stack: string[] = [];
  const edgeInto = new Map<string, { from: string; index: number; to: string }>();
  const reportedClosingEdges = new Set<string>();

  const dfs = (id: string): void => {
    state.set(id, 1);
    stack.push(id);
    const entry = byId.get(id);
    if (entry) {
      for (const edge of entry.referenceEdges) {
        if (!byId.has(edge.to)) continue; // 未解析边已由引用校验报告
        const targetState = state.get(edge.to) ?? 0;
        if (targetState === 0) {
          edgeInto.set(edge.to, { from: id, index: edge.index, to: edge.to });
          dfs(edge.to);
        } else if (targetState === 1) {
          // 找到回边：从栈中 target 位置到栈顶构成环，当前边闭合。
          const cycleStart = stack.indexOf(edge.to);
          const cycleNodes = stack.slice(cycleStart); // edge.to ... id
          const closingKey = `${id}#${edge.index}->${edge.to}`;
          if (!reportedClosingEdges.has(closingKey)) {
            reportedClosingEdges.add(closingKey);
            const chain = [...cycleNodes, edge.to];
            const providerOf = (rid: string) => byId.get(rid)?.providerPackageId ?? '?';
            diagnostics.push(
              errorDiagnostic(
                'CYCLE_REFERENCE',
                `检测到循环引用：${chain.join(' → ')}。闭合环由资源 "${id}"（包 ${providerOf(id)}）的 ` +
                  `references[${edge.index}] = "${edge.to}" 引起；环上各边均为清单中声明的引用。`,
                {
                  profileId,
                  resourceId: id,
                  reference: edge.to,
                  referenceIndex: edge.index,
                  chain,
                  related: cycleNodes.map((n) => ({
                    packageId: providerOf(n),
                    resourceId: n,
                    detail: `环上节点`,
                  })),
                },
              ),
            );
          }
        }
      }
    }
    stack.pop();
    state.set(id, 2);
  };

  for (const entry of entries) {
    if ((state.get(entry.id) ?? 0) === 0) dfs(entry.id);
  }
}

/**
 * 输出路径冲突预检。
 * outputPath 由 ID 点分段 + 源扩展名派生：两个不同 ID 不会得到完全相同路径，
 * 但存在前缀冲突——较短 ID 的源无扩展名时输出 `files/a/b`（文件），
 * 更长的点分 ID `a.b.c` 会派生 `files/a/b/c<ext>`，需要把 `files/a/b` 建成目录，
 * 拷贝时 EEXIST。这里在解析期直接报 OUTPUT_PATH_CONFLICT，让 check 拦截、build 不动输出。
 */
function detectOutputPathConflicts(entries: ResolvedEntry[], diagnostics: Diagnostic[], profileId: string): void {
  const byPath = new Map<string, ResolvedEntry>();
  for (const entry of entries) {
    const same = byPath.get(entry.outputPath);
    if (same) {
      diagnostics.push(
        errorDiagnostic(
          'OUTPUT_PATH_CONFLICT',
          `资源 "${entry.id}" 与 "${same.id}" 派生了相同的输出路径 ${entry.outputPath}`,
          {
            profileId,
            resourceId: entry.id,
            related: [
              { resourceId: same.id, packageId: same.providerPackageId, detail: `同样输出到 ${same.outputPath}` },
            ],
          },
        ),
      );
    }
    byPath.set(entry.outputPath, entry);
  }

  const paths = [...byPath.keys()].sort();
  for (const p of paths) {
    const child = paths.find((q) => q !== p && q.startsWith(`${p}/`));
    if (!child) continue;
    const fileEntry = byPath.get(p)!;
    const dirEntry = byPath.get(child)!;
    diagnostics.push(
      errorDiagnostic(
        'OUTPUT_PATH_CONFLICT',
        `输出路径前缀冲突：资源 "${fileEntry.id}" 的输出 ${p} 是一个文件，而资源 "${dirEntry.id}" 的输出 ${child} ` +
          `需要把 ${p} 作为目录。请给无扩展名的源文件补充扩展名，或调整相关资源 ID / source。`,
        {
          profileId,
          resourceId: fileEntry.id,
          related: [
            {
              resourceId: fileEntry.id,
              packageId: fileEntry.providerPackageId,
              detail: `输出路径 ${p}（源 ${fileEntry.sourceRel}，无扩展名）`,
            },
            {
              resourceId: dirEntry.id,
              packageId: dirEntry.providerPackageId,
              detail: `输出路径 ${child}（源 ${dirEntry.sourceRel}）`,
            },
          ],
        },
      ),
    );
  }
}

/**
 * 可选一致性检查：scene 类型的 JSON 源文件里若内嵌了 resourceRefs，
 * 应与清单 references 一致。不一致只给警告（清单是权威关系）。
 */
function checkSceneEmbeddedRefs(entries: ResolvedEntry[], diagnostics: Diagnostic[], profileId: string): void {
  for (const entry of entries) {
    if (entry.type !== 'scene' || !entry.sourceRel.toLowerCase().endsWith('.json')) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(fs.readFileSync(entry.sourceAbs, 'utf8'));
    } catch {
      // 场景 JSON 本身解析失败不属于本工具清单校验范围（打包会原样拷贝），跳过。
      continue;
    }
    if (!parsed || typeof parsed !== 'object') continue;
    const embedded = (parsed as Record<string, unknown>).resourceRefs;
    if (!Array.isArray(embedded) || embedded.some((r) => typeof r !== 'string')) continue;
    const embeddedRefs = embedded as string[];
    const manifestRefs = entry.references;
    const same =
      embeddedRefs.length === manifestRefs.length && embeddedRefs.every((r, i) => r === manifestRefs[i]);
    if (!same) {
      diagnostics.push(
        warningDiagnostic(
          'SCENE_EMBEDDED_REFS_MISMATCH',
          `场景 "${entry.id}" 的 JSON 内嵌 resourceRefs [${embeddedRefs.join(', ')}] 与清单 references [${manifestRefs.join(', ')}] 不一致；打包以清单为准`,
          { profileId, packageId: entry.providerPackageId, resourceId: entry.id },
        ),
      );
    }
  }
}

/** 按 profile ID 加载并解析的便捷入口。 */
export function resolveProfileById(project: LoadedProject, profileId: string): ResolvedProfile {
  const profile = loadProfile(project, profileId);
  return resolveProfile(project, profile);
}
