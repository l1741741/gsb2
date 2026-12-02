// 涂装面积估算器 · 浏览器应用控制器。
// 核心几何/拓扑/选区逻辑全部来自 ../core/*，本文件只负责 DOM、相机交互与文件 IO。

import { buildSampleDescriptors } from '../core/samples.js';
import { createModel } from '../core/model.js';
import {
  Selection, floodRegion, computeStats, faceKey,
  DEFAULT_EXPAND_OPTIONS,
} from '../core/selection.js';
import { createCamera, frameCamera, screenRay, panCamera } from '../core/camera.js';
import { pickFace } from '../core/picking.js';
import { parseMeshFile } from '../core/loaders.js';
import {
  buildSelectionDocument, parseSelectionDocument, applySelectionDocument,
  downloadTextFile,
} from '../core/serialize.js';
import { runSelfCheck, selfCheckSummary } from '../core/selfcheck.js';
import { convertArea, convertLength, formatNumber, UNITS } from '../core/units.js';
import { renderFrame } from './renderer2d.js';
import { clamp } from '../core/math.js';

const $ = (id) => document.getElementById(id);

const canvas = $('canvas-view');
const ctx2d = canvas.getContext('2d');

const samples = buildSampleDescriptors();

const state = {
  descriptor: null,
  model: null,
  camera: createCamera(),
  selection: Selection.empty(null),
  stats: null,
  tool: 'grow-replace',
  hover: null,
  picked: null,
  drag: null,
  pointers: new Map(),
  pinch: null,
  hoverPos: null,
  lastHoverText: '',
  renderQueued: false,
  activeSampleId: null,
};

// ---------------- 通用 UI ----------------

let toastTimer = null;
function toast(message, isError = false) {
  const el = $('toast');
  el.textContent = message;
  el.classList.toggle('error', isError);
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 3200);
}

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (ch) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[ch]));
}

function safeFileName(name) {
  return String(name || 'model').replace(/[^\w一-龥-]+/g, '_').slice(0, 60) || 'model';
}

function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

// ---------------- 渲染调度 ----------------

function syncCanvasSize() {
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const w = canvas.clientWidth || canvas.parentElement.clientWidth;
  const h = canvas.clientHeight || canvas.parentElement.clientHeight;
  const bw = Math.max(1, Math.round(w * dpr));
  const bh = Math.max(1, Math.round(h * dpr));
  if (canvas.width !== bw || canvas.height !== bh) {
    canvas.width = bw;
    canvas.height = bh;
  }
  return { w, h, dpr };
}

function displayUnit() {
  const v = $('display-unit').value;
  return v === 'auto' ? state.model?.units ?? 'mm' : v;
}

function collectOptions() {
  return {
    maxAngleDeg: Number($('angle-range').value),
    stopOnGroup: $('opt-group').checked,
    stopOnAnnotation: $('opt-anno').checked,
    stopAtNonManifold: $('opt-nm').checked,
  };
}

function displayOptions() {
  return {
    meshLines: $('disp-lines').checked,
    marks: $('disp-marks').checked,
    annotation: $('disp-anno').checked,
    boundary: $('disp-boundary').checked,
    gizmo: true,
  };
}

function render() {
  const { w, h, dpr } = syncCanvasSize();

  // 悬停拾取（rAF 合并）。
  if (state.hoverPos && !state.drag && state.model) {
    const { x, y } = state.hoverPos;
    state.hoverPos = null;
    const hit = pickFace(state.model, screenRay(state.camera, x, y, w, h));
    state.hover = hit ? { nodeId: hit.nodeId, face: hit.face } : null;
    const text = hit
      ? `悬停：${hit.nodeName} · 三角面 #${hit.face} · 原始面 #${state.model.nodeById.get(hit.nodeId).sourceFaces[hit.face]}`
      : '';
    if (text !== state.lastHoverText) {
      state.lastHoverText = text;
      $('hover-info').textContent = text;
    }
  }

  ctx2d.setTransform(dpr, 0, 0, dpr, 0, 0);
  renderFrame(ctx2d, w, h, {
    model: state.model,
    camera: state.camera,
    selected: state.selection.keys,
    hover: state.hover,
    picked: state.picked,
    boundaryEdges: state.stats?.boundaryEdges ?? [],
    opts: displayOptions(),
  });
}

