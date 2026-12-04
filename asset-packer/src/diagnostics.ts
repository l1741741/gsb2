/**
 * 诊断类型、工具错误与中文渲染。
 * 所有检查器都产出结构化 Diagnostic，CLI / 测试 / demo 共用同一套定位信息。
 */
import type { Diagnostic } from './types.ts';

/** 携带一组诊断的致命错误（例如项目配置无法读取、打包前校验失败）。 */
export class ToolError extends Error {
  readonly diagnostics: Diagnostic[];

  constructor(diagnostics: Diagnostic[] | string, message?: string) {
    const list: Diagnostic[] =
      typeof diagnostics === 'string'
        ? [{ severity: 'error', code: 'TOOL_ERROR', message: diagnostics }]
        : diagnostics;
    super(message ?? (typeof diagnostics === 'string' ? diagnostics : `检查失败，共 ${list.length} 条诊断`));
    this.name = 'ToolError';
    this.diagnostics = list;
  }
}

export function errorDiagnostic(
  code: Diagnostic['code'],
  message: string,
  extra: Partial<Diagnostic> = {},
): Diagnostic {
  return { severity: 'error', code, message, ...extra };
}

export function warningDiagnostic(
  code: Diagnostic['code'],
  message: string,
  extra: Partial<Diagnostic> = {},
): Diagnostic {
  return { severity: 'warning', code, message, ...extra };
}

/** 把一条诊断渲染成多行中文文本，突出“哪条引用引起”。 */
export function formatDiagnostic(d: Diagnostic): string {
  const icon = d.severity === 'error' ? '✖' : '⚠';
  const lines: string[] = [`${icon} [${d.code}] ${d.message}`];

  const locParts: string[] = [];
  if (d.profileId) locParts.push(`配置=${d.profileId}`);
  if (d.packageId) locParts.push(`包=${d.packageId}`);
  if (d.resourceId) locParts.push(`资源=${d.resourceId}`);
  if (d.location) locParts.push(`位置=${d.location}`);
  if (locParts.length > 0) lines.push(`    定位: ${locParts.join(' · ')}`);

  if (d.reference !== undefined) {
    const idx = d.referenceIndex === undefined ? '?' : d.referenceIndex;
    lines.push(`    问题引用: references[${idx}] = "${d.reference}"`);
  }

  if (d.chain && d.chain.length > 1) {
    // 链路逐边渲染；闭合环的最后一条边用诊断自带的 referenceIndex 标注。
    const edges: string[] = [];
    for (let i = 0; i < d.chain.length - 1; i++) {
      const isClosing = i === d.chain.length - 2 && d.referenceIndex !== undefined;
      edges.push(`${d.chain[i]} --${isClosing ? `references[${d.referenceIndex}]` : '引用'}-->`);
    }
    lines.push(`    循环链路: ${edges.join(' ')} ${d.chain[d.chain.length - 1]}`);
  }

  if (d.related && d.related.length > 0) {
    for (const r of d.related) {
      const where = [r.packageId ? `包 ${r.packageId}` : null, r.resourceId ? `资源 ${r.resourceId}` : null, r.detail]
        .filter(Boolean)
        .join(' / ');
      lines.push(`    相关方: ${where}`);
    }
  }

  return lines.join('\n');
}

export function formatDiagnostics(diagnostics: Diagnostic[]): string {
  if (diagnostics.length === 0) return '✔ 未发现问题';
  const errors = diagnostics.filter((d) => d.severity === 'error').length;
  const warnings = diagnostics.length - errors;
  const header = `共 ${diagnostics.length} 条诊断（${errors} 错误 / ${warnings} 警告）`;
  return [header, ...diagnostics.map(formatDiagnostic)].join('\n');
}

/** 诊断是否包含任一 error。 */
export function hasErrors(diagnostics: Diagnostic[]): boolean {
  return diagnostics.some((d) => d.severity === 'error');
}
