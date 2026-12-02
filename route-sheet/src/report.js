// Conflict list export: machine-readable JSON and a human Markdown summary.
// The conflict list and the SVG sheets are produced from one plan, so they can
// never disagree about geometry or style assignments.

import { DASH_PATTERNS, MARKERS } from './styles.js';
import { visionLabel } from './conflicts.js';

function locationText(issue) {
  const { location } = issue;
  if (!location) return '—';
  if (location.type === 'corridor') {
    return `共享走廊 #${location.corridorId}，长度 ${location.length.toFixed(1)} 单位`;
  }
  if (location.type === 'point') {
    return `点交叉 (${location.point.x.toFixed(1)}, ${location.point.y.toFixed(1)})`;
  }
  if (location.type === 'near') {
    return `相近并行，最小间距 ${location.gap.toFixed(2)} 单位 @ (${location.point.x.toFixed(1)}, ${location.point.y.toFixed(1)})`;
  }
  return '—';
}

function scopeText(issue) {
  const theme = issue.theme === 'both' ? '白天/夜间' : (issue.theme === 'day' ? '白天' : '夜间');
  const mode = issue.visionMode === 'all' ? '全部模拟' : visionLabel(issue.visionMode);
  return `${theme} · ${mode}`;
}

export function buildReport(plan) {
  const { project, network, issues, stats, styleMap } = plan;
  return {
    name: project.name,
    description: project.description,
    generatedAt: new Date().toISOString(),
    thresholds: project.thresholds,
    tolerances: project.tolerances,
    routes: project.routes.map((route) => ({
      id: route.id,
      label: route.label,
      color: route.color,
      protected: route.protected,
      assignedStyle: styleMap.get(route.id),
      originalStyle: route.style,
    })),
    geometry: {
      sharedCorridors: network.corridors.map((corridor) => ({
        id: corridor.id,
        routeIds: corridor.routeIds,
        laneCount: corridor.laneCount,
        length: Number(corridor.length.toFixed(3)),
        spans: Object.fromEntries([...corridor.spans.entries()].map(([id, span]) => [
          id,
          { start: Number(span[0].toFixed(3)), end: Number(span[1].toFixed(3)) },
        ])),
      })),
      pointIntersections: network.pointIntersections.map((hit) => ({
        point: { x: Number(hit.point.x.toFixed(3)), y: Number(hit.point.y.toFixed(3)) },
        routeIds: hit.routeIds,
      })),
      nearPairs: network.nearPairs.map((near) => ({
        routeIds: near.routeIds,
        minimumDistance: Number(near.distance.toFixed(3)),
      })),
    },
    stats,
    issues: issues.map((issue) => ({
      id: issue.id,
      status: issue.status,
      severity: issue.severity,
      code: issue.code,
      scope: scopeText(issue),
      routeIds: issue.routeIds,
      kind: issue.kind ?? null,
      location: locationText(issue),
      protectedColor: issue.protectedColor,
      autoFixed: issue.autoFixed,
      message: issue.message,
      suggestion: issue.suggestion,
    })),
  };
}

const CODE_TITLES = {
  'color-collapse': '色觉模拟下颜色混淆',
  'low-contrast': '背景对比度不足',
  'style-conflict': '线形/标记冗余通道冲突',
  'zoom-merge': '缩放下视觉合并',
};

export function renderMarkdown(plan) {
  const report = buildReport(plan);
  const lines = [];
  lines.push(`# ${report.name} — 路线冲突清单`);
  if (report.description) lines.push('', report.description);
  lines.push('');
  lines.push(`生成时间：${report.generatedAt}`);
  lines.push('');
  lines.push('## 汇总');
  lines.push('');
  lines.push(`- 问题总数：${report.stats.total}（未解决 ${report.stats.open} / 已给出建议 ${report.stats.resolved}）`);
  lines.push(`- 严重程度：错误 ${report.stats.error}，警告 ${report.stats.warning}`);
  lines.push(`- 共享走廊：${report.geometry.sharedCorridors.length} 条；点交叉：${report.geometry.pointIntersections.length} 个；相近并行：${report.geometry.nearPairs.length} 处`);
  lines.push(`- 阈值：ΔE000 ≥ ${report.thresholds.deltaE}，对比度 ≥ ${report.thresholds.contrast}:1`);
  lines.push('');

  lines.push('## 路线与当前样式');
  lines.push('');
  lines.push('| 路线 | 颜色 | 受保护 | 当前线形 | 当前标记 | 原始线形 | 原始标记 |');
  lines.push('| --- | --- | --- | --- | --- | --- | --- |');
  for (const route of report.routes) {
    lines.push(`| ${route.label} (${route.id}) | ${route.color} | ${route.protected ? '是' : '否'} | ${DASH_PATTERNS[route.assignedStyle.dash].label} | ${MARKERS[route.assignedStyle.marker].label} | ${DASH_PATTERNS[route.originalStyle.dash].label} | ${MARKERS[route.originalStyle.marker].label} |`);
  }
  lines.push('');

  const groups = new Map();
  for (const issue of report.issues) {
    if (!groups.has(issue.code)) groups.set(issue.code, []);
    groups.get(issue.code).push(issue);
  }
  for (const [code, group] of groups) {
    lines.push(`## ${CODE_TITLES[code] ?? code}（${group.length}）`);
    lines.push('');
    for (const issue of group) {
      lines.push(`### ${issue.id} · ${issue.severity === 'error' ? '错误' : '警告'} · ${issue.status === 'open' ? '未解决' : '已给出建议'}`);
      lines.push('');
      lines.push(`- 范围：${issue.scope}`);
      lines.push(`- 路线：${issue.routeIds.join(' / ')}`);
      lines.push(`- 位置：${issue.location}`);
      lines.push(`- 受保护颜色：${issue.protectedColor ? '是（未自动改动）' : '否'}`);
      lines.push(`- 现象：${issue.message}`);
      lines.push(`- 建议：${issue.suggestion}`);
      lines.push('');
    }
  }

  if (report.issues.length === 0) {
    lines.push('## 结论');
    lines.push('');
    lines.push('全部交叉点与共享路段在两种背景和所有视觉模拟下均可区分，无遗留问题。');
    lines.push('');
  }
  return lines.join('\n');
}
