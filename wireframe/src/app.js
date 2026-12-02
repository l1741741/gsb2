// 线框矢量工具 · 浏览器应用层：状态、交互、Canvas 预览、文件加载、SVG 导出、自检面板。
import {
  createSteppedBlock,
  createHoledPlate,
  parseOBJ,
  parseSTL,
} from './mesh.js';
import {
  buildDrawing,
  renderSVG,
  DEFAULT_STYLE,
} from './drawing.js';
import { paintCanvas, eventToLogical, pickSegment } from './canvas.js';
import { runSelfChecks } from './selftest.js';

const $ = (id) => document.getElementById(id);
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const wrapYaw = (d) => ((((d + 180) % 360) + 360) % 360) - 180;

const builtinModels = {
  stair: createSteppedBlock(),
  plate: createHoledPlate(),
};

const PRESETS = {
  front: { yaw: 0, pitch: 0 },
  back: { yaw: 180, pitch: 0 },
  left: { yaw: -90, pitch: 0 },
  right: { yaw: 90, pitch: 0 },
  top: { yaw: 0, pitch: 89 },
  iso: { yaw: 35, pitch: 22 },
};

const state = {
  mesh: builtinModels.stair,
  modelKey: 'stair',
  view: { yaw: 35, pitch: 22, zoom: 1 },
  show: { outline: true, crease: true, mesh: false, hidden: true },
  creaseAngleDeg: 28,
  style: {
    outline: { ...DEFAULT_STYLE.outline },
    crease: { ...DEFAULT_STYLE.crease },
    mesh: { ...DEFAULT_STYLE.mesh },
    hidden: { ...DEFAULT_STYLE.hidden },
  },
  svgBg: false,
  disabledEdges: new Set(),
  selectedEdgeId: null,
  autoRotate: false,
  drawing: null,
};

const canvas = $('view');
const stage = $('stage');
const errorBanner = $('error-banner');
const exportStatus = $('export-status');

// ---------------------------------------------------------------------------
// 渲染调度
// ---------------------------------------------------------------------------
let renderQueued = false;
function scheduleRender() {
  if (renderQueued) return;
  renderQueued = true;
  requestAnimationFrame(() => {
    renderQueued = false;
    recomputeAndPaint();
  });
}

function currentOptions() {
  return {
    yaw: state.view.yaw,
    pitch: state.view.pitch,
    zoom: state.view.zoom,
    creaseAngleDeg: state.creaseAngleDeg,
    showOutline: state.show.outline,
    showCrease: state.show.crease,
    showMesh: state.show.mesh,
    showHidden: state.show.hidden,
    style: state.style,
    disabledEdges: state.disabledEdges,
  };
}

function recomputeAndPaint() {
  try {
    const drawing = buildDrawing(state.mesh, currentOptions());
    state.drawing = drawing;
    paintCanvas(canvas, drawing, state.selectedEdgeId);
    updateStats(drawing.stats);
    updateSelectionCard();
    errorBanner.hidden = true;
  } catch (err) {
    console.error(err);
    showError(`渲染失败：${err.message}`);
  }
}

function updateStats(s) {
  const chips = [
    `顶点 <strong>${s.vertices}</strong>`,
    `三角面 <strong>${s.triangles}</strong>`,
    `边 <strong>${s.edges}</strong>`,
    `矢量段 <strong>${s.outputSegments}</strong>`,
    `局部拆分边 <strong>${s.mixedEdges}</strong>`,
  ];
  if (s.degenerateEdges > 0) chips.push(`退化跳过 <strong>${s.degenerateEdges}</strong>`);
  if (state.disabledEdges.size > 0) chips.push(`手动隐藏边 <strong>${state.disabledEdges.size}</strong>`);
  $('stats-chips').innerHTML = chips.map((c) => `<span class="chip">${c}</span>`).join('');
  $('model-meta').textContent =
    `${s.modelName} · 焊接后 ${s.vertices} 顶点 / ${s.triangles} 三角面 / ${s.edges} 边 · ` +
    `分析分段 ${s.rawParts} 段，成图 ${s.outputSegments} 段（可见 ${s.visibleSegments} / 遮挡 ${s.hiddenSegments}）`;
}

