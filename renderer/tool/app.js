// 壁厚测量台前端主控：无框架、无依赖，直接调用 src/ 下的纯模块。
import { buildFixture, FIXTURE_ORDER } from '../src/fixtures.js';
import { parseMeshBuffer, parseMeshText } from '../src/mesh.js';
import { validateMesh } from '../src/validate.js';
import {
  measureThickness, sampleGroup, measureSamples,
  classifyThickness, summarizeRecords,
  TRUST_LABELS, CATEGORY_LABELS,
} from '../src/thickness.js';
import { recordsToCsv, buildJsonReport, downloadText } from '../src/report.js';
import {
  createCameraForMesh, renderView, pickAtCanvas, cameraBasis,
} from '../src/view3d.js';
import { formatNumber } from '../src/math3d.js';

const $ = (sel) => document.querySelector(sel);
const canvas = $('#view');
const ctx = canvas.getContext('2d');

const FIXTURE_BUTTONS = [
  { key: 'equal-box', label: '等厚盒' },
  { key: 'eccentric-shell', label: '偏心壳体' },
  { key: 'pocket-block', label: '挖槽块' },
  { key: 'missing-box', label: '缺面盒' },
  { key: 'wedge-prism', label: '共边楔块' },
  { key: 'tetra-vertex', label: '顶点四面体' },
];

const CATEGORY_COLORS = {
  thin: '#ff6b6b',
  medium: '#f5b544',
  thick: '#4da3ff',
  unreliable: '#94a3b8',
};

const state = {
  mesh: null,
  validation: null,
  camera: null,
  records: [],
  selectedRowId: null,
  seq: 1,
  activeFixture: null,
  config: {
    group: '__all__',
    count: 16,
    strategy: 'area-random',
    seed: 20261208,
    thinMax: 2,
    thickMin: 4,
    strictDefects: false,
  },
  view: { mode: 'xray', edges: true, grid: true, autoRotate: false, labelsAll: false },
  hoverAt: 0,
};

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, (ch) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[ch]));
}

function fmtVec(p, digits = 3) {
  return Array.isArray(p) ? p.map((n) => formatNumber(n, digits + 1)).join(', ') : '—';
}

function newRowId() {
  return `R${String(state.seq++).padStart(3, '0')}`;
}

function thresholds() {
  return { thinMax: state.config.thinMax, thickMin: state.config.thickMin };
}

function recordCategory(r) {
  if (r.trust === 'unavailable' || r.status !== 'measured' || !Number.isFinite(r.distance)) {
    return 'unreliable';
  }
  return classifyThickness(r.distance, thresholds());
}

function recordColor(r) {
  if (r.trust === 'unavailable') return CATEGORY_COLORS.unreliable;
  return CATEGORY_COLORS[recordCategory(r)] ?? CATEGORY_COLORS.medium;
}

let toastTimer = null;
function toast(message, isError = false) {
  const el = $('#toast');
  el.textContent = message;
  el.classList.toggle('error', isError);
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, 3600);
}

function showPickHint(text) {
  const el = $('#pick-hint');
  el.textContent = text;
  el.classList.add('show');
}

// ---------------- 校验 / 模型信息 ----------------

function renderValidation() {
  const v = state.validation;
  const chip = $('#validation-chip');
  if (!v) { chip.textContent = '—'; chip.className = 'chip'; }
  else if (v.status === 'clean') {
    chip.textContent = '闭合 · 朝向一致';
    chip.className = 'chip clean';
  } else if (v.status === 'invalid') {
    chip.textContent = `${v.counts.errors} 项错误`;
    chip.className = 'chip invalid';
  } else {
    chip.textContent = `${v.counts.openEdges} 开放边`;
    chip.className = 'chip issues';
  }

  const c = v?.counts;
  const stats = [
    ['三角形', c?.faces ?? 0, ''],
    ['顶点', c?.vertices ?? 0, ''],
    ['边', c?.edges ?? 0, ''],
    ['连通分量', c?.components ?? 0, ''],
    ['开放边', c?.openEdges ?? 0, c?.openEdges ? 'warn' : ''],
    ['朝向冲突', c?.orientationConflicts ?? 0, c?.orientationConflicts ? 'err' : ''],
  ];
  $('#validation-stats').innerHTML = stats
    .map(([label, value, cls]) => `<div class="stat ${cls}"><b>${value}</b><span>${label}</span></div>`)
    .join('');

  $('#issue-list').innerHTML = (v?.issues ?? [])
    .map((issue) => `<li class="issue-item ${issue.severity === 'error' ? 'error' : ''}">${esc(issue.message)}</li>`)
    .join('');
}

