import {
  BASE_PACK_ID,
  RESOURCE_TYPES,
  type Issue,
  type LoadMapping,
  type PackManifest,
  type ResolutionResult,
  type ResolvedResource,
  type ResourceEntry,
  type ResourceType,
} from './types.ts';

function makeIssue(
  code: Issue['code'],
  message: string,
  context: { packId?: string; resourceId?: string; referenceId?: string } = {},
): Issue {
  return { code, severity: 'error', message, ...context };
}

function isResourceType(value: unknown): value is ResourceType {
  return typeof value === 'string' && (RESOURCE_TYPES as readonly string[]).includes(value);
}

/**
 * 轻量结构校验：把磁盘上读到的未知 JSON 收窄为 PackManifest。
 * 结构不合法时返回问题，调用方据此跳过该包的后续语义检查。
 */
export function validateManifestShape(value: unknown, packDirName: string): { manifest?: PackManifest; issues: Issue[] } {
  const issues: Issue[] = [];
  if (typeof value !== 'object' || value === null) {
    return { issues: [makeIssue('INVALID_MANIFEST', `包 ${packDirName} 的 manifest 不是 JSON 对象`, { packId: packDirName })] };
  }
  const raw = value as Record<string, unknown>;
  if (typeof raw.id !== 'string' || raw.id.length === 0) {
    issues.push(makeIssue('INVALID_MANIFEST', `包 ${packDirName} 的 manifest 缺少字符串字段 id`, { packId: packDirName }));
  }
  if (!Array.isArray(raw.resources)) {
    issues.push(makeIssue('INVALID_MANIFEST', `包 ${packDirName} 的 manifest.resources 不是数组`, { packId: raw.id as string }));
    return { issues };
  }
  const resources: ResourceEntry[] = [];
  raw.resources.forEach((item, index) => {
    if (typeof item !== 'object' || item === null) {
      issues.push(makeIssue('INVALID_MANIFEST', `包 ${packDirName} 第 ${index} 条资源不是对象`, { packId: raw.id as string }));
      return;
    }
    const r = item as Record<string, unknown>;
    const where = `包 ${packDirName} 第 ${index} 条资源`;
    if (typeof r.id !== 'string' || r.id.length === 0) {
      issues.push(makeIssue('INVALID_MANIFEST', `${where} 缺少字符串字段 id`, { packId: raw.id as string }));
      return;
    }
    if (!isResourceType(r.type)) {
      issues.push(makeIssue('INVALID_MANIFEST', `${where}(id=${r.id}) 的 type 非法，允许值: ${RESOURCE_TYPES.join('/')}`, {
        packId: raw.id as string,
        resourceId: r.id,
      }));
      return;
    }
    if (typeof r.source !== 'string' || r.source.length === 0) {
      issues.push(makeIssue('INVALID_MANIFEST', `${where}(id=${r.id}) 缺少字符串字段 source`, {
        packId: raw.id as string,
        resourceId: r.id,
      }));
      return;
    }
    let references: string[] | undefined;
    if (r.references !== undefined) {
      if (!Array.isArray(r.references) || r.references.some((x) => typeof x !== 'string')) {
        issues.push(makeIssue('INVALID_MANIFEST', `${where}(id=${r.id}) 的 references 必须是字符串数组`, {
          packId: raw.id as string,
          resourceId: r.id,
        }));
        return;
      }
      references = r.references as string[];
    }
    resources.push({ id: r.id, type: r.type, source: r.source, ...(references ? { references } : {}) });
  });
  if (issues.length > 0) {
    return { issues };
  }
  const manifest: PackManifest = {
    id: typeof raw.id === 'string' ? raw.id : packDirName,
    name: typeof raw.name === 'string' ? raw.name : packDirName,
    resources,
  };
  return { manifest, issues };
}

/** 规范化启用列表：基础包隐式置于最低优先级，去掉显式重复并记录问题。 */
function normalizeOrder(enabledPacks: readonly string[], knownPacks: ReadonlySet<string>, issues: Issue[]): string[] {
  const order: string[] = [BASE_PACK_ID];
  const seen = new Set<string>([BASE_PACK_ID]);
  for (const packId of enabledPacks) {
    if (!knownPacks.has(packId)) {
      issues.push(makeIssue('UNKNOWN_PACK_IN_ORDER', `启用列表引用了项目中不存在的包 "${packId}"`, { packId }));
      continue;
    }
    if (seen.has(packId)) {
      issues.push(
        makeIssue('DUPLICATE_PACK_IN_ORDER', `启用列表中包 "${packId}" 出现多次，仅保留最后一次出现的位置`, { packId }),
      );
      // 移到末尾，使“最后一次”的优先级生效，行为可预期。
      order.splice(order.indexOf(packId), 1);
      order.push(packId);
      continue;
    }
    seen.add(packId);
    order.push(packId);
  }
  return order;
}

/**
 * 核心解析：给定项目全部包的 manifest 与启用顺序，生成实际加载映射并做语义校验。
 *
 * 纯函数，不读取磁盘。返回的 issues 为空时结果才可用于打包。
 */