function showError(msg) {
  errorBanner.textContent = msg;
  errorBanner.hidden = false;
}
function setExportStatus(msg) {
  exportStatus.textContent = msg;
}

// 画布尺寸变化（布局/窗口）时只需按新尺寸重绘，坐标空间不变。
new ResizeObserver(() => {
  if (state.drawing) paintCanvas(canvas, state.drawing, state.selectedEdgeId);
}).observe(stage);

// ---------------------------------------------------------------------------
// 视角控件
// ---------------------------------------------------------------------------
const yawInput = $('yaw');
const pitchInput = $('pitch');
const zoomInput = $('zoom');
const yawOut = $('yaw-out');
const pitchOut = $('pitch-out');
const zoomOut = $('zoom-out');
const angleOut = $('angle-out');
const angleInput = $('crease-angle');

function syncViewControls() {
  const zoom = Number.isFinite(state.view.zoom) ? state.view.zoom : 1;
  state.view.zoom = zoom;
  yawInput.value = String(Math.round(state.view.yaw));
  pitchInput.value = String(Math.round(state.view.pitch));
  zoomInput.value = String(zoom);
  yawOut.textContent = `${Math.round(state.view.yaw)}°`;
  pitchOut.textContent = `${Math.round(state.view.pitch)}°`;
  zoomOut.textContent = `${zoom.toFixed(2)}×`;
}

function markPreset(name) {
  document.querySelectorAll('.preset-btn').forEach((b) => {
    b.classList.toggle('active', b.dataset.view === name);
  });
}
function clearPresetActive() {
  document.querySelectorAll('.preset-btn').forEach((b) => b.classList.remove('active'));
}

yawInput.addEventListener('input', () => {
  state.view.yaw = Number(yawInput.value);
  yawOut.textContent = `${yawInput.value}°`;
  clearPresetActive();
  scheduleRender();
});
pitchInput.addEventListener('input', () => {
  state.view.pitch = Number(pitchInput.value);
  pitchOut.textContent = `${pitchInput.value}°`;
  clearPresetActive();
  scheduleRender();
});
zoomInput.addEventListener('input', () => {
  state.view.zoom = Number(zoomInput.value);
  zoomOut.textContent = `${state.view.zoom.toFixed(2)}×`;
  scheduleRender();
});
angleInput.addEventListener('input', () => {
  state.creaseAngleDeg = Number(angleInput.value);
  angleOut.textContent = `${angleInput.value}°`;
  scheduleRender();
});

document.querySelectorAll('.preset-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    const v = PRESETS[btn.dataset.view];
    if (!v) return;
    state.view.yaw = v.yaw;
    state.view.pitch = v.pitch;
    syncViewControls();
    markPreset(btn.dataset.view);
    scheduleRender();
  });
});

$('reset-view').addEventListener('click', () => {
  state.view = { ...PRESETS.iso };
  state.view.zoom = 1;
  syncViewControls();
  markPreset('iso');
  scheduleRender();
});

// 自动旋转
let rotateRaf = 0;
let lastFrame = 0;
$('auto-rotate').addEventListener('change', (e) => {
  state.autoRotate = e.target.checked;
  if (state.autoRotate) {
    lastFrame = 0;
    const tick = (t) => {
      if (!state.autoRotate) return;
      const dt = lastFrame ? Math.min(0.05, (t - lastFrame) / 1000) : 0;
      lastFrame = t;
      state.view.yaw = wrapYaw(state.view.yaw + dt * 24);
      syncViewControls();
      clearPresetActive();
      scheduleRender();
      rotateRaf = requestAnimationFrame(tick);
    };
    rotateRaf = requestAnimationFrame(tick);
  } else {
    cancelAnimationFrame(rotateRaf);
  }
});

