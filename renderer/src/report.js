// Human-readable workshop report for one placement analysis.
// Pure string assembly so it can be asserted in tests and printed on the
// exported proof sheet.

import { STATUS } from './label.js';

const STATUS_LABELS = {
  [STATUS.NORMAL]: '正常',
  [STATUS.CONFIRM]: '需确认',
  [STATUS.ILLEGAL]: '不合法',
};

function percent(value, digits = 1) {
  const sign = value > 0 ? '+' : '';
  return `${sign}${(value * 100).toFixed(digits)}%`;
}

export function statusLabel(status) {
  return STATUS_LABELS[status] ?? status;
}

/**
 * Text report covering the three requested stress locations:
 *   * 斜面 (taper/slope): meridian stretch kV and the worst slope angle.
 *   * 高度变化 (height change): min/max kV across the band and where it occurs.
 *   * 周向接头 (circumference joint): surface width of the seam tab at both
 *     ends of the band and its variation.
 */
export function formatReport(analysis) {
  if (!analysis) throw new TypeError('an analysis is required');
  const { stretch, seam, circumference, reference, band, label } = analysis;
  const h = stretch.horizontal;
  const v = stretch.vertical;
  const lines = [];
  lines.push(`结论：${statusLabel(analysis.status)}`);
  for (const reason of analysis.reasons) {
    lines.push(`- [${statusLabel(reason.severity)}] ${reason.message}`);
  }
  lines.push('');
  lines.push(`标签 ${label.width} × ${label.height} mm，包覆高度 ${band.bottom}–${band.top} mm，接头余量 ${label.seamAllowance} mm。`);
  lines.push(`零拉伸高度：${reference.zeroStretchHeight === null ? '无（宽度无精确匹配）' : `${reference.zeroStretchHeight} mm`}；对应半径 ${reference.nominalRadius} mm。`);
  lines.push(`带内周长 ${circumference.min}–${circumference.max} mm（最大/最小 ${circumference.variation.toFixed(3)} 倍）。`);
  lines.push('');
  lines.push(`周向拉伸（水平）：${percent(h.minDeviation)} 至 ${percent(h.maxDeviation)}`
    + `，出现在 ${h.minHeight} mm 与 ${h.maxHeight} mm 处。`);
  lines.push(`周向最不利：${percent(stretch.worst.deviation)}（${stretch.worst.axis === 'horizontal' ? '周向' : '纵向'}，${stretch.worst.height} mm）。`);
  lines.push('');
  lines.push(`斜面/高度变化（纵向）：${percent(v.minDeviation)} 至 ${percent(v.maxDeviation)}`
    + `，最大斜率 ${v.maxSlopeDegrees}°（${v.maxSlopeRadians} rad）。`);
  lines.push('');
  lines.push(`周向接头：平铺宽 ${seam.tab.flatWidth} mm，贴附后 ${seam.tab.minSurfaceWidth}–${seam.tab.maxSurfaceWidth} mm，`
    + `两端差异 ${seam.tab.widthVariationMm} mm（${seam.tab.widthVariationPercent.toFixed(1)}%）；`
    + `接头压合角 ${seam.overlapDegrees}°。`);
  lines.push(`接缝位置：自 ${seam.startAngleDegrees}° 起绕行 ${seam.wrapTurns} 圈；两端同经线，连续性残差 ${seam.continuity}。`);
  return lines.join('\n');
}