export function resolveMapping(manifests: readonly PackManifest[], enabledPacks: readonly string[]): ResolutionResult {
  const issues: Issue[] = [];
  const byId = new Map<string, PackManifest>();
  for (const m of manifests) {
    byId.set(m.id, m);
  }

  const base = byId.get(BASE_PACK_ID);
  if (base === undefined) {
    issues.push(makeIssue('BASE_PACK_MISSING', `项目缺少基础包 "${BASE_PACK_ID}"，基础包必须存在`));
  }

  // 包目录名与 manifest.id 一致性由 fs 层调用 validateManifestShape 后再检查，
  // 这里只处理启用列表层面的未知包/重复包。
  const effectiveOrder = normalizeOrder(enabledPacks, new Set(byId.keys()), issues);

  // 1) 包内重复 ID 检查（独立于启用状态，清单本身的问题始终报出）。
  for (const manifest of manifests) {
    const seen = new Map<string, number>();
    manifest.resources.forEach((entry, index) => {
      const prev = seen.get(entry.id);
      if (prev !== undefined) {
        issues.push(
          makeIssue(
            'DUPLICATE_ID_IN_PACK',
            `包 "${manifest.id}" 中资源 ID "${entry.id}" 重复声明（第 ${prev} 条与第 ${index} 条），同一包内 ID 必须唯一`,
            { packId: manifest.id, resourceId: entry.id },
          ),
        );
      } else {
        seen.set(entry.id, index);
      }
    });
  }

  // 2) 按启用顺序后者覆盖前者，构建生效条目；同 ID 替换必须类型相同。
  const winner = new Map<string, { entry: ResourceEntry; packId: string }>();
  for (const packId of effectiveOrder) {
    const manifest = byId.get(packId);
    if (manifest === undefined) {
      continue; // 未知包已在 normalizeOrder 记录问题
    }
    const inPackSeen = new Set<string>();
    for (const entry of manifest.resources) {
      if (inPackSeen.has(entry.id)) {
        continue; // 包内重复已报错，跳过避免污染映射
      }
      inPackSeen.add(entry.id);
      const existing = winner.get(entry.id);
      if (existing !== undefined && existing.entry.type !== entry.type) {
        issues.push(
          makeIssue(
            'TYPE_MISMATCH_REPLACEMENT',
            `包 "${packId}" 的资源 "${entry.id}" 类型为 ${entry.type}，不能替换包 "${existing.packId}" 中类型为 ${existing.entry.type} 的同名资源；替换只允许类型相同`,
            { packId, resourceId: entry.id },
          ),
        );
        continue; // 保留先生效的条目
      }
      winner.set(entry.id, { entry, packId });
    }
  }

  const mapping: LoadMapping = new Map(
    [...winner.entries()]
      .map(([id, { entry, packId }]): [string, ResolvedResource] => [
        id,
        {
          id,
          type: entry.type,
          providerPack: packId,
          source: entry.source,
          references: entry.references ? [...entry.references] : [],
        },
      ])
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
  );

  // 3) 引用检查：缺失、指向停用包、循环引用，都要指出是哪条引用引起的。
  checkReferences(mapping, byId, issues);

  return { enabledPacks: [...enabledPacks], mapping, issues };
}

function checkReferences(
  mapping: LoadMapping,
  allManifests: ReadonlyMap<string, PackManifest>,
  issues: Issue[],
): void {
  for (const resource of mapping.values()) {
    for (const refId of resource.references) {
      const target = mapping.get(refId);
      if (target === undefined) {
        if (existsInAnyPack(refId, allManifests)) {
          // 资源存在于某个未启用的包。
          const ownerPacks = [...allManifests.values()]
            .filter((m: PackManifest) => m.resources.some((r) => r.id === refId))
            .map((m: PackManifest) => m.id)
            .join(', ');
          issues.push(
            makeIssue(
              'REFERENCE_IN_DISABLED_PACK',
              `资源 "${resource.id}"（包 "${resource.providerPack}"）引用了 "${refId}"，但提供它的包 [${ownerPacks}] 未在启用列表中，该引用当前不可用`,
              { packId: resource.providerPack, resourceId: resource.id, referenceId: refId },
            ),
          );
        } else {
          issues.push(
            makeIssue(
              'MISSING_REFERENCE',
              `资源 "${resource.id}"（包 "${resource.providerPack}"）引用了不存在的资源 "${refId}"，任何包都没有提供该 ID`,
              { packId: resource.providerPack, resourceId: resource.id, referenceId: refId },
            ),
          );
        }
      }
    }
  }

  // 循环引用：DFS 三色标记，环上的每条“成环引用”都单独报出并给出完整环路径。
  const state = new Map<string, 0 | 1 | 2>(); // 0=未访问 1=在栈上 2=完成
  const stack: string[] = [];
  const reported = new Set<string>();

  const visit = (id: string): void => {
    state.set(id, 1);
    stack.push(id);
    const resource = mapping.get(id);
    if (resource !== undefined) {
      for (const refId of resource.references) {
        const targetState = state.get(refId);
        if (targetState === 1) {
          const cycleStart = stack.indexOf(refId);
          const cycle = [...stack.slice(cycleStart), refId];
          const key = cycle.join('->');
          if (!reported.has(key)) {
            reported.add(key);
            issues.push(
              makeIssue(
                'CYCLIC_REFERENCE',
                `检测到循环引用，由资源 "${id}" 引用 "${refId}" 引起，环路径: ${cycle.join(' -> ')}`,
                { resourceId: id, referenceId: refId },
              ),
            );
          }
        } else if (targetState === undefined) {
          visit(refId); // 缺失目标会在上面的引用检查中报出，这里仍继续遍历
        }
      }
    }
    stack.pop();
    state.set(id, 2);
  };

  for (const id of mapping.keys()) {
    if (state.get(id) === undefined) {
      visit(id);
    }
  }
}

function existsInAnyPack(resourceId: string, manifests: ReadonlyMap<string, PackManifest>): boolean {
  for (const manifest of manifests.values()) {
    if (manifest.resources.some((r) => r.id === resourceId)) {
      return true;
    }
  }
  return false;
}
