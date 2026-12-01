// 冲突清单导出：结构化 JSON 与可读 Markdown。浏览器下载与 CLI 共用。

export function buildConflictReport(dataset, state, report, exportedAt = new Date().toISOString()) {
  return {
    schema: 'route-lab/conflicts@1',
    exportedAt,
    sample: { id: dataset.meta?.id ?? dataset.id ?? null, title: dataset.meta.title, subtitle: dataset.meta.subtitle ?? '' },
    state: {
      background: state.background ?? 'day',
      simulation: state.sim ?? 'normal',
      lanes: state.lanes !== false,
      halos: state.halos !== false,
      overlays: state.overlays !== false,
      legend: state.legend !== false,
      labels: state.labels !== false,
      styles: state.styles ?? null,
    },
    thresholds: report.thresholds,
    summary: report.summary,
    routes: report.routeAudit,
    corridors: report.corridors.map((c) => ({
      id: c.id, length: Number(c.length.toFixed(1)), routeIds: c.routeIds,
      start: c.start.map((v) => Number(v.toFixed(1))), end: c.end.map((v) => Number(v.toFixed(1))),
      laneOffset: c.laneOffset, laneGap: c.laneGap,
    })),
    crossings: report.crossings,
    closePairs: report.closePairs,
    zoomChecks: report.zoomChecks,
    findings: report.findings,
    note: '受保护颜色（protectedColor=true）不会被生成器自动修改；status=open 的条目为保留问题，需人工决策。',
  };
}

const SEV_LABEL = { blocker: '阻断', major: '重要', minor: '轻微', info: '记录' };
const STATUS_LABEL = { open: '未解决', mitigated: '已缓解', accepted: '已接受' };

export function buildMarkdown(dataset, state, report, exportedAt = new Date().toISOString()) {
  const lines = [];
  const s = report.summary;
  lines.push(`# 路线冲突清单 · ${dataset.meta.title}`);
  lines.push('');
  lines.push(`- 导出时间：${exportedAt}`);
  lines.push(`- 当前视图：背景=${state.background === 'night' ? '夜里' : '白天'}，色觉模拟=${state.sim ?? 'normal'}`);
  lines.push(`- 方案开关：车道分离=${state.lanes !== false ? '开' : '关'}，光晕=${state.halos !== false ? '开' : '关'}，重叠高亮=${state.overlays !== false ? '开' : '关'}`);
  lines.push(`- 统计：共 ${s.total} 条（未解决 ${s.open} / 已缓解 ${s.mitigated}）；阻断 ${s.blockers}、重要未决 ${s.majors}`);
  lines.push(`- 几何：共享走廊 ${s.corridors} 段，交点簇 ${s.crossings} 处，极近线对 ${s.closePairs} 对`);
  lines.push('');
  lines.push('> 原则：路线既定颜色（尤其 protectedColor）不自动改动；无法仅靠线形/标记/车道满足要求的交叉点与近线保留为 `未解决` 问题。');
  lines.push('');

  lines.push('## 问题清单（按严重度排序）');
  lines.push('');
  lines.push('| ID | 严重度 | 状态 | 类型 | 问题 | 涉及路线 | 建议 |');
  lines.push('| --- | --- | --- | --- | --- | --- | --- |');
  for (const f of report.findings) {
    const rec = (f.recommendation ?? '').replace(/\|/g, '\\|').replace(/\n/g, ' ');
    const title = f.title.replace(/\|/g, '\\|');
    lines.push(`| ${f.id} | ${SEV_LABEL[f.severity] ?? f.severity} | ${STATUS_LABEL[f.status] ?? f.status} | ${f.kind} | ${title} | ${(f.routeIds ?? []).join(', ')} | ${rec} |`);
  }
  lines.push('');

  lines.push('## 共享路段（真正共行，需沿线归属）');
  lines.push('');
  if (report.corridors.length === 0) lines.push('（无）');
  for (const c of report.corridors) {
    lines.push(`- **${c.id}**：${c.routeIds.join(' / ')}，长度约 ${c.length.toFixed(0)} 设计单位；`
      + `端点 (${c.start.map((v) => v.toFixed(0)).join(', ')}) → (${c.end.map((v) => v.toFixed(0)).join(', ')})；`
      + `车道偏移 ${JSON.stringify(c.laneOffset)}（车道间距 ${c.laneGap}）。`);
  }
  lines.push('');

  lines.push('## 交点（仅一点相交）');
  lines.push('');
  for (const x of report.crossings) {
    lines.push(`- ${x.id} @ (${x.x.toFixed(0)}, ${x.y.toFixed(0)})，类型 ${x.kind}，路线 ${x.routeIds.join(' / ')}`
      + `${x.corridorId ? `，吸附走廊 ${x.corridorId}（${x.position}）` : ''}。`);
  }
  lines.push('');

  lines.push('## 极近线与缩放可辨识性');
  lines.push('');
  for (const zc of report.zoomChecks) {
    const levelText = zc.levels.map((l) => `${l.zoom}×:${l.gapPx}px${l.pass ? '✓' : '✗'}`).join(' / ');
    lines.push(`- ${zc.closeId}（${zc.pair.join(' / ')}）净距 ${zc.distanceUnits} 单位；屏幕净距 ${levelText}；`
      + `首个达标缩放 ${zc.firstPassZoom ?? '无'}×（阈值 ${report.thresholds.zoomPxPass}px）。`);
  }
  if (report.zoomChecks.length === 0) lines.push('（无低于阈值的近线对）');
  lines.push('');

  lines.push('## 颜色审计（原色色差与色觉模拟 ΔE）');
  lines.push('');
  lines.push('| 路线 | 保护色 | 颜色 | 昼底对比度 | 夜底对比度 | 当前组合 |');
  lines.push('| --- | --- | --- | --- | --- | --- |');
  for (const r of report.routeAudit) {
    lines.push(`| ${r.name} | ${r.protectedColor ? '是' : '否'} | ${r.color} | ${r.contrast.day} | ${r.contrast.night} | ${r.style.comboId ?? `${r.style.pattern}/${r.style.marker}`} |`);
  }
  lines.push('');
  lines.push('色觉模拟采用 Machado et al. 2009 矩阵（红色盲/绿色盲/蓝色盲）与灰度；ΔE76 基于模拟后 sRGB→Lab，阈值 '
    + `${report.thresholds.cvdDeltaE}。冲突明细见同名 JSON。`);
  lines.push('');
  return lines.join('\n');
}
