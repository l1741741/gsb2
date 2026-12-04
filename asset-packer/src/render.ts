/** 加载映射与差异报告的终端文本渲染。 */
import type { DiffReport, ResolvedProfile } from './types.ts';

function shortHash(hash: string): string {
  return hash ? `${hash.slice(0, 12)}…` : '(无哈希)';
}

/** 渲染一份解析后的实际加载映射（无论是否合法都可渲染，诊断另印）。 */
export function renderMapping(resolved: ResolvedProfile): string {
  const { profile, entries } = resolved;
  const lines: string[] = [];
  lines.push(`配置 "${profile.id}"${profile.description ? ` — ${profile.description}` : ''}`);
  lines.push(`启用顺序（后者优先替换）: ${profile.packages.join('  →  ')}`);
  lines.push(`生效资源 ${entries.length} 个（按 ID 排序）:`);

  const width = Math.max(...entries.map((e) => e.id.length), 10);
  for (const e of entries) {
    const tag = e.replaced ? ' [替换]' : '';
    lines.push('');
    lines.push(`  ${e.id.padEnd(width)}  ${e.type}${tag}`);
    lines.push(`    提供包: ${e.providerPackageId}  输出路径: ${e.outputPath}`);
    lines.push(`    源文件: ${e.sourceRel}  (${e.size} bytes, sha256 ${shortHash(e.sha256)})`);
    if (e.candidates.length > 1) {
      const chain = e.candidates
        .map((c) => `${c.packageId}#${c.orderIndex}${c.packageId === e.providerPackageId ? '★胜者' : ''}`)
        .join(' → ');
      lines.push(`    替换链: ${chain}`);
    }
    if (e.references.length > 0) {
      lines.push(`    引用: ${e.references.map((r, i) => `[${i}]${r}`).join('  ')}`);
    } else {
      lines.push(`    引用: （无）`);
    }
  }
  return lines.join('\n');
}

/** 渲染差异报告。 */
export function renderDiff(report: DiffReport): string {
  const { fromProfile, toProfile, summary, items } = report;
  const lines: string[] = [];
  lines.push(`差异查询: ${fromProfile}  →  ${toProfile}`);
  lines.push(
    `资源数 ${summary.totalFrom} → ${summary.totalTo}；新增 ${summary.added}，移除 ${summary.removed}，` +
      `换提供包 ${summary.providerChanged}，内容变化 ${summary.contentChanged}，仍同内容 ${summary.sameContent}，` +
      `引用变化 ${summary.referencesChanged}`,
  );

  const section = (title: string, pred: (i: (typeof items)[number]) => boolean): void => {
    const list = items.filter(pred);
    lines.push('');
    lines.push(`== ${title}（${list.length}） ==`);
    if (list.length === 0) {
      lines.push('  （无）');
      return;
    }
    for (const item of list) {
      if (item.status === 'added' && item.to) {
        lines.push(
          `  + ${item.id}  [新增]  提供包=${item.to.packageId} type=${item.to.type} ` +
            `路径=${item.to.outputPath} sha=${shortHash(item.to.sha256)}`,
        );
      } else if (item.status === 'removed' && item.from) {
        lines.push(
          `  - ${item.id}  [移除]  原提供包=${item.from.packageId} type=${item.from.type} ` +
            `路径=${item.from.outputPath} sha=${shortHash(item.from.sha256)}`,
        );
      } else if (item.from && item.to) {
        const flags: string[] = [];
        if (item.providerChanged) flags.push(`提供包 ${item.from.packageId} → ${item.to.packageId}`);
        flags.push(item.sameContent ? '字节相同(仍加载同样内容)' : `字节变化 ${shortHash(item.from.sha256)}→${shortHash(item.to.sha256)}`);
        if (item.referencesChanged) flags.push('引用关系变化');
        lines.push(`  ~ ${item.id}  [保留]  ${flags.join('；')}`);
      }
    }
  };

  section('新增资源（仅目标配置有）', (i) => i.status === 'added');
  section('移除资源（仅源配置有）', (i) => i.status === 'removed');
  section('换提供包', (i) => i.providerChanged);
  section('仍加载同样内容（ID 两边都有且 sha256 相同）', (i) => i.status === 'unchanged' && i.sameContent);
  section('ID 保留但内容/引用变化', (i) => i.status === 'unchanged' && (!i.sameContent || i.referencesChanged));

  return lines.join('\n');
}

/** 差异报告的 JSON 序列化（确定性键顺序由对象字面量保证）。 */
export function diffToJson(report: DiffReport): string {
  return JSON.stringify(report, null, 2) + '\n';
}
