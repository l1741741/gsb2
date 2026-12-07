// 测量明细导出：CSV（带中文表头，Excel 友好）与 JSON 完整报告。
// 记录字段同时包含模型坐标、单位、起止面编号与可信提示。

import { CATEGORY_LABELS, TRUST_LABELS, classifyThickness, summarizeRecords } from './thickness.js';

const CSV_COLUMNS = [
  ['rowId', '采样编号'],
  ['source', '来源'],
  ['label', '测点标签'],
  ['modelName', '模型名称'],
  ['unit', '单位'],
  ['startFaceId', '起始面编号'],
  ['startGroup', '起始面组'],
  ['px', '起点X'], ['py', '起点Y'], ['pz', '起点Z'],
  ['dx', '方向X'], ['dy', '方向Y'], ['dz', '方向Z'],
  ['distance', '厚度值'],
  ['category', '厚度分类'],
  ['trust', '可信级别'],
  ['exitFaceIds', '结束面编号'],
  ['exitGroups', '结束面组'],
  ['qx', '退出点X'], ['qy', '退出点Y'], ['qz', '退出点Z'],
  ['hitKind', '命中类型'],
  ['tieCount', '共点面数'],
  ['laterHitCount', '首击后交点数'],
  ['messages', '测量可信提示'],
];

const SOURCE_LABELS = { manual: '手动点选', group: '面组批量', probe: '夹具已知点', test: '测试' };

function csvCell(value) {
  if (value === null || value === undefined) return '';
  const text = Array.isArray(value) ? value.join('|') : String(value);
  if (/[",\n\r]/.test(text)) return `"${text.replace(/"/g, '""')}"`;
  return text;
}

function effectiveCategory(record, thresholds) {
  if (record.trust === 'unavailable' || record.status !== 'measured') return 'unreliable';
  return classifyThickness(record.distance, thresholds);
}

// 把一条记录展平为 CSV 行对象。
export function recordToCsvRow(record, thresholds = {}) {
  const cat = effectiveCategory(record, thresholds);
  const row = {
    rowId: record.rowId ?? record.id ?? record.seq ?? '',
    source: SOURCE_LABELS[record.source] ?? record.source ?? '',
    label: record.label ?? '',
    modelName: record.modelName ?? '',
    unit: record.unit ?? '',
    startFaceId: record.startFaceId ?? '',
    startGroup: record.startGroup ?? '',
    px: record.point?.[0] ?? '',
    py: record.point?.[1] ?? '',
    pz: record.point?.[2] ?? '',
    dx: record.direction?.[0] ?? '',
    dy: record.direction?.[1] ?? '',
    dz: record.direction?.[2] ?? '',
    distance: record.distance ?? '',
    category: CATEGORY_LABELS[cat] ?? cat,
    trust: TRUST_LABELS[record.trust] ?? record.trust ?? '',
    exitFaceIds: record.exitFaceIds ?? [],
    exitGroups: record.exitGroups ?? [],
    qx: record.exitPoint?.[0] ?? '',
    qy: record.exitPoint?.[1] ?? '',
    qz: record.exitPoint?.[2] ?? '',
    hitKind: record.hitKind ? ({ face: '面内', edge: '交边', vertex: '顶点' }[record.hitKind] ?? record.hitKind) : '',
    tieCount: record.tieCount ?? 0,
    laterHitCount: record.laterHitCount ?? 0,
    messages: (record.messages ?? []).map((m) => m.message ?? m).join('；'),
  };
  return row;
}

export function recordsToCsv(records, { thresholds = {} } = {}) {
  const header = CSV_COLUMNS.map(([, label]) => label);
  const lines = [header.map(csvCell).join(',')];
  for (const record of records) {
    const row = recordToCsvRow(record, thresholds);
    lines.push(CSV_COLUMNS.map(([key]) => csvCell(row[key])).join(','));
  }
  return lines.join('\r\n');
}

// JSON 报告：模型元数据、校验结果、采样配置、汇总与逐点明细。
export function buildJsonReport({ mesh, validation, records, config = {}, exportedAt = null } = {}) {
  const thresholds = { thinMax: config.thinMax ?? 2, thickMin: config.thickMin ?? 4 };
  const summary = summarizeRecords(records, thresholds);
  return {
    tool: 'wall-thickness-review',
    format: 'wall-thickness-report/1',
    exportedAt,
    model: {
      name: mesh?.name ?? null,
      unit: mesh?.unit ?? null,
      sourceFormat: mesh?.sourceFormat ?? null,
      sourceFile: mesh?.sourceFile ?? null,
      vertexCount: mesh?.vertices?.length ?? 0,
      faceCount: mesh?.faces?.length ?? 0,
      bounds: mesh?.bounds ?? null,
    },
    validation: validation ? {
      status: validation.status,
      counts: validation.counts,
      issues: validation.issues.map((i) => ({ code: i.code, severity: i.severity, message: i.message, faceIds: i.faceIds ?? [] })),
      components: validation.components,
    } : null,
    config: {
      group: config.group ?? '__all__',
      count: config.count ?? null,
      strategy: config.strategy ?? 'area-random',
      seed: config.seed ?? null,
      thinMax: thresholds.thinMax,
      thickMin: thresholds.thickMin,
      strictDefects: config.strictDefects ?? false,
    },
    summary,
    points: records.map((r) => ({
      rowId: r.rowId ?? r.id ?? r.seq ?? null,
      source: r.source,
      label: r.label ?? null,
      status: r.status,
      reason: r.reason ?? null,
      trust: r.trust,
      category: effectiveCategory(r, thresholds),
      unit: r.unit,
      start: {
        faceId: r.startFaceId,
        group: r.startGroup,
        coordinates: r.point,
        inwardDirection: r.direction,
        orientationMode: r.orientationMode,
      },
      measurement: {
        thickness: r.distance,
        exitFaceIds: r.exitFaceIds,
        exitGroups: r.exitGroups,
        exitCoordinates: r.exitPoint,
        hitKind: r.hitKind,
        tieFaceCount: r.tieCount,
        laterHitCount: r.laterHitCount,
        nextHitDistance: r.nextHitDistance,
      },
      flags: r.flags,
      messages: (r.messages ?? []).map((m) => ({ code: m.code, level: m.level, text: m.message ?? m })),
    })),
  };
}

export function downloadText(filename, text, mime = 'text/plain;charset=utf-8') {
  const blob = new Blob([text], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}