function updateModelMeta() {
  const m = state.mesh;
  if (!m) { $('#model-meta').textContent = ''; return; }
  const b = m.bounds;
  $('#model-meta').innerHTML = [
    `单位：<b>${esc(m.unit)}</b> · 格式：${esc(m.sourceFormat)}`,
    `范围 X [${formatNumber(b.min[0])}, ${formatNumber(b.max[0])}]`,
    `Y [${formatNumber(b.min[1])}, ${formatNumber(b.max[1])}] · Z [${formatNumber(b.min[2])}, ${formatNumber(b.max[2])}] ${esc(m.unit)}`,
  ].join('<br>');
  const unitSelect = $('#unit-select');
  if (![...unitSelect.options].some((o) => o.value === m.unit)) {
    const opt = document.createElement('option');
    opt.value = m.unit; opt.textContent = `${m.unit}（文件声明）`;
    unitSelect.appendChild(opt);
  }
  unitSelect.value = m.unit;
}

function renderGroups() {
  const select = $('#group-select');
  const m = state.mesh;
  const current = state.config.group;
  const options = [`<option value="__all__">全部面（${m.faces.length} 个三角形）</option>`];
  for (const group of m.groups) {
    options.push(`<option value="${esc(group)}">${esc(group)}（${m.groupCounts.get(group)}）</option>`);
  }
  select.innerHTML = options.join('');
  select.value = [...select.options].some((o) => o.value === current) ? current : '__all__';
  state.config.group = select.value;
}

// ---------------- 汇总 / 表格 / 详情 ----------------

function renderSummary() {
  const s = summarizeRecords(state.records, thresholds());
  const chips = [
    ['总测点', s.total, ''],
    ['薄', s.byCategory.thin, 'thin'],
    ['中等', s.byCategory.medium, 'medium'],
    ['厚', s.byCategory.thick, 'thick'],
    ['共边/顶点', s.byTrust.edge, 'edge'],
    ['待确认', s.byTrust.pending, 'pending'],
    ['不可用', s.byTrust.unavailable, 'unavailable'],
  ];
  $('#summary-chips').innerHTML = chips
    .map(([label, value, cls]) => `<span class="s-chip ${cls}">${label} <b>${value}</b></span>`)
    .join('');
  const unit = state.mesh?.unit ?? '';
  $('#summary-range').innerHTML = s.measured
    ? `厚度范围 <b style="color:#e6f0f8">${formatNumber(s.min)}</b> ~ <b style="color:#e6f0f8">${formatNumber(s.max)}</b> ${esc(unit)}<br>均值 ${formatNumber(s.mean)} ${esc(unit)} · 有效读数 ${s.measured}/${s.total}`
    : '暂无有效厚度读数。';
}

function distanceText(r) {
  if (r.status === 'measured' && Number.isFinite(r.distance)) return formatNumber(r.distance, 4);
  return '—';
}

function renderTable() {
  const body = $('#results-body');
  if (state.records.length === 0) {
    body.innerHTML = '<tr><td colspan="6" style="text-align:center;color:var(--muted);padding:22px">暂无结果：选择面组后点击“在所选面组采样”，或在视图中点击表面。</td></tr>';
    return;
  }
  body.innerHTML = state.records.map((r) => {
    const cat = recordCategory(r);
    const selected = r.rowId === state.selectedRowId ? ' selected' : '';
    const color = recordColor(r);
    const exitIds = (r.exitFaceIds ?? []).map(esc).join(', ') || '—';
    return `<tr data-id="${esc(r.rowId)}" class="${selected.trim()}">
      <td class="row-id">${esc(r.rowId)}${r.kind === 'probe' ? ' <span title="夹具已知答案点">★</span>' : ''}</td>
      <td><div class="face-pair">${esc(r.startFaceId ?? '—')}<br>→ ${exitIds}</div></td>
      <td class="num"><span class="thick-val" style="color:${color}">${distanceText(r)}</span></td>
      <td><span class="badge ${cat}">${CATEGORY_LABELS[cat]}</span></td>
      <td><span class="trust-badge trust-${r.trust}">${TRUST_LABELS[r.trust]}</span></td>
      <td><button class="locate-btn" data-locate="${esc(r.rowId)}" title="在 3D 视图中定位该点">◎</button></td>
    </tr>`;
  }).join('');
}