// ---------------------------------------------------------------------------
// 图层 / 样式控件
// ---------------------------------------------------------------------------
const layerBindings = [
  ['outline', 'show-outline', 'color-outline', 'width-outline'],
  ['crease', 'show-crease', 'color-crease', 'width-crease'],
  ['mesh', 'show-mesh', 'color-mesh', 'width-mesh'],
  ['hidden', 'show-hidden', 'color-hidden', 'width-hidden'],
];
for (const [key, checkId, colorId, widthId] of layerBindings) {
  $(checkId).addEventListener('change', (e) => {
    state.show[key] = e.target.checked;
    scheduleRender();
  });
  $(colorId).addEventListener('input', (e) => {
    state.style[key].color = e.target.value;
    scheduleRender();
  });
  $(widthId).addEventListener('input', (e) => {
    state.style[key].width = Number(e.target.value);
    scheduleRender();
  });
}
$('svg-bg').addEventListener('change', (e) => {
  state.svgBg = e.target.checked;
});

// ---------------------------------------------------------------------------
// 画布指针交互：拖动旋转 / 点击选中边 / 滚轮缩放
// ---------------------------------------------------------------------------
let drag = null;

canvas.addEventListener('pointerdown', (e) => {
  canvas.setPointerCapture(e.pointerId);
  drag = { id: e.pointerId, x: e.clientX, y: e.clientY, yaw: state.view.yaw, pitch: state.view.pitch, moved: false };
  canvas.classList.add('dragging');
});

canvas.addEventListener('pointermove', (e) => {
  if (drag && drag.id === e.pointerId) {
    const dx = e.clientX - drag.x;
    const dy = e.clientY - drag.y;
    if (Math.hypot(dx, dy) > 4) drag.moved = true;
    if (drag.moved) {
      state.view.yaw = wrapYaw(drag.yaw + dx * 0.35);
      state.view.pitch = clamp(drag.pitch - dy * 0.35, -89, 89);
      syncViewControls();
      clearPresetActive();
      scheduleRender();
    }
  } else if (state.drawing) {
    const p = eventToLogical(canvas, e.clientX, e.clientY);
    const hit = pickSegment(state.drawing, p.x, p.y, 10);
    canvas.style.cursor = hit ? 'pointer' : 'grab';
  }
});

function endPointer(e) {
  if (!drag || drag.id !== e.pointerId) return;
  const wasClick = !drag.moved;
  drag = null;
  canvas.classList.remove('dragging');
  if (wasClick && state.drawing) {
    const p = eventToLogical(canvas, e.clientX, e.clientY);
    const hit = pickSegment(state.drawing, p.x, p.y, 10);
    state.selectedEdgeId = hit ? hit.edgeId : null;
    recomputeAndPaint();
  }
}
canvas.addEventListener('pointerup', endPointer);
canvas.addEventListener('pointercancel', endPointer);

canvas.addEventListener('wheel', (e) => {
  e.preventDefault();
  const factor = Math.exp(-e.deltaY * 0.0012);
  state.view.zoom = clamp(state.view.zoom * factor, 0.4, 4);
  zoomInput.value = String(state.view.zoom);
  zoomOut.textContent = `${state.view.zoom.toFixed(2)}×`;
  scheduleRender();
}, { passive: false });

// 选中边编辑
function updateSelectionCard() {
  const info = $('selection-info');
  const hideBtn = $('hide-selected');
  const restoreBtn = $('restore-edits');
  restoreBtn.disabled = state.disabledEdges.size === 0;
  if (state.selectedEdgeId === null || !state.mesh.edges[state.selectedEdgeId]) {
    info.textContent = state.disabledEdges.size
      ? `已手动隐藏 ${state.disabledEdges.size} 条边；点击画布中的线段可继续选择。`
      : '点击画布中的任意线段可选中整条边。';
    hideBtn.disabled = true;
    return;
  }
  const edge = state.mesh.edges[state.selectedEdgeId];
  const segs = state.drawing ? state.drawing.segments.filter((s) => s.edgeId === edge.id) : [];
  const kinds = [...new Set(segs.map((s) => s.kind))].join('/') || '—';
  const hasHidden = segs.some((s) => s.hidden);
  const hasVisible = segs.some((s) => !s.hidden);
  const visDesc = hasHidden && hasVisible ? '含可见段与遮挡段' : hasHidden ? '当前为遮挡虚线' : '当前可见';
  const geo = edge.faces.length < 2 ? '边界' : edge.nonManifold ? '非流形' : `${(edge.dihedral * 180 / Math.PI).toFixed(0)}° 二面角`;
  const manuallyHidden = state.disabledEdges.has(edge.id);
  info.textContent = `选中边 #${edge.id}（${geo}，类别 ${kinds}，${visDesc}）${manuallyHidden ? ' · 已手动隐藏' : ''}`;
  hideBtn.disabled = manuallyHidden;
}