function scheduleRender() {
  if (state.renderQueued) return;
  state.renderQueued = true;
  requestAnimationFrame(() => {
    state.renderQueued = false;
    render();
  });
}

// ---------------- 面板更新 ----------------

function formatAreaInUnit(areaUnit2, fromUnit, toUnit) {
  const value = convertArea(areaUnit2, fromUnit, toUnit);
  return `${formatNumber(value)} ${UNITS[toUnit]?.short ?? toUnit}²`;
}

function formatLengthInUnit(lenUnit, fromUnit, toUnit) {
  const value = convertLength(lenUnit, fromUnit, toUnit);
  return `${formatNumber(value)} ${UNITS[toUnit]?.short ?? toUnit}`;
}

function updateStats() {
  if (!state.model) return;
  state.stats = computeStats(state.model, state.selection);
  const s = state.stats;
  const du = displayUnit();
  $('stat-area').textContent = formatNumber(convertArea(s.areaUnit2, s.unit, du));
  $('stat-area-unit').textContent = `${UNITS[du]?.short ?? du}²`;
  $('stat-area-si').textContent = `= ${formatNumber(s.areaM2, { digits: 4 })} m²（${formatNumber(s.areaUnit2)} ${s.unit}²）`;
  $('stat-length').textContent = formatNumber(convertLength(s.boundaryLengthUnit, s.unit, du));
  $('stat-length-unit').textContent = UNITS[du]?.short ?? du;
  $('stat-faces').textContent = `${s.faceCount} / ${state.model.totalFaces}`;
  updateReverseLookup();
}

function updateModelInfo() {
  const m = state.model;
  if (!m) return;
  const vertices = m.nodes.reduce((sum, n) => sum + n.vertexCount, 0);
  const edges = m.nodes.reduce((sum, n) => sum + n.edges.length, 0);
  const groups = m.nodes.reduce((sum, n) => sum + n.groups.length, 0);
  $('model-info').innerHTML = `
    <dt>名称</dt><dd>${escapeHtml(m.name)}</dd>
    <dt>单位</dt><dd>${m.units}（1 ${m.units} = ${m.unitToMeter} m）</dd>
    <dt>节点 / 实例</dt><dd>${m.nodes.length}</dd>
    <dt>三角面</dt><dd>${m.totalFaces}</dd>
    <dt>焊接顶点</dt><dd>${vertices}</dd>
    <dt>边记录</dt><dd>${edges}</dd>
    <dt>分组</dt><dd>${groups}</dd>
    <dt>标注边界边</dt><dd>${m.annotationEdgeCount}</dd>
    <dt>指纹</dt><dd title="${m.fingerprint}">${m.fingerprint}</dd>`;

  const nm = m.nonManifoldEdges.length;
  const bc = m.boundaryEdgeCount;
  const vc = m.vertexContacts.length;
  $('topo-summary').innerHTML = `
    <div class="row" style="flex-wrap:wrap">
      <span class="chip ${nm ? 'bad' : 'ok'}">非流形边 ${nm}</span>
      <span class="chip ${bc ? 'warn' : 'ok'}">边界边 ${bc}</span>
      <span class="chip ${vc ? 'bad' : 'ok'}">顶点接触 ${vc}</span>
    </div>`;

  const items = [];
  for (const e of m.nonManifoldEdges.slice(0, 24)) {
    const mid = [(e.worldA[0] + e.worldB[0]) / 2, (e.worldA[1] + e.worldB[1]) / 2, (e.worldA[2] + e.worldB[2]) / 2];
    items.push(`<li data-focus="${mid.join(',')}"><span class="m">非流形边</span> ${escapeHtml(e.nodeId)}#${e.edgeId} 关联 ${e.count} 面 · 长 ${formatNumber(e.length)} ${m.units}</li>`);
  }
  for (const c of m.vertexContacts.slice(0, 12)) {
    items.push(`<li data-focus="${c.world.join(',')}"><span class="m">顶点接触</span> ${escapeHtml(c.nodeId)} @ (${c.world.map((v) => formatNumber(v, { digits: 2 })).join(', ')}) · ${c.components} 个部件分量</li>`);
  }
  for (const e of m.boundaryEdges.slice(0, 12)) {
    const mid = [(e.worldA[0] + e.worldB[0]) / 2, (e.worldA[1] + e.worldB[1]) / 2, (e.worldA[2] + e.worldB[2]) / 2];
    items.push(`<li data-focus="${mid.join(',')}"><span class="b">边界边</span> ${escapeHtml(e.nodeId)}#${e.edgeId} · 长 ${formatNumber(e.length)} ${m.units}</li>`);
  }
  $('topo-issue-list').innerHTML = items.join('') || '<li style="cursor:default;color:var(--muted)">未发现拓扑异常（所有边均为 1 或 2 个关联面）。</li>';
}