function detailRow(label, value) {
  return `<dt>${label}</dt><dd>${value}</dd>`;
}

function renderDetail() {
  const r = state.records.find((item) => item.rowId === state.selectedRowId);
  const empty = $('#detail-empty');
  const list = $('#detail-list');
  const messages = $('#message-list');
  if (!r) {
    empty.hidden = false;
    list.hidden = true;
    list.innerHTML = '';
    messages.innerHTML = '';
    return;
  }
  empty.hidden = true;
  list.hidden = false;
  const cat = recordCategory(r);
  const sourceLabel = { manual: '手动点选', group: '面组批量', probe: '夹具已知点', test: '测试' }[r.source] ?? r.source;
  list.innerHTML = [
    detailRow('编号 / 来源', `${esc(r.rowId)} · ${esc(sourceLabel)}${r.label ? ` · ${esc(r.label)}` : ''}`),
    detailRow('模型 / 单位', `${esc(r.modelName ?? state.mesh?.name ?? '')} · ${esc(r.unit ?? state.mesh?.unit ?? '')}`),
    detailRow('起始面', `${esc(r.startFaceId ?? '—')}（${esc(r.startGroup ?? '—')}）`),
    detailRow('起点坐标', `[${fmtVec(r.point, 4)}]`),
    detailRow('向内方向', r.direction ? `[${fmtVec(r.direction, 4)}]（${esc(r.orientationMode ?? '')}）` : '—'),
    detailRow('厚度值', r.status === 'measured'
      ? `<span style="color:${recordColor(r)}">${formatNumber(r.distance, 6)} ${esc(r.unit ?? '')}</span>`
      : '不可用'),
    detailRow('分类 / 可信', `${CATEGORY_LABELS[cat]} · ${TRUST_LABELS[r.trust]}`),
    detailRow('结束面编号', (r.exitFaceIds ?? []).map(esc).join('、') || '—'),
    detailRow('结束面组', (r.exitGroups ?? []).map(esc).join('、') || '—'),
    detailRow('退出点坐标', r.exitPoint ? `[${fmtVec(r.exitPoint, 4)}]` : '—'),
    detailRow('命中类型', { face: '面内', edge: '交边（多面共点）', vertex: '顶点（多面共用）' }[r.hitKind] ?? '—'),
    detailRow('共点面数 / 后续交点', `${r.tieCount ?? 0} / ${r.laterHitCount ?? 0}`),
  ].join('');
  messages.innerHTML = (r.messages ?? [])
    .map((m) => `<li class="${esc(m.level ?? 'warn')}">${esc(m.message ?? m)}</li>`)
    .join('');
}

function renderAll() {
  renderSummary();
  renderTable();
  renderDetail();
}

function selectRow(rowId, { frame = false } = {}) {
  state.selectedRowId = rowId;
  renderTable();
  renderDetail();
  if (frame) {
    const r = state.records.find((item) => item.rowId === rowId);
    if (r) frameRecord(r);
  }
}

function frameRecord(r) {
  if (!state.camera || !state.mesh) return;
  const target = r.exitPoint && r.status === 'measured'
    ? [
      (r.point[0] + r.exitPoint[0]) / 2,
      (r.point[1] + r.exitPoint[1]) / 2,
      (r.point[2] + r.exitPoint[2]) / 2,
    ]
    : r.point;
  if (target) state.camera.target = [...target];
  state.camera.distance = clamp(state.mesh.bounds.diag * 0.95, state.mesh.bounds.diag * 0.3, state.mesh.bounds.diag * 10);
}

// ---------------- 测量流程 ----------------