$('hide-selected').addEventListener('click', () => {
  if (state.selectedEdgeId === null) return;
  state.disabledEdges.add(state.selectedEdgeId);
  scheduleRender();
});
$('restore-edits').addEventListener('click', () => {
  state.disabledEdges.clear();
  scheduleRender();
});
window.addEventListener('keydown', (e) => {
  if ((e.key === 'Delete' || e.key === 'Backspace') && state.selectedEdgeId !== null) {
    const tag = document.activeElement?.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
    state.disabledEdges.add(state.selectedEdgeId);
    scheduleRender();
  }
});

// ---------------------------------------------------------------------------
// 模型切换 / 文件加载 / 拖放
// ---------------------------------------------------------------------------
function activateModelButton(key) {
  document.querySelectorAll('.seg-btn').forEach((b) => {
    b.classList.toggle('active', b.dataset.model === key);
  });
}

document.querySelectorAll('.seg-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    const key = btn.dataset.model;
    if (!builtinModels[key]) return;
    state.mesh = builtinModels[key];
    state.modelKey = key;
    state.disabledEdges.clear();
    state.selectedEdgeId = null;
    activateModelButton(key);
    state.view = { yaw: PRESETS.iso.yaw, pitch: PRESETS.iso.pitch, zoom: 1 };
    syncViewControls();
    markPreset('iso');
    scheduleRender();
  });
});

$('file-input').addEventListener('change', (e) => {
  const file = e.target.files && e.target.files[0];
  if (file) loadFile(file);
  e.target.value = '';
});

async function loadFile(file) {
  try {
    setExportStatus(`正在读取 ${file.name} …`);
    let mesh;
    const name = file.name.replace(/\.[^.]+$/, '');
    if (/\.stl$/i.test(file.name)) {
      mesh = parseSTL(await file.arrayBuffer(), name);
    } else if (/\.obj$/i.test(file.name)) {
      mesh = parseOBJ(await file.text(), name);
    } else {
      const buf = await file.arrayBuffer();
      try {
        mesh = parseSTL(buf, name);
      } catch {
        mesh = parseOBJ(new TextDecoder().decode(buf), name);
      }
    }
    state.mesh = mesh;
    state.modelKey = 'file';
    state.disabledEdges.clear();
    state.selectedEdgeId = null;
    activateModelButton(null);
    state.view = { yaw: PRESETS.iso.yaw, pitch: PRESETS.iso.pitch, zoom: 1 };
    syncViewControls();
    markPreset('iso');
    recomputeAndPaint();
    setExportStatus(`已加载 ${file.name}：${mesh.vertexCount} 顶点 / ${mesh.triangles.length} 三角面 / ${mesh.edges.length} 边`);
  } catch (err) {
    console.error(err);
    showError(`网格加载失败：${err.message}`);
    setExportStatus('');
  }
}

const dropOverlay = $('drop-overlay');
let dragDepth = 0;
const hasFiles = (e) => e.dataTransfer && Array.from(e.dataTransfer.types || []).includes('Files');
window.addEventListener('dragenter', (e) => {
  if (!hasFiles(e)) return;
  e.preventDefault();
  dragDepth++;
  dropOverlay.hidden = false;
});
window.addEventListener('dragover', (e) => {
  if (hasFiles(e)) e.preventDefault();
});
window.addEventListener('dragleave', (e) => {
  if (!hasFiles(e)) return;
  dragDepth = Math.max(0, dragDepth - 1);
  if (dragDepth === 0) dropOverlay.hidden = true;
});
window.addEventListener('drop', (e) => {
  if (!hasFiles(e)) return;
  e.preventDefault();
  dragDepth = 0;
  dropOverlay.hidden = true;
  const file = e.dataTransfer.files && e.dataTransfer.files[0];
  if (file) loadFile(file);
});

