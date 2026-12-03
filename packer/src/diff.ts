import type {
  DiffEntry,
  DiffResult,
  OutputManifest,
  OutputManifestEntry,
} from './types.ts';

/**
 * 比较两个合法配置生成的输出 manifest。
 * 分类：
 * - added: 仅配置 B 加载；
 * - removed: 仅配置 A 加载；
 * - provider-changed: 两边都加载，但提供包不同；
 *   再按 sha256 判断是否仍会读到同样的字节（sameContent）；
 * - unchanged: 提供包相同。源文件内容/引用/启用顺序未变时重复构建本身确定，
 *   因此同 provider 即视为同样内容，这里仍顺带比较 sha256 以防源文件被改动。
 */
export function diffManifests(manifestA: OutputManifest, manifestB: OutputManifest): DiffResult {
  const byIdA = new Map(manifestA.resources.map((r) => [r.id, r]));
  const byIdB = new Map(manifestB.resources.map((r) => [r.id, r]));
  const allIds = new Set([...byIdA.keys(), ...byIdB.keys()]);

  const entries: DiffEntry[] = [];
  const sameContentIds: string[] = [];

  for (const id of [...allIds].sort()) {
    const a: OutputManifestEntry | undefined = byIdA.get(id);
    const b: OutputManifestEntry | undefined = byIdB.get(id);

    if (a === undefined && b !== undefined) {
      entries.push({ id, status: 'added', packB: b.providerPack });
      continue;
    }
    if (b === undefined && a !== undefined) {
      entries.push({ id, status: 'removed', packA: a.providerPack });
      continue;
    }
    if (a === undefined || b === undefined) {
      continue; // 类型收窄，实际不可达
    }

    if (a.providerPack === b.providerPack) {
      const sameContent = a.sha256 === b.sha256;
      entries.push({ id, status: 'unchanged', packA: a.providerPack, packB: b.providerPack, sameContent });
      if (sameContent) {
        sameContentIds.push(id);
      }
    } else {
      const sameContent = a.sha256 === b.sha256;
      entries.push({
        id,
        status: 'provider-changed',
        packA: a.providerPack,
        packB: b.providerPack,
        sameContent,
      });
      if (sameContent) {
        sameContentIds.push(id);
      }
    }
  }

  return {
    enabledPacksA: manifestA.enabledPacks,
    enabledPacksB: manifestB.enabledPacks,
    entries,
    sameContentIds,
  };
}