function readConfig() {
  state.config.group = $('#group-select').value;
  state.config.count = clamp(Number.parseInt($('#count-input').value, 10) || 16, 1, 500);
  state.config.strategy = $('#strategy-select').value;
  state.config.thinMax = Number.isFinite(Number($('#thin-input').value)) ? Number($('#thin-input').value) : 2;
  state.config.thickMin = Number.isFinite(Number($('#thick-input').value)) ? Number($('#thick-input').value) : 4;
  state.config.strictDefects = $('#strict-input').checked;
  return state.config;
}

function syncControls() {
  $('#group-select').value = state.config.group;
  $('#count-input').value = state.config.count;
  $('#strategy-select').value = state.config.strategy;
  $('#thin-input').value = state.config.thinMax;
  $('#thick-input').value = state.config.thickMin;
  $('#strict-input').checked = state.config.strictDefects;
  $('#edges-input').checked = state.view.edges;
  $('#grid-input').checked = state.view.grid;
  $('#labels-input').checked = state.view.labelsAll;
  $('#rotate-input').checked = state.view.autoRotate;
  document.querySelectorAll('#mode-seg .seg-btn').forEach((b) => {
    b.classList.toggle('active', b.dataset.mode === state.view.mode);
  });
}

function runBatch() {
  if (!state.mesh) return;
  readConfig();
  const samples = sampleGroup(state.mesh, {
    group: state.config.group,
    count: state.config.count,
    strategy: state.config.strategy,
    seed: state.config.seed,
  });
  const batch = measureSamples(state.mesh, samples, {
    validation: state.validation,
    source: 'group',
    strictDefects: state.config.strictDefects,
  }).map((r) => ({ ...r, rowId: newRowId(), kind: 'batch' }));
  const kept = state.records.filter((r) => r.kind !== 'batch');
  state.records = [...batch, ...kept];
  if (state.selectedRowId && !state.records.some((r) => r.rowId === state.selectedRowId)) {
    state.selectedRowId = null;
  }
  renderAll();
  return batch.length;
}

function remeasureAll() {
  if (!state.mesh) return;
  readConfig();
  for (const r of state.records) {
    const fresh = measureThickness(state.mesh, {
      faceId: r.startFaceId,
      point: r.point,
      source: r.source,
      label: r.label,
    }, { validation: state.validation, strictDefects: state.config.strictDefects });
    Object.assign(r, fresh);
  }
  renderAll();
}

function loadMesh(mesh, { fixtureKey = null, description = '' } = {}) {
  state.mesh = mesh;
  state.validation = validateMesh(mesh);
  state.camera = createCameraForMesh(mesh);
  state.records = [];
  state.selectedRowId = null;
  state.activeFixture = fixtureKey;
  $('#model-name').textContent = mesh.name;
  $('#model-desc').textContent = description || `来源：${mesh.sourceFormat}；${mesh.groups.length} 个面组、${mesh.faces.length} 个三角形。`;
  updateModelMeta();
  renderValidation();
  renderGroups();
  document.querySelectorAll('#fixture-buttons .btn-fixture').forEach((b) => {
    b.classList.toggle('active', b.dataset.key === fixtureKey);
  });
}

function loadFixture(key) {
  const meta = buildFixture(key);
  loadMesh(meta.mesh, { fixtureKey: key, description: meta.description });
  state.config.group = meta.defaultGroup;
  state.config.count = meta.defaultCount;
  syncControls();
  runBatch();
  const probeRowIds = [];
  for (const probe of meta.probes) {
    const r = measureThickness(meta.mesh, {
      faceId: probe.faceId,
      point: probe.point,
      source: 'probe',
      label: probe.label,
    }, { validation: state.validation, strictDefects: state.config.strictDefects });
    const row = { ...r, rowId: newRowId(), kind: 'probe' };
    state.records.push(row);
    probeRowIds.push(row.rowId);
  }
  // 默认聚焦最有说明力的探针：开放边待确认 > 共边/顶点 > 第一个已知点。
  const focusProbe = meta.probes.findIndex((p) => p.expect?.trust === 'pending' || p.expect?.flag);
  const edgeProbe = meta.probes.findIndex((p) => p.expect?.hitKind === 'edge' || p.expect?.hitKind === 'vertex');
  const focusIndex = focusProbe >= 0 ? focusProbe : edgeProbe >= 0 ? edgeProbe : 0;
  state.selectedRowId = probeRowIds[focusIndex] ?? null;
  renderAll();
  toast(`已载入夹具「${meta.label}」：${meta.mesh.faces.length} 面，${meta.probes.length} 个已知答案探针`);
}