// ---------------------------------------------------------------------------
// SVG 导出 / 复制
// ---------------------------------------------------------------------------
function currentSVG() {
  if (!state.drawing) recomputeAndPaint();
  return renderSVG(state.drawing, { background: state.svgBg ? '#ffffff' : null });
}

function exportFileName() {
  const y = Math.round(state.view.yaw);
  const p = Math.round(state.view.pitch);
  return `wireframe-${state.modelKey}-yaw${y}-pitch${p}.svg`;
}

$('export-svg').addEventListener('click', () => {
  try {
    const svg = currentSVG();
    const blob = new Blob([svg], { type: 'image/svg+xml;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = exportFileName();
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
    setExportStatus(`已导出 ${a.download}（与当前预览同源，${state.drawing.segments.length} 个线段）`);
  } catch (err) {
    showError(`导出失败：${err.message}`);
  }
});

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    let ok = false;
    try {
      ok = document.execCommand('copy');
    } catch {
      ok = false;
    }
    ta.remove();
    return ok;
  }
}

$('copy-svg').addEventListener('click', async () => {
  try {
    const ok = await copyText(currentSVG());
    setExportStatus(ok ? 'SVG 源码已复制到剪贴板，可直接粘贴到 Illustrator / Inkscape / Figma' : '复制失败，请使用“下载 SVG”');
  } catch (err) {
    showError(`复制失败：${err.message}`);
  }
});

// ---------------------------------------------------------------------------
// 自检面板
// ---------------------------------------------------------------------------
function renderSelfTestReport(report, extra = []) {
  const list = $('selftest-list');
  const summary = $('selftest-summary');
  list.innerHTML = '';
  const all = [...report.results, ...extra];
  for (const r of all) {
    const li = document.createElement('li');
    const name = document.createElement('span');
    name.className = 'st-name';
    const icon = document.createElement('span');
    icon.className = `st-icon ${r.ok ? 'ok' : 'bad'}`;
    icon.textContent = r.ok ? '✓' : '✕';
    const label = document.createElement('span');
    label.textContent = r.name;
    name.append(icon, label);
    const detail = document.createElement('span');
    detail.className = 'st-detail';
    detail.textContent = r.detail || '';
    li.append(name, detail);
    li.dataset.checkId = r.id || 'extra';
    li.dataset.ok = String(r.ok);
    list.appendChild(li);
  }
  const extraFail = extra.some((r) => !r.ok);
  const pass = report.ok && !extraFail;
  summary.textContent = `自检：${report.passed}/${report.total} 项通过${extra.length ? ` · 浏览器 XML 校验 ${extra.every((r) => r.ok) ? '通过' : '失败'}` : ''}`;
  summary.className = `selftest-summary ${pass ? 'pass' : 'fail'}`;
}

function runPanelSelfTest() {
  const report = runSelfChecks();
  const extra = [];
  try {
    const svg = currentSVG();
    const doc = new DOMParser().parseFromString(svg, 'image/svg+xml');
    const parserError = doc.querySelector('parsererror');
    const lineCount = doc.querySelectorAll('line').length;
    extra.push({
      id: 'browser-svg-xml',
      name: '浏览器 DOMParser 校验导出 SVG 为合法 XML',
      ok: !parserError && lineCount === state.drawing.segments.length,
      detail: parserError
        ? String(parserError.textContent || 'XML 解析错误').slice(0, 200)
        : `XML 合法；${lineCount} 个 <line> 与预览分段数 ${state.drawing.segments.length} 一致`,
    });
  } catch (err) {
    extra.push({ id: 'browser-svg-xml', name: '浏览器 DOMParser 校验', ok: false, detail: String(err) });
  }
  renderSelfTestReport(report, extra);
  return report.ok && extra.every((r) => r.ok);
}

$('run-selftest').addEventListener('click', runPanelSelfTest);

// ---------------------------------------------------------------------------
// 初始化
// ---------------------------------------------------------------------------
syncViewControls();
markPreset('iso');
recomputeAndPaint();
runPanelSelfTest();