function updateReverseLookup() {
  const box = $('reverse-lookup');
  const m = state.model;
  if (!m) return;
  const parts = [];

  if (state.picked) {
    const node = m.nodeById.get(state.picked.nodeId);
    const f = state.picked.face;
    const src = node.sourceFaces[f];
    const group = node.faceGroup[f] >= 0 ? node.groups[node.faceGroup[f]] : null;
    const label = node.faceLabels?.[f];
    parts.push(`
      <div class="source-card">
        <div class="big">最近点选：${escapeHtml(node.name)} · 三角面 #${f}</div>
        <div>原始面编号：<b>#${src}</b>${label ? ` · 面标签 <code>${escapeHtml(label)}</code>` : ''}</div>
        <div>所属分组：${group ? escapeHtml(group.name) : '（无分组）'} · 本三角面面积 ${formatNumber(node.faceArea[f])} ${m.units}²</div>
      </div>`);
  }

  const map = state.stats?.sourceFacesByNode;
  if (map && map.size > 0) {
    for (const [nodeId, srcIds] of map) {
      const node = m.nodeById.get(nodeId);
      const faceCount = state.stats.selectedFacesByNode.get(nodeId);
      const chips = srcIds.slice(0, 80).map((id) => `<span class="id-chip">${id}</span>`).join('');
      const more = srcIds.length > 80 ? `<span class="hint">…另有 ${srcIds.length - 80} 个</span>` : '';
      parts.push(`
        <div class="source-card" style="margin-top:8px">
          <div class="big">选区反查 · ${escapeHtml(node?.name ?? nodeId)}</div>
          <div>${faceCount} 个三角面 ↔ <b>${srcIds.length}</b> 个原始面（编号即导入文件中的多边形/三角形序号）</div>
          <div class="id-chips">${chips}${more}</div>
        </div>`);
    }
  } else if (!state.picked) {
    parts.push(`<div class="source-card" style="color:var(--muted)">点击模型表面的任意三角面，这里显示它对应的原始网格面编号、分组与单位面积；选区的原始面清单在下方汇总。</div>`);
  }
  box.innerHTML = parts.join('');
}

// ---------------- 模型载入 ----------------

function setActiveSample(id) {
  state.activeSampleId = id;
  document.querySelectorAll('.sample-btn').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.sample === id);
  });
}

function autosaveKey() {
  return `coating-selection-v1:${state.model.fingerprint}`;
}

function saveAutosave() {
  try {
    const doc = { faces: state.selection.toFaceMap(), options: collectOptions() };
    localStorage.setItem(autosaveKey(), JSON.stringify(doc));
  } catch { /* 隐私模式/ file 协议限制时忽略 */ }
}