async function handleFile(file) {
  try {
    const isStl = /\.stl$/i.test(file.name);
    const unit = isStl ? $('#unit-select').value : undefined;
    const buffer = await file.arrayBuffer();
    const mesh = parseMeshBuffer(buffer, { filename: file.name, unit });
    loadMesh(mesh, { description: `本地文件 ${file.name}（${(file.size / 1024).toFixed(1)} KB）。面编号由解析器按文件/记录顺序赋予，单位：${mesh.unit}。` });
    state.config.group = '__all__';
    syncControls();
    const n = runBatch();
    state.selectedRowId = state.records[0]?.rowId ?? null;
    renderAll();
    toast(`已读取 ${file.name}：${mesh.faces.length} 面，自动采样 ${n} 点；校验状态：${state.validation.status}`);
  } catch (err) {
    console.error(err);
    toast(`网格读取失败：${err.message}`, true);
  }
}

// ---------------- 3D 交互 ----------------

function orbitCamera(dx, dy) {
  const cam = state.camera;
  cam.yaw -= dx * 0.008;
  cam.pitch = clamp(cam.pitch + dy * 0.008, -1.45, 1.45);
}

function panCamera(dx, dy) {
  const cam = state.camera;
  const basis = cameraBasis(cam);
  const s = (2 * cam.distance * Math.tan(cam.fov / 2)) / canvas.clientHeight;
  cam.target = [
    cam.target[0] + (-basis.right[0] * dx + basis.up[0] * dy) * s,
    cam.target[1] + (-basis.right[1] * dx + basis.up[1] * dy) * s,
    cam.target[2] + (-basis.right[2] * dx + basis.up[2] * dy) * s,
  ];
}

function zoomCamera(deltaY) {
  const cam = state.camera;
  cam.distance = clamp(cam.distance * Math.exp(deltaY * 0.0012), state.mesh.bounds.diag * 0.3, state.mesh.bounds.diag * 10);
}

let drag = null;
canvas.addEventListener('pointerdown', (e) => {
  canvas.setPointerCapture?.(e.pointerId);
  drag = { x: e.clientX, y: e.clientY, lastX: e.clientX, lastY: e.clientY, moved: false, button: e.button };
});
canvas.addEventListener('pointermove', (e) => {
  if (drag) {
    const dx = e.clientX - drag.lastX;
    const dy = e.clientY - drag.lastY;
    drag.lastX = e.clientX;
    drag.lastY = e.clientY;
    if (Math.hypot(e.clientX - drag.x, e.clientY - drag.y) > 5) drag.moved = true;
    if (drag.moved) {
      canvas.classList.add('dragging');
      if (drag.button === 2 || e.shiftKey) panCamera(dx, dy);
      else orbitCamera(dx, dy);
    }
    return;
  }
  // 悬停面提示（节流）。
  const now = performance.now();
  if (now - state.hoverAt < 60 || !state.mesh || !state.camera) return;
  state.hoverAt = now;
  const hit = pickAtCanvas(canvas, state.camera, e.clientX, e.clientY, state.mesh);
  if (hit) {
    showPickHint(`悬停面 ${hit.faceId}（${hit.group}）· 点击沿该面内法向测厚`);
  }
});
canvas.addEventListener('pointerup', (e) => {
  const wasClick = drag && !drag.moved && drag.button === 0;
  drag = null;
  canvas.classList.remove('dragging');
  if (wasClick) handleCanvasClick(e);
});
canvas.addEventListener('pointercancel', () => { drag = null; canvas.classList.remove('dragging'); });
canvas.addEventListener('pointerleave', () => { /* 保留最后提示 */ });
canvas.addEventListener('contextmenu', (e) => e.preventDefault());
canvas.addEventListener('wheel', (e) => { e.preventDefault(); zoomCamera(e.deltaY); }, { passive: false });

