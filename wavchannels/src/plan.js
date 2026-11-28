import { resolveLayout } from './layout.js';
import { MappingError, parseMappingExpression, validateMapping } from './mapping.js';

/**
 * Combine header facts, an optional explicit mapping and an optional
 * declared layout into a single plan object the CLI can report and act on.
 * A plan with `layoutStatus: 'unknown'` and no mapping is not exportable.
 */
export function buildPlan({ header, mappingText = null }) {
  const channelCount = header.format.channels;
  const resolved = resolveLayout({
    declaredLayout: header.format.layout,
    mappingText,
    channelCount,
  });

  let mapping = null;
  let mappingError = null;
  try {
    if (mappingText) {
      mapping = validateMapping(parseMappingExpression(mappingText, channelCount), { channelCount });
      // When the file also declares a layout, record the declaration next to
      // every entry so a verified reorder that differs from the header is
      // visible instead of silently overwriting the claim.
      if (resolved.declaredLayout) {
        mapping = mapping.map((entry) => ({
          ...entry,
          source: entry.source ?? resolved.declaredLayout[entry.channel],
        }));
      }
    } else if (resolved.layout) {
      mapping = validateMapping(
        resolved.layout.map((target, channel) => ({ channel, target, source: target })),
        { channelCount },
      );
    }
  } catch (error) {
    if (!(error instanceof MappingError)) throw error;
    mappingError = { code: error.code, message: error.message, details: error.details };
  }

  const declaredDifferences = [];
  if (mapping && resolved.declaredLayout) {
    for (const entry of mapping) {
      const declared = resolved.declaredLayout[entry.channel];
      if (declared !== entry.target) {
        declaredDifferences.push({
          channel: entry.channel,
          declared,
          verified: entry.target,
        });
      }
    }
  }

  const exportable = mapping !== null && !header.data.truncated;
  const blockers = [];
  if (mapping === null) {
    blockers.push(resolved.status === 'unknown'
      ? '布局未知：文件未声明声道布局，必须显式提供 --mapping。'
      : '映射无效：请修正映射表达式后重试。');
    if (mappingError) blockers.push(`映射错误 [${mappingError.code}]: ${mappingError.message}`);
  }
  if (header.data.truncated) blockers.push('data 块被截断：不能作为放映母版导出。');

  return {
    layoutStatus: resolved.status,
    declaredLayout: resolved.declaredLayout,
    layout: resolved.layout,
    layoutReason: resolved.reason ?? null,
    mapping,
    mappingError,
    exportable,
    blockers,
    channelCount,
    declaredDifferences,
  };
}