function restoreAutosave() {
  try {
    const raw = localStorage.getItem(autosaveKey());
    if (!raw) return false;
    const doc = JSON.parse(raw);
    const sel = Selection.empty(state.model);
    for (const [nodeId, arr] of Object.entries(doc.faces ?? {})) {
      const node = state.model.nodeById.get(nodeId);
      if (!node) continue;
      for (const f of arr) if (Number.isInteger(f) && f >= 0 && f < node.faceCount) sel.add(nodeId, f);
    }
    state.selection = sel;
    if (doc.options) {
      $('angle-range').value = String(doc.options.maxAngleDeg ?? 40);
      $('angle-value').textContent = `${$('angle-range').value}°`;
      $('opt-group').checked = doc.options.stopOnGroup ?? true;
      $('opt-anno').checked = doc.options.stopOnAnnotation ?? true;
      $('opt-nm').checked = doc.options.stopAtNonManifold ?? true;
    }
    return sel.size > 0;
  } catch {
    return false;
  }
}

async function loadDescriptor(descriptor, { sampleId = null, sourceLabel = '' } = {}) {
  const model = createModel(descriptor);
  state.descriptor = descriptor;
  state.model = model;
  state.selection = Selection.empty(model);
  state.stats = null;
  state.hover = null;
  state.picked = null;
  state.hoverPos = null;
  state.lastHoverText = '';
  $('hover-info').textContent = '';
  frameCamera(state.camera, model, canvas.clientWidth || 900, canvas.clientHeight || 600);
  setActiveSample(sampleId);
  updateModelInfo();
  const restored = restoreAutosave();
  updateStats();
  scheduleRender();
  $('status-text').textContent = `已载入 ${model.name}（单位 ${model.units} · ${model.totalFaces} 三角面）。左键旋转 / 滚轮缩放 / 点击表面选起始面。`;
  if (restored) toast('已恢复该模型上次在本机保存的选区');
  else if (sourceLabel) toast(`已载入 ${sourceLabel}`);
  return model;
}

async function loadMeshFile(file) {
  try {
    const buffer = await file.arrayBuffer();
    const isSelectionName = /\.sel\.json$/i.test(file.name) || /selection/i.test(file.name);
    if (isSelectionName || /\.json$/i.test(file.name)) {
      const text = new TextDecoder().decode(buffer);
      if (text.includes('cast-coating-selection/1')) {
        await importSelectionText(text);
        return;
      }
    }
    const data = /\.stl$/i.test(file.name) ? buffer : new TextDecoder().decode(buffer);
    const doc = parseMeshFile(file.name, data, { unit: $('stl-unit').value });
    await loadDescriptor(doc, { sourceLabel: file.name });
  } catch (err) {
    console.error(err);
    toast(`载入失败：${err.message}`, true);
  }
}

async function importSelectionText(text, { sourceName = '选区文件' } = {}) {
  const doc = parseSelectionDocument(text);
  try {
    if (doc.mesh?.descriptor && (!state.model || state.model.fingerprint !== doc.mesh.fingerprint)) {
      await loadDescriptor(doc.mesh.descriptor, { sourceLabel: '选区内嵌网格' });
    }
    if (!state.model) throw new Error('请先载入网格再导入选区');
    const sel = applySelectionDocument(state.model, doc, { strictFingerprint: false });
    state.selection = sel;
    if (doc.camera) {
      Object.assign(state.camera, {
        yaw: doc.camera.yaw ?? state.camera.yaw,
        pitch: doc.camera.pitch ?? state.camera.pitch,
        distance: doc.camera.distance ?? state.camera.distance,
        target: Array.isArray(doc.camera.target) ? [...doc.camera.target] : state.camera.target,
        fovDeg: doc.camera.fovDeg ?? state.camera.fovDeg,
      });
    }
    setActiveSample(null);
    updateStats();
    saveAutosave();
    scheduleRender();
    toast(`选区已重开：${sel.size} 个三角面（${sourceName}）`);
  } catch (err) {
    console.error(err);
    toast(`选区导入失败：${err.message}`, true);
  }
}

// ---------------- 画布交互 ----------------