function handleCanvasClick(e) {
  if (!state.mesh || !state.camera) return;
  const hit = pickAtCanvas(canvas, state.camera, e.clientX, e.clientY, state.mesh);
  if (!hit) {
    showPickHint('未击中网格表面：请点击模型三角形（可先旋转/缩放）。');
    return;
  }
  const result = measureThickness(state.mesh, {
    faceId: hit.faceId,
    point: hit.point,
    source: 'manual',
  }, { validation: state.validation, strictDefects: state.config.strictDefects });
  const row = { ...result, rowId: newRowId(), kind: 'manual' };
  state.records.push(row);
  state.selectedRowId = row.rowId;
  renderAll();
  const value = result.status === 'measured'
    ? `厚度 ${formatNumber(result.distance, 4)} ${state.mesh.unit}（结束面 ${result.exitFaceIds.join('、') || '—'}）`
    : '无可靠结果（射线未找到第一退出面）';
  showPickHint(`已取点：起始面 ${hit.faceId}（${hit.group}）→ ${value} · ${TRUST_LABELS[result.trust]}`);
}

// ---------------- 事件绑定 ----------------

$('#file-input').addEventListener('change', (e) => {
  const file = e.target.files?.[0];
  if (file) handleFile(file);
  e.target.value = '';
});

$('#unit-select').addEventListener('change', (e) => {
  if (!state.mesh) return;
  state.mesh.unit = e.target.value;
  for (const r of state.records) r.unit = e.target.value;
  updateModelMeta();
  renderAll();
});

$('#group-select').addEventListener('change', () => { state.config.group = $('#group-select').value; });
$('#count-input').addEventListener('change', () => readConfig());
$('#strategy-select').addEventListener('change', () => readConfig());
for (const id of ['thin-input', 'thick-input']) {
  $('#' + id).addEventListener('input', () => { readConfig(); renderSummary(); renderTable(); renderDetail(); });
}
$('#strict-input').addEventListener('change', remeasureAll);
$('#btn-batch').addEventListener('click', () => {
  const n = runBatch();
  toast(`已按「${$('#group-select').selectedOptions[0]?.textContent}」采样 ${n} 点`);
});
$('#btn-clear').addEventListener('click', () => {
  state.records = [];
  state.selectedRowId = null;
  renderAll();
  toast('结果已清空');
});
$('#btn-reset-view').addEventListener('click', () => {
  if (state.mesh) state.camera = createCameraForMesh(state.mesh);
});
$('#btn-frame-all').addEventListener('click', () => {
  if (!state.mesh) return;
  state.camera = createCameraForMesh(state.mesh);
});

document.querySelectorAll('#mode-seg .seg-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    state.view.mode = btn.dataset.mode;
    document.querySelectorAll('#mode-seg .seg-btn').forEach((b) => b.classList.toggle('active', b === btn));
  });
});
$('#edges-input').addEventListener('change', (e) => { state.view.edges = e.target.checked; });
$('#grid-input').addEventListener('change', (e) => { state.view.grid = e.target.checked; });
$('#labels-input').addEventListener('change', (e) => { state.view.labelsAll = e.target.checked; });
$('#rotate-input').addEventListener('change', (e) => { state.view.autoRotate = e.target.checked; });

$('#results-body').addEventListener('click', (e) => {
  const locateBtn = e.target.closest('[data-locate]');
  if (locateBtn) {
    e.stopPropagation();
    selectRow(locateBtn.dataset.locate, { frame: true });
    return;
  }
  const row = e.target.closest('tr[data-id]');
  if (row) selectRow(row.dataset.id);
});

function fileStamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

$('#btn-export-csv').addEventListener('click', () => {
  if (state.records.length === 0) { toast('暂无明细可导出', true); return; }
  const csvWithBom = `﻿${recordsToCsv(state.records, { thresholds: thresholds() })}`;
  const name = (state.mesh?.name ?? 'mesh').replace(/[^\w一-龥-]+/g, '_').slice(0, 40);
  downloadText(`壁厚明细_${name}_${fileStamp()}.csv`, csvWithBom, 'text/csv;charset=utf-8');
  toast(`已导出 ${state.records.length} 条逐点明细（CSV）`);
});

