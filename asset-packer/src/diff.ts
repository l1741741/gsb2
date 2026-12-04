/**
 * 配置差异查询：比较两个“合法配置”的实际加载映射。
 *
 * 对每个资源 ID 给出：
 * - added / removed / unchanged（相对 from -> to）；
 * - providerChanged：实际提供包是否换了（换了提供包）；
 * - sameContent：两边胜者源文件 sha256 是否相同（仍会加载同样内容）；
 * - referencesChanged：引用关系是否变化。
 */
import { ToolError } from './diagnostics.ts';
import { resolveProfile } from './resolve.ts';
import { loadProfile } from './project.ts';
import type { DiffItem, DiffReport, DiffSide, LoadedProject, ResolvedProfile } from './types.ts';

function sideOf(resolved: ResolvedProfile, id: string): DiffSide | undefined {
  const e = resolved.byId.get(id);
  if (!e) return undefined;
  return {
    packageId: e.providerPackageId,
    type: e.type,
    outputPath: e.outputPath,
    sha256: e.sha256,
    size: e.size,
  };
}

/** 比较两个 profile ID（会先解析并要求两者均合法）。 */
export function diffProfilesById(project: LoadedProject, fromProfileId: string, toProfileId: string): DiffReport {
  const fromProfile = loadProfile(project, fromProfileId);
  const toProfile = loadProfile(project, toProfileId);
  return diffResolved(project, resolveProfile(project, fromProfile), resolveProfile(project, toProfile));
}

/** 比较两个已解析结果。 */
export function diffResolved(project: LoadedProject, from: ResolvedProfile, to: ResolvedProfile): DiffReport {
  if (!from.ok || !to.ok) {
    const diags = [...from.diagnostics, ...to.diagnostics].filter((d) => d.severity === 'error');
    throw new ToolError(
      diags,
      `差异查询要求两个配置都合法：${from.profile.id} ok=${from.ok}，${to.profile.id} ok=${to.ok}`,
    );
  }
  void project;

  const ids = new Set<string>([...from.byId.keys(), ...to.byId.keys()]);
  const items: DiffItem[] = [];

  for (const id of [...ids].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))) {
    const a = from.byId.get(id);
    const b = to.byId.get(id);
    const fromSide = sideOf(from, id);
    const toSide = sideOf(to, id);

    if (a && !b) {
      items.push({
        id,
        status: 'removed',
        from: fromSide,
        providerChanged: false,
        sameContent: false,
        referencesChanged: false,
      });
    } else if (!a && b) {
      items.push({
        id,
        status: 'added',
        to: toSide,
        providerChanged: false,
        sameContent: false,
        referencesChanged: false,
      });
    } else if (a && b && fromSide && toSide) {
      const providerChanged = a.providerPackageId !== b.providerPackageId;
      const sameContent = a.sha256 !== '' && a.sha256 === b.sha256;
      const referencesChanged =
        a.references.length !== b.references.length || a.references.some((r, i) => r !== b.references[i]);
      items.push({
        id,
        status: 'unchanged',
        from: fromSide,
        to: toSide,
        providerChanged,
        sameContent,
        referencesChanged,
      });
    }
  }

  const summary = {
    totalFrom: from.entries.length,
    totalTo: to.entries.length,
    added: items.filter((i) => i.status === 'added').length,
    removed: items.filter((i) => i.status === 'removed').length,
    providerChanged: items.filter((i) => i.providerChanged).length,
    contentChanged: items.filter((i) => i.status === 'unchanged' && !i.sameContent).length,
    sameContent: items.filter((i) => i.status === 'unchanged' && i.sameContent).length,
    referencesChanged: items.filter((i) => i.referencesChanged).length,
  };

  return { fromProfile: from.profile.id, toProfile: to.profile.id, summary, items };
}