function eventPoint(e) {
  const rect = canvas.getBoundingClientRect();
  return { x: e.clientX - rect.left, y: e.clientY - rect.top, w: rect.width, h: rect.height };
}

function handleCanvasClick(e) {
  if (!state.model) return;
  const { x, y, w, h } = eventPoint(e);
  const hit = pickFace(state.model, screenRay(state.camera, x, y, w, h));
  if (!hit) {
    state.picked = null;
    updateReverseLookup();
    scheduleRender();
    return;
  }
  state.picked = { nodeId: hit.nodeId, face: hit.face };

  let tool = state.tool;
  if (e.shiftKey) tool = 'grow-add';
  else if (e.altKey) tool = 'grow-sub';

  const opts = collectOptions();
  if (tool === 'face') {
    state.selection.toggle(hit.nodeId, hit.face);
  } else if (tool === 'grow-replace') {
    state.selection.replace(floodRegion(state.model, hit.nodeId, hit.face, opts));
  } else if (tool === 'grow-add') {
    state.selection.union(floodRegion(state.model, hit.nodeId, hit.face, opts));
  } else if (tool === 'grow-sub') {
    state.selection.subtract(floodRegion(state.model, hit.nodeId, hit.face, opts));
  }
  updateStats();
  saveAutosave();
  scheduleRender();
}

canvas.addEventListener('pointerdown', (e) => {
  if (!state.model) return;
  canvas.setPointerCapture?.(e.pointerId);
  state.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
  canvas.classList.add('dragging');

  if (state.pointers.size === 2) {
    const [p1, p2] = [...state.pointers.values()];
    state.pinch = {
      startDist: Math.hypot(p1.x - p2.x, p1.y - p2.y) || 1,
      startCamDist: state.camera.distance,
    };
    state.drag = null;
    return;
  }
  state.drag = {
    pointerId: e.pointerId,
    button: e.button,
    startX: e.clientX, startY: e.clientY,
    lastX: e.clientX, lastY: e.clientY,
    moved: false,
    mode: e.button === 2 || e.shiftKey ? 'pan' : 'rotate',
  };
});

canvas.addEventListener('pointermove', (e) => {
  if (state.pointers.has(e.pointerId)) {
    state.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
  }

  if (state.pointers.size >= 2 && state.pinch) {
    const [p1, p2] = [...state.pointers.values()];
    const dist = Math.hypot(p1.x - p2.x, p1.y - p2.y) || 1;
    state.camera.distance = clamp(state.pinch.startCamDist * (state.pinch.startDist / dist),
      state.model.bounds.diag * 0.05, state.model.bounds.diag * 40);
    scheduleRender();
    return;
  }

  const drag = state.drag;
  if (drag && drag.pointerId === e.pointerId) {
    const dx = e.clientX - drag.lastX;
    const dy = e.clientY - drag.lastY;
    if (Math.hypot(e.clientX - drag.startX, e.clientY - drag.startY) > 5) drag.moved = true;
    if (drag.mode === 'rotate') {
      state.camera.yaw -= dx * 0.006;
      state.camera.pitch = clamp(state.camera.pitch - dy * 0.006, -1.45, 1.45);
    } else {
      const { w, h } = syncCanvasSize();
      panCamera(state.camera, dx, dy, w, h);
    }
    drag.lastX = e.clientX;
    drag.lastY = e.clientY;
    scheduleRender();
    return;
  }

  const p = eventPoint(e);
  state.hoverPos = { x: p.x, y: p.y };
  scheduleRender();
});

function endPointer(e) {
  const wasDrag = state.drag;
  state.pointers.delete(e.pointerId);
  if (state.pointers.size < 2) state.pinch = null;
  canvas.classList.remove('dragging');
  if (wasDrag && wasDrag.pointerId === e.pointerId) {
    state.drag = null;
    if (!wasDrag.moved && wasDrag.button === 0) handleCanvasClick(e);
  }
}
canvas.addEventListener('pointerup', endPointer);
canvas.addEventListener('pointercancel', endPointer);
canvas.addEventListener('contextmenu', (e) => e.preventDefault());