$('#btn-export-json').addEventListener('click', () => {
  if (state.records.length === 0) { toast('暂无报告可导出', true); return; }
  const report = buildJsonReport({
    mesh: state.mesh,
    validation: state.validation,
    records: state.records,
    config: { ...state.config },
    exportedAt: new Date().toISOString(),
  });
  const name = (state.mesh?.name ?? 'mesh').replace(/[^\w一-龥-]+/g, '_').slice(0, 40);
  downloadText(`壁厚报告_${name}_${fileStamp()}.json`, JSON.stringify(report, null, 2), 'application/json;charset=utf-8');
  toast('已导出 JSON 完整报告');
});

// 夹具按钮与 fixtures/ 文件链接。
const fixtureBar = $('#fixture-buttons');
for (const f of FIXTURE_BUTTONS) {
  const btn = document.createElement('button');
  btn.className = 'btn btn-fixture';
  btn.textContent = f.label;
  btn.dataset.key = f.key;
  btn.title = `载入内置夹具 ${f.key}（含已知答案探针）`;
  btn.addEventListener('click', () => loadFixture(f.key));
  fixtureBar.appendChild(btn);
}
const sampleLinks = $('#sample-file-links');
for (const key of FIXTURE_ORDER) {
  const btn = document.createElement('button');
  btn.className = 'btn';
  btn.textContent = `${key}.json`;
  btn.title = `通过 HTTP 读取 fixtures/${key}.json`;
  btn.addEventListener('click', async () => {
    try {
      const res = await fetch(`../fixtures/${key}.json`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const text = await res.text();
      const mesh = parseMeshText(text, { filename: `${key}.json` });
      loadMesh(mesh, { description: `通过 fetch 读取 fixtures/${key}.json（带面编号与单位的主格式样例）。` });
      state.config.group = '__all__';
      syncControls();
      runBatch();
      state.selectedRowId = state.records[0]?.rowId ?? null;
      renderAll();
      toast(`已从 fixtures/${key}.json 载入（${mesh.faces.length} 面）`);
    } catch (err) {
      console.error(err);
      toast(`读取 fixtures/${key}.json 失败：${err.message}。请用 npm run demo 经本地服务打开，或用“读取本地网格”选择该文件。`, true);
    }
  });
  sampleLinks.appendChild(btn);
}

// 拖放载入。
const overlay = $('#drop-overlay');
let dragDepth = 0;
window.addEventListener('dragenter', (e) => {
  if (!e.dataTransfer?.types?.includes('Files')) return;
  e.preventDefault();
  dragDepth += 1;
  overlay.hidden = false;
});
window.addEventListener('dragover', (e) => { e.preventDefault(); });
window.addEventListener('dragleave', (e) => {
  e.preventDefault();
  dragDepth = Math.max(0, dragDepth - 1);
  if (dragDepth === 0) overlay.hidden = true;
});
window.addEventListener('drop', (e) => {
  e.preventDefault();
  dragDepth = 0;
  overlay.hidden = true;
  const file = e.dataTransfer?.files?.[0];
  if (file) handleFile(file);
});

// ---------------- 渲染循环与启动 ----------------

function loop(now) {
  if (state.mesh && state.camera) {
    if (state.view.autoRotate) state.camera.yaw += 0.0022;
    const viewRecords = state.records.map((r) => ({
      ...r,
      color: recordColor(r),
      showLabel: state.view.labelsAll || r.rowId === state.selectedRowId,
    }));
    renderView(ctx, {
      canvas,
      mesh: state.mesh,
      records: viewRecords,
      selectedRowId: state.selectedRowId,
      camera: state.camera,
      options: state.view,
      now,
    });
  }
  requestAnimationFrame(loop);
}

// 调试/自动化钩子（不影响界面）。
window.__wallTool = {
  state,
  loadFixture,
  loadMesh,
  runBatch,
  selectRow,
  pickAtCanvas: (x, y) => pickAtCanvas(canvas, state.camera, x, y, state.mesh),
};

loadFixture('equal-box');
requestAnimationFrame(loop);
