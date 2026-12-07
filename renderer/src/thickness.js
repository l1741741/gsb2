// 壁厚测量：单点测量、面组多点采样、阈值分类与可信提示。
//
// 关键语义（对应任务要求）：
//  1. 从选中表面点沿“面向实体内部”的法向射线，取第一个正距离交点为退出点；
//     起点所在面按面编号排除，t≈0 的自交/共起点噪声由近距阈值过滤。
//  2. 退出点若落在交边/顶点，会收集同一 t 容差内的全部共点面并标记
//     edge / vertex 与全部结束面编号；距离本身仍是该交点的真实距离。
//  3. 镂空/嵌套模型在第一击之后的所有交点只记录数量，绝不参与厚度计算。
//  4. 开放边/朝向异常等拓扑问题进入可信级别与中文提示；无首击标不可用。

import { normalize, scale, add, formatNumber } from './math3d.js';
import { intersectMesh, resolveInwardDirection } from './raycast.js';
import { validateMesh, pointOnOpenEdge } from './validate.js';

// 小于该距离（×网格对角线）的交点视为起点自交/共边起点噪声。
export const NEAR_T_REL = 1e-7;
// 同一退出位置的并列交点分组容差（×对角线）。
export const TIE_T_REL = 1e-6;
// 重心坐标分量小于该值即认为交点贴在三角形边/顶点上。
export const EDGE_BARY_EPS = 1e-6;

export const TRUST_LABELS = Object.freeze({
  high: '可信',
  edge: '共边/顶点命中',
  pending: '待确认',
  unavailable: '不可用',
});

export const CATEGORY_LABELS = Object.freeze({
  thin: '薄',
  medium: '中等',
  thick: '厚',
  unreliable: '无可靠结果',
});

const TRUST_RANK = { high: 0, edge: 1, pending: 2, unavailable: 3 };

function makeMessage(code, message, level = 'warn') {
  return { code, message, level };
}

// 按可配置阈值分类。thinMax：≤ 该值为薄；thickMin：≥ 该值为厚；之间为中等。
export function classifyThickness(distance, { thinMax = 2, thickMin = 4 } = {}) {
  if (!Number.isFinite(distance)) return 'unreliable';
  if (distance <= thinMax) return 'thin';
  if (distance >= thickMin) return 'thick';
  return 'medium';
}