canvas.addEventListener('wheel', (e) => {
  if (!state.model) return;
  e.preventDefault();
  const factor = Math.exp(e.deltaY * 0.0012);
  state.camera.distance = clamp(
    state.camera.distance * factor,
    state.model.bounds.diag * 0.05,
    state.model.bounds.diag * 40,
  );
  scheduleRender();
}, { passive: false });

// ---------------- 工具栏与面板事件 ----------------

document.querySelectorAll('.tool-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    state.tool = btn.dataset.tool;
    document.querySelectorAll('.tool-btn').forEach((b) => b.classList.toggle('active', b === btn));
  });
});

$('angle-range').addEventListener('input', (e) => {
  $('angle-value').textContent = `${e.target.value}°`;
  scheduleRender();
});
document.querySelectorAll('.presets button').forEach((btn) => {
  btn.addEventListener('click', () => {
    $('angle-range').value = btn.dataset.angle;
    $('angle-value').textContent = `${btn.dataset.angle}°`;
  });
});
for (const id of ['opt-group', 'opt-anno', 'opt-nm', 'disp-lines', 'disp-marks', 'disp-anno', 'disp-boundary', 'display-unit']) {
  $(id).addEventListener('change', () => { updateStats(); scheduleRender(); });
}

$('btn-open-mesh').addEventListener('click', () => $('file-mesh').click());
$('file-mesh').addEventListener('change', (e) => {
  const file = e.target.files?.[0];
  if (file) loadMeshFile(file);
  e.target.value = '';
});
$('btn-import-sel').addEventListener('click', () => $('file-selection').click());
$('file-selection').addEventListener('change', (e) => {
  const file = e.target.files?.[0];
  if (file) file.text().then((text) => importSelectionText(text, { sourceName: file.name }));
  e.target.value = '';
});

$('btn-clear').addEventListener('click', () => {
  state.selection.clear();
  updateStats();
  saveAutosave();
  scheduleRender();
});
$('btn-all').addEventListener('click', () => {
  state.selection.selectAll();
  updateStats();
  saveAutosave();
  scheduleRender();
  toast(`已全选 ${state.model.totalFaces} 个三角面`);
});
$('btn-invert').addEventListener('click', () => {
  state.selection.invert();
  updateStats();
  saveAutosave();
  scheduleRender();
});
$('btn-reset-view').addEventListener('click', resetView);

function resetView() {
  state.camera = createCamera();
  if (state.model) frameCamera(state.camera, state.model, canvas.clientWidth || 900, canvas.clientHeight || 600);
  scheduleRender();
}

$('btn-export-png').addEventListener('click', () => {
  if (!state.model) return toast('请先载入模型', true);
  render(); // 确保导出的是最新帧
  canvas.toBlob((blob) => {
    if (!blob) return toast('PNG 导出失败', true);
    downloadBlob(blob, `${safeFileName(state.model.name)}-标红选区预览.png`);
    toast('已导出标红预览 PNG（当前视角）');
  }, 'image/png');
});

$('btn-export-sel').addEventListener('click', () => {
  if (!state.model) return toast('请先载入模型', true);
  const doc = buildSelectionDocument(state.model, state.selection, collectOptions(), state.camera);
  downloadTextFile(`${safeFileName(state.model.name)}-选区.sel.json`, JSON.stringify(doc, null, 2));
  toast(`已导出选区文件（${state.selection.size} 面，内嵌网格可重开）`);
});

$('topo-issue-list').addEventListener('click', (e) => {
  const li = e.target.closest('li[data-focus]');
  if (!li || !state.model) return;
  const p = li.dataset.focus.split(',').map(Number);
  if (p.length === 3 && p.every(Number.isFinite)) {
    state.camera.target = p;
    state.camera.distance = Math.max(state.model.bounds.diag * 0.45, 1);
    scheduleRender();
  }
});