// 测量一个表面点。
// input: { faceId, point:[x,y,z], id?, source?, label? }
// options: { validation?, strictDefects? }
export function measureThickness(mesh, input, options = {}) {
  const validation = options.validation ?? validateMesh(mesh);
  const strictDefects = options.strictDefects === true;
  const diag = mesh.bounds.diag;
  const nearT = NEAR_T_REL * diag;
  const tieT = TIE_T_REL * diag;

  const base = {
    id: input.id ?? null,
    source: input.source ?? 'manual',
    label: input.label ?? null,
    modelName: mesh.name,
    unit: mesh.unit,
    status: 'unavailable', // 成功测得首击后改为 'measured'
    reason: null,
    point: input.point ? [...input.point] : null,
    direction: null,
    startFaceId: input.faceId ?? null,
    startGroup: null,
    distance: null,
    exitFaceIds: [],
    exitGroups: [],
    exitPoint: null,
    hitKind: null,
    tieCount: 0,
    laterHitCount: 0,
    nextHitDistance: null,
    orientationMode: null,
    trust: 'unavailable',
    flags: [],
    messages: [],
    validationStatus: validation.status,
    meshIssueCount: validation.counts.errors + validation.counts.warnings,
  };

  const face = input.faceId ? mesh.faceById.get(input.faceId) : null;
  if (!face) {
    base.messages.push(makeMessage('bad-face', `起始面编号不存在: ${input.faceId ?? '(未指定)'}`, 'error'));
    base.reason = 'bad-face';
    return base;
  }
  base.startGroup = face.group;
  if (!input.point || !input.point.every(Number.isFinite)) {
    base.messages.push(makeMessage('bad-point', '采样点坐标无效', 'error'));
    base.reason = 'bad-point';
    return base;
  }
  if (face.normal[0] === 0 && face.normal[1] === 0 && face.normal[2] === 0) {
    base.messages.push(makeMessage('degenerate-start', `起始面 ${face.id} 为退化面（面积近零），测量不可用`, 'error'));
    base.reason = 'degenerate-start';
    return base;
  }

  const resolved = resolveInwardDirection(mesh, face, input.point, validation);
  base.orientationMode = resolved.mode;
  if (resolved.mode === 'degenerate' || !resolved.dir || resolved.dir.every((n) => n === 0)) {
    base.messages.push(makeMessage('orientation-unresolved', resolved.message ?? '无法确定向内法向', 'error'));
    base.reason = 'orientation-unresolved';
    return base;
  }
  const dir = normalize(resolved.dir);
  base.direction = dir;
  if (resolved.ambiguous) {
    base.flags.push('orientation-assumed');
    base.messages.push(makeMessage('orientation-assumed', resolved.message ?? '实体侧朝向无法自动判定，按 -法向 尝试，读数待确认'));
  }

  const hits = intersectMesh(mesh, input.point, dir, {
    skipFaceIds: new Set([face.id]),
    minT: nearT,
  });

  // 起点本身是否落在开放边上（用户点在缺面边界上）。
  const startOpenEdge = pointOnOpenEdge(input.point, validation, mesh);
  if (startOpenEdge) {
    base.flags.push('start-on-open-edge');
    base.messages.push(makeMessage(
      'start-open-edge',
      `采样起点位于开放边 ${startOpenEdge.key}（面 ${startOpenEdge.faceId} 的缺面边界），该读数待确认`,
    ));
  }

  if (hits.length === 0) {
    base.reason = 'no-exit-hit';
    base.trust = 'unavailable';
    base.flags.push('no-exit-hit');
    const openHint = validation.openEdges.length > 0
      ? `网格存在 ${validation.openEdges.length} 条开放边，射线很可能从缺面/破洞逸出`
      : '射线方向上未遇到任何其他面（可能朝向错误或网格不闭合）';
    base.messages.push(makeMessage(
      'no-exit-hit',
      `沿向内法向在 ${nearT.toPrecision(3)} 以外未遇到第一个退出面：${openHint}；结果标记为无可靠结果`,
      'error',
    ));
    return base;
  }

  const t0 = hits[0].t;
  const tieGroup = hits.filter((h) => h.t <= t0 + tieT);
  const later = hits.slice(tieGroup.length);
  const exitPoint = add(input.point, scale(dir, t0));

  base.status = 'measured';
  base.distance = t0;
  base.exitPoint = exitPoint;
  base.exitFaceIds = tieGroup.map((h) => h.faceId);
  base.exitGroups = [...new Set(tieGroup.map((h) => h.group))];
  base.tieCount = tieGroup.length;
  base.laterHitCount = later.length;
  base.nextHitDistance = later.length > 0 ? later[0].t : null;

  // 判定命中位置：边 / 顶点 / 面内。
  let edgeLike = false;
  let vertexLike = false;
  for (const h of tieGroup) {
    const nearZero = h.bary.filter((w) => Math.abs(w) <= EDGE_BARY_EPS).length;
    if (nearZero >= 2) vertexLike = true;
    else if (nearZero === 1) edgeLike = true;
  }
  const hitOnOpenEdge = pointOnOpenEdge(exitPoint, validation, mesh);
  if (vertexLike) base.hitKind = 'vertex';
  else if (edgeLike || tieGroup.length >= 2) base.hitKind = 'edge';
  else base.hitKind = 'face';

  // 可信级别升级。
  let trust = 'high';
  const escalate = (level) => {
    if (TRUST_RANK[level] > TRUST_RANK[trust]) trust = level;
  };

  if (base.hitKind === 'vertex') {
    base.flags.push('vertex-hit');
    escalate('edge');
    base.messages.push(makeMessage(
      'vertex-hit',
      `退出点是多个面共用的顶点（${tieGroup.length} 个面：${base.exitFaceIds.join('、')}），距离=${formatNumber(t0)} ${mesh.unit} 为到该共用交点的距离，建议在相邻面内补点复核`,
      'info',
    ));
  } else if (base.hitKind === 'edge') {
    base.flags.push('edge-hit');
    escalate('edge');
    base.messages.push(makeMessage(
      'edge-hit',
      `退出点落在交边上，${tieGroup.length} 个面共点（${base.exitFaceIds.join('、')}）；距离=${formatNumber(t0)} ${mesh.unit} 为到交边的真实距离，可与已知几何对照，建议面内补点复核`,
      'info',
    ));
  }

  if (hitOnOpenEdge) {
    base.flags.push('open-edge-exit');
    escalate('pending');
    base.messages.push(makeMessage(
      'open-edge-exit',
      `退出点位于开放边 ${hitOnOpenEdge.key}（缺面边界，当前仅 ${hitOnOpenEdge.faceId} 等单侧有面），厚度读数待确认`,
    ));
  }

  // 起止面是否直接卷入校验问题。
  const issueSet = new Set(validation.issueFaceIds);
  const endpointIds = [base.startFaceId, ...base.exitFaceIds];
  const implicated = endpointIds.filter((id) => issueSet.has(id));
  if (implicated.length > 0) {
    base.flags.push('defect-face-endpoint');
    escalate('pending');
    const related = validation.issues.filter((iss) => iss.faceIds?.some((fid) => implicated.includes(fid)));
    const codes = [...new Set(related.map((i) => i.code))].join('、');
    base.messages.push(makeMessage(
      'defect-face-endpoint',
      `起止面（${[...new Set(implicated)].join('、')}）涉及网格缺陷（${codes || '拓扑问题'}），读数已算出但拓扑不完整，标记为待确认`,
    ));
  } else if (validation.status !== 'clean') {
    base.messages.push(makeMessage(
      'mesh-issues-elsewhere',
      `网格另有 ${base.meshIssueCount} 项校验问题，但本测点起止面未直接涉及；全局校验仍需处理`,
      'info',
    ));
  }

  if (resolved.ambiguous) escalate('pending');

  if (later.length > 0) {
    base.flags.push('later-hits-truncated');
    base.messages.push(makeMessage(
      'later-hits',
      `第一击之后射线还穿过 ${later.length} 个面（最近一个在 t=${formatNumber(later[0].t)}），属于空气/另一壁的后续交点，已按“第一次离开实体”截断，未计入厚度`,
      'info',
    ));
  }

  if (strictDefects && trust === 'pending') {
    trust = 'unavailable';
    base.flags.push('strict-rejected');
    base.messages.push(makeMessage(
      'strict-policy',
      '严格模式：关联网格缺陷的读数按不可用处理（数值仍保留在明细中供追溯）',
      'error',
    ));
  }

  base.trust = trust;
  base.reason = null;
  return base;
}

// 确定性伪随机（保证批量采样可复现，便于导出与回归对照）。
export function mulberry32(seed) {
  let a = seed >>> 0;
  return function rand() {
    a |= 0;
    a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// 在给定面组上生成采样点。
// group: 组名；'__all__' 表示全部面。
// strategy: 'area-random'（面积加权、固定种子）| 'face-center'（每个面重心）。
export function sampleGroup(mesh, {
  group = '__all__',
  count = 12,
  strategy = 'area-random',
  seed = 20261208,
  faceIds = null,
} = {}) {
  let faces;
  if (faceIds) {
    faces = faceIds.map((id) => mesh.faceById.get(id)).filter(Boolean);
  } else if (group === '__all__') {
    faces = mesh.faces;
  } else {
    faces = mesh.faces.filter((f) => f.group === group);
  }
  const usable = faces.filter((f) => f.area2 > 0);
  if (usable.length === 0) return [];

  const samples = [];
  const pushSample = (face, bary, kind) => {
    const [a, b, c] = face.v.map((vi) => mesh.vertices[vi]);
    const point = [
      bary[0] * a[0] + bary[1] * b[0] + bary[2] * c[0],
      bary[0] * a[1] + bary[1] * b[1] + bary[2] * c[1],
      bary[0] * a[2] + bary[1] * b[2] + bary[2] * c[2],
    ];
    samples.push({ faceId: face.id, group: face.group, point, bary, strategy: kind });
  };

  if (strategy === 'face-center') {
    for (const face of usable) pushSample(face, [1 / 3, 1 / 3, 1 / 3], 'face-center');
    return samples;
  }

  const totalArea2 = usable.reduce((s, f) => s + f.area2, 0);
  const rand = mulberry32(seed);
  const target = Math.max(1, Math.floor(count));
  for (let i = 0; i < target; i += 1) {
    let pick = rand() * totalArea2;
    let face = usable[usable.length - 1];
    for (const f of usable) {
      pick -= f.area2;
      if (pick <= 0) { face = f; break; }
    }
    const r1 = rand();
    const r2 = rand();
    const s = Math.sqrt(r1);
    const bary = [1 - s, s * (1 - r2), s * r2]; // 三角形均匀面积采样
    pushSample(face, bary, 'area-random');
  }
  return samples;
}

// 对一组采样点逐一测量，返回带序号的记录。
export function measureSamples(mesh, samples, options = {}) {
  const validation = options.validation ?? validateMesh(mesh);
  return samples.map((sample, i) => {
    const result = measureThickness(mesh, {
      faceId: sample.faceId,
      point: sample.point,
      source: options.source ?? 'group',
      label: sample.label ?? null,
      id: options.idPrefix ? `${options.idPrefix}${String(i + 1).padStart(3, '0')}` : null,
    }, { ...options, validation });
    return {
      seq: i + 1,
      sampleStrategy: sample.strategy ?? null,
      ...result,
    };
  });
}

// 汇总统计（供面板与 JSON 报告）。
export function summarizeRecords(records, thresholds = {}) {
  const numeric = records.filter((r) => r.status === 'measured' && Number.isFinite(r.distance));
  const distances = numeric.map((r) => r.distance).sort((a, b) => a - b);
  const byCategory = { thin: 0, medium: 0, thick: 0, unreliable: 0 };
  const byTrust = { high: 0, edge: 0, pending: 0, unavailable: 0 };
  for (const r of records) {
    const cat = r.trust === 'unavailable' ? 'unreliable' : classifyThickness(r.distance, thresholds);
    byCategory[cat] += 1;
    byTrust[r.trust] = (byTrust[r.trust] ?? 0) + 1;
  }
  return {
    total: records.length,
    measured: numeric.length,
    unavailable: records.length - numeric.length,
    byCategory,
    byTrust,
    min: distances[0] ?? null,
    max: distances[distances.length - 1] ?? null,
    mean: numeric.length ? numeric.reduce((s, r) => s + r.distance, 0) / numeric.length : null,
  };
}