// 样例按钮
const sampleList = $('sample-list');
for (const sample of samples) {
  const btn = document.createElement('button');
  btn.className = 'sample-btn';
  btn.dataset.sample = sample.id;
  btn.innerHTML = `<div class="t">${escapeHtml(sample.title)}</div><div class="d">${escapeHtml(sample.descriptor.description ?? '')}</div>`;
  btn.addEventListener('click', () => loadDescriptor(sample.descriptor, { sampleId: sample.id, sourceLabel: sample.title }));
  sampleList.appendChild(btn);
}

// 拖放载入
let dragDepth = 0;
window.addEventListener('dragenter', (e) => { e.preventDefault(); dragDepth++; document.body.classList.add('dragging-file'); });
window.addEventListener('dragover', (e) => e.preventDefault());
window.addEventListener('dragleave', () => { dragDepth = Math.max(0, dragDepth - 1); if (dragDepth === 0) document.body.classList.remove('dragging-file'); });
window.addEventListener('drop', async (e) => {
  e.preventDefault();
  dragDepth = 0;
  document.body.classList.remove('dragging-file');
  const file = e.dataTransfer?.files?.[0];
  if (!file) return;
  if (/\.sel\.json$/i.test(file.name)) {
    importSelectionText(await file.text(), { sourceName: file.name });
  } else {
    loadMeshFile(file);
  }
});

// 键盘快捷键（表单控件聚焦时不拦截）
window.addEventListener('keydown', (e) => {
  const tag = document.activeElement?.tagName;
  if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') return;
  if (e.key === 'r' || e.key === 'R') resetView();
  if (e.key === 'c' || e.key === 'C') { state.selection.clear(); updateStats(); scheduleRender(); }
});

// 尺寸变化
new ResizeObserver(() => scheduleRender()).observe(canvas.parentElement);
window.addEventListener('resize', scheduleRender);

// ---------------- 自检 UI ----------------

function renderSelfCheckUI() {
  const results = runSelfCheck();
  const summary = selfCheckSummary(results);
  const sumEl = $('selfcheck-summary');
  sumEl.textContent = summary.allPassed
    ? `全部通过：${summary.passed}/${summary.total} 项（含已知面积比对与 20 场景 × 多视角不变性）`
    : `存在失败：${summary.failed}/${summary.total}`;
  sumEl.className = `sc-summary ${summary.allPassed ? 'pass' : 'fail'}`;
  $('selfcheck-list').innerHTML = results.map((r) => `
    <div class="sc-row ${r.ok ? 'ok' : 'fail'}">
      <span class="mark">${r.ok ? '✓' : '✗'}</span>
      <span class="txt">${escapeHtml(r.group)} · ${escapeHtml(r.name)}
        ${r.detail ? `<span class="detail">${escapeHtml(r.detail)}</span>` : ''}
      </span>
    </div>`).join('');
  return summary;
}

$('btn-selfcheck').addEventListener('click', () => {
  const s = renderSelfCheckUI();
  toast(s.allPassed ? '自检全部通过' : `自检有 ${s.failed} 项失败`, !s.allPassed);
});

// ---------------- 启动：默认载入第一个样例并跑自检 ----------------

async function init() {
  scheduleRender();
  await loadDescriptor(samples[0].descriptor, { sampleId: samples[0].id });
  setTimeout(() => {
    try { renderSelfCheckUI(); } catch (err) { console.error(err); }
  }, 80);
}

init().catch((err) => {
  console.error('初始化失败', err);
  try { toast(`初始化失败：${err.message}`, true); } catch { /* 无 DOM 环境 */ }
});

// 便于无头浏览器/自动化冒烟检查。
window.CoatingApp = {
  state,
  samples,
  renderSelfCheckUI,
  runSelfCheck: () => runSelfCheck(),
  loadSampleById: (id) => {
    const s = samples.find((x) => x.id === id);
    return s ? loadDescriptor(s.descriptor, { sampleId: s.id }) : Promise.reject(new Error('unknown sample'));
  },
  importSelectionText,
};
