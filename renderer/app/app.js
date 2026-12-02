// 馆藏页深色预览工具 —— 浏览器交互层。
// 核心算法全部来自 ../src（与 Node 测试/CLI 共用），本文件只负责 DOM、
// 指针坐标换算、画布绘制、文件读写与状态管理。
import { convertImage, probePixel } from '../src/darkify.js';
import {
  normalizeRegions,
  parseRegionsJSON,
  serializeRegions,
  REGION_TYPES,
} from '../src/regions.js';
import { drawRegionMap } from '../src/region-map.js';
import { paintLibraryPage, buildSampleRegions } from '../src/sample-layout.js';
import { clamp, rectFromPoints, clampRectToImage } from '../src/geometry.js';

const $ = (id) => document.getElementById(id);

/** 把 CanvasRenderingContext2D 适配成 region-map/sample-layout 使用的 Painter 接口。 */
class CanvasPainter {
  constructor(ctx) { this.ctx = ctx; }
  fillRect(x, y, w, h, color) { const c = this.ctx; c.fillStyle = color; c.fillRect(x, y, w, h); }
  strokeRect(x, y, w, h, color, lw = 1) {
    const c = this.ctx; c.strokeStyle = color; c.lineWidth = lw; c.strokeRect(x, y, w, h);
  }
  line(x1, y1, x2, y2, color, lw = 1) {
    const c = this.ctx; c.strokeStyle = color; c.lineWidth = lw;
    c.beginPath(); c.moveTo(x1, y1); c.lineTo(x2, y2); c.stroke();
  }
  _font(size, weight) {
    return `${weight === 'bold' ? '700' : '400'} ${size}px "PingFang SC","Hiragino Sans GB","Microsoft YaHei",ui-sans-serif,system-ui,sans-serif`;
  }
  text(str, x, y, { size = 14, color = '#000', align = 'left', weight = 'normal' } = {}) {
    const c = this.ctx;
    c.font = this._font(size, weight);
    c.fillStyle = color; c.textAlign = align; c.textBaseline = 'top';
    c.fillText(str, x, y);
  }
  measureText(str, { size = 14, weight = 'normal' } = {}) {
    const c = this.ctx; c.font = this._font(size, weight);
    return c.measureText(str).width;
  }
}

const state = {
  image: null,
  imageName: '',
  regions: [],
  selectedId: null,
  tool: 'select',
  settings: { featherDefault: 8, boost: 0.55 },
  result: null,
  report: null,
  elapsed: 0,
  zoom: 'fit',
  hover: null,
  draft: null,
  drag: null,
  focusHintId: null,
  toggles: { regions: true, hints: true, crosshair: true },
  convertTimer: null,
  rafQueued: false,
  uid: 0,
};

const PANE_KEYS = ['source', 'output'];
const panes = {};
for (const key of PANE_KEYS) {
  panes[key] = {
    key,
    stage: $(`stage-${key}`),
    wrap: $(`wrap-${key}`),
    base: $(`canvas-${key}`),
    overlay: $(`overlay-${key}`),
    bctx: $(`canvas-${key}`).getContext('2d'),
    octx: $(`overlay-${key}`).getContext('2d'),
    zoomLabel: $(`zoom-label-${key}`),
    z: 1,
  };
}
const mapCanvas = $('canvas-map');
const mapCtx = mapCanvas.getContext('2d');
const mapStage = $('map-stage');

/* ---------------- 通用 UI ---------------- */

let toastTimer = null;
function toast(message, kind = '') {
  const el = $('toast');
  el.textContent = message;
  el.className = `toast${kind ? ' ' + kind : ''}`;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, 3200);
}

function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

function baseName() {
  return (state.imageName || 'library-page').replace(/\.[^.]+$/, '') || 'library-page';
}

/* ---------------- 缩放与滚动同步 ---------------- */

function fitZoomFor(pane) {
  if (!state.image) return 1;
  return clamp((pane.stage.clientWidth - 6) / state.image.width, 0.05, 6);
}

function applyZoom() {
  if (!state.image) return;
  for (const key of PANE_KEYS) {
    const p = panes[key];
    const z = state.zoom === 'fit' ? fitZoomFor(p) : state.zoom;
    p.z = z;
    p.wrap.style.width = `${Math.round(state.image.width * z)}px`;
    p.wrap.style.height = `${Math.round(state.image.height * z)}px`;
    p.zoomLabel.textContent = state.zoom === 'fit' ? `适应 ${Math.round(z * 100)}%` : `${Math.round(z * 100)}%`;
  }
}

let syncingScroll = false;
for (const key of PANE_KEYS) {
  const p = panes[key];
  const other = panes[key === 'source' ? 'output' : 'source'];
  p.stage.addEventListener('scroll', () => {
    if (syncingScroll) return;
    syncingScroll = true;
    other.stage.scrollLeft = p.stage.scrollLeft;
    other.stage.scrollTop = p.stage.scrollTop;
    requestAnimationFrame(() => { syncingScroll = false; });
  });
  p.stage.addEventListener('wheel', (event) => {
    if (!(event.ctrlKey || event.metaKey)) return;
    event.preventDefault();
    const current = state.zoom === 'fit' ? p.z : state.zoom;
    state.zoom = clamp(current * (event.deltaY < 0 ? 1.12 : 0.89), 0.1, 8);
    applyZoom();
  }, { passive: false });
}

document.querySelectorAll('[data-zoom]').forEach((btn) => {
  btn.addEventListener('click', () => {
    const mode = btn.dataset.zoom;
    if (mode === 'fit') state.zoom = 'fit';
    else if (mode === 'one') state.zoom = 1;
    else {
      const current = state.zoom === 'fit' ? panes.source.z : state.zoom;
      state.zoom = clamp(current * (mode === 'in' ? 1.25 : 0.8), 0.1, 8);
    }
    applyZoom();
  });
});

const resizeObserver = new ResizeObserver(() => {
  if (state.zoom === 'fit') applyZoom();
  renderMap();
});
resizeObserver.observe(panes.source.stage);
resizeObserver.observe(mapStage);

/* ---------------- 图像载入 ---------------- */

function syncCanvasSizes(W, H) {
  for (const key of PANE_KEYS) {
    const p = panes[key];
    p.base.width = W; p.base.height = H;
    p.overlay.width = W; p.overlay.height = H;
  }
  mapCanvas.width = W; mapCanvas.height = H;
}

async function setImageSource(source, name, { regions = null } = {}) {
  const W = source.width;
  const H = source.height;
  syncCanvasSizes(W, H);
  const sp = panes.source;
  sp.bctx.clearRect(0, 0, W, H);
  sp.bctx.drawImage(source, 0, 0, W, H);
  const imageData = sp.bctx.getImageData(0, 0, W, H);
  state.image = { width: W, height: H, data: imageData.data };
  state.imageName = name;
  state.regions = normalizeRegions(regions ?? [], { imageWidth: W, imageHeight: H });
  state.selectedId = null;
  state.result = null;
  state.report = null;
  state.focusHintId = null;
  $('empty-source').style.display = 'none';
  $('empty-output').style.display = 'flex';
  $('empty-output').querySelector('p').textContent = '正在转换…';
  $('status-file').textContent = `${name} · ${W}×${H}`;
  applyZoom();
  renderRegionList();
  renderEditor();
  await runConvert();
}

async function loadSample() {
  const off = document.createElement('canvas');
  off.width = 1000; off.height = 1400;
  const ctx = off.getContext('2d');
  paintLibraryPage(new CanvasPainter(ctx), 1);
  await setImageSource(off, '程序生成示例-馆藏页.png', { regions: buildSampleRegions(1) });
  toast('已载入程序生成示例：含文字样块、照片色块、白字色块与重叠保护区', 'ok');
}

$('btn-open').addEventListener('click', () => $('file-image').click());
document.querySelector('[data-action="open"]').addEventListener('click', () => $('file-image').click());
$('btn-sample').addEventListener('click', () => loadSample().catch((e) => toast('示例生成失败：' + e.message, 'error')));
document.querySelector('[data-action="sample"]').addEventListener('click', () => loadSample().catch((e) => toast('示例生成失败：' + e.message, 'error')));

$('file-image').addEventListener('change', async (event) => {
  const file = event.target.files?.[0];
  event.target.value = '';
  if (!file) return;
  try {
    const bitmap = await createImageBitmap(file);
    await setImageSource(bitmap, file.name);
    bitmap.close?.();
  } catch (error) {
    toast(`图像打开失败：${error.message}（建议使用 PNG/JPG；CLI 仅支持非隔行 PNG）`, 'error');
  }
});

/* ---------------- 区域 JSON 保存/导入 ---------------- */

$('btn-save-regions').addEventListener('click', () => {
  if (!state.image) return toast('请先打开图像', 'error');
  const json = serializeRegions({
    imageName: state.imageName,
    width: state.image.width,
    height: state.image.height,
    regions: state.regions,
    settings: { featherDefault: state.settings.featherDefault, boost: state.settings.boost },
  });
  downloadBlob(new Blob([json], { type: 'application/json' }), `${baseName()}.regions.json`);
  toast('区域 JSON 已保存', 'ok');
});

$('btn-import-regions').addEventListener('click', () => $('file-regions').click());
$('file-regions').addEventListener('change', async (event) => {
  const file = event.target.files?.[0];
  event.target.value = '';
  if (!file) return;
  try {
    const text = await file.text();
    const doc = parseRegionsJSON(text);
    if (!state.image) throw new Error('请先打开与该区域文件对应的原图，再导入区域');
    if (doc.image.width && (doc.image.width !== state.image.width || doc.image.height !== state.image.height)) {
      throw new Error(`区域文件对应 ${doc.image.width}×${doc.image.height}，当前图像 ${state.image.width}×${state.image.height}`);
    }
    state.regions = doc.regions;
    if (doc.settings.featherDefault !== undefined) {
      state.settings.featherDefault = doc.settings.featherDefault;
      $('setting-feather').value = state.settings.featherDefault;
      $('feather-value').textContent = `${state.settings.featherDefault}px`;
    }
    if (doc.settings.boost !== undefined) {
      state.settings.boost = doc.settings.boost;
      $('setting-boost').value = state.settings.boost;
      $('boost-value').textContent = state.settings.boost.toFixed(2);
    }
    state.selectedId = null;
    renderRegionList();
    renderEditor();
    await runConvert();
    toast(`已导入 ${state.regions.length} 个区域`, 'ok');
  } catch (error) {
    toast('区域导入失败：' + error.message, 'error');
  }
});

/* ---------------- 转换与渲染 ---------------- */

function scheduleConvert() {
  clearTimeout(state.convertTimer);
  state.convertTimer = setTimeout(runConvert, 140);
}

async function runConvert() {
  if (!state.image) return;
  try {
    const t0 = performance.now();
    const { output, report } = convertImage(state.image, state.regions, { boost: state.settings.boost });
    state.result = { output };
    state.report = report;
    state.elapsed = performance.now() - t0;

    const op = panes.output;
    const outImage = new ImageData(new Uint8ClampedArray(output.data), state.image.width, state.image.height);
    op.bctx.putImageData(outImage, 0, 0);
    $('empty-output').style.display = 'none';

    $('btn-export-png').disabled = false;
    $('btn-export-map').disabled = false;
    $('btn-export-report').disabled = false;

    renderMap();
    renderRegionList();
    renderHintList();
    renderReport();
    redrawOverlays();
  } catch (error) {
    toast('转换失败：' + error.message, 'error');
  }
}

function renderMap() {
  if (!state.image) {
    mapCtx.fillStyle = '#eef2f7';
    mapCtx.fillRect(0, 0, mapCanvas.width, mapCanvas.height);
    return;
  }
  drawRegionMap(new CanvasPainter(mapCtx), {
    width: state.image.width,
    height: state.image.height,
    regions: state.regions,
    hints: state.report?.hints ?? [],
    overlaps: state.report?.overlaps ?? [],
    selectedId: state.selectedId,
    focusHintId: state.focusHintId,
    showHints: state.toggles.hints,
    legend: false,
    scale: 1,
  });
  const fitW = Math.min(state.image.width, mapStage.clientWidth - 2);
  mapCanvas.style.width = `${Math.max(120, fitW)}px`;
}

function renderReport() {
  if (!state.report) return;
  $('rep-size').textContent = `${state.image.width}×${state.image.height}`;
  $('rep-overlaps').textContent = state.report.summary.overlapCount;
  $('rep-hints').textContent = state.report.summary.hintCount;
  $('rep-time').textContent = `${Math.round(state.elapsed)} ms`;
  $('report-priority').textContent = state.report.priorityRule;
}

function renderRegionList() {
  const ul = $('region-list');
  ul.innerHTML = '';
  $('region-count').textContent = state.regions.length;
  if (state.regions.length === 0) {
    const li = document.createElement('li');
    li.className = 'muted';
    li.textContent = '还没有区域：选择上方工具后，在任一侧预览上拖拽框选';
    ul.appendChild(li);
    return;
  }
  for (const r of state.regions) {
    const meta = REGION_TYPES[r.type];
    const stats = state.report?.regions?.find((item) => item.id === r.id);
    const contrastText = stats ? ` · 对比 ${stats.sourceContrast ?? '—'}→${stats.outputContrast ?? '—'}` : '';
    const item = document.createElement('li');
    item.className = 'region-item' + (r.id === state.selectedId ? ' selected' : '');
    item.innerHTML = `
      <span class="region-dot" style="background:${meta.color}"></span>
      <span class="region-meta">
        <span class="region-name">${meta.label} <span class="rid">${r.id}</span>${r.label ? ` <span class="rid">${escapeHtml(r.label)}</span>` : ''}</span>
        <span class="region-coords">${Math.round(r.x)},${Math.round(r.y)} · ${Math.round(r.width)}×${Math.round(r.height)} · 羽化 ${r.feather}${contrastText}</span>
      </span>
      <span class="region-prio" style="background:${meta.color}">P${r.priority}</span>
      <button class="region-del" title="删除区域" aria-label="删除 ${r.id}">×</button>`;
    item.addEventListener('click', (event) => {
      if (event.target.closest('.region-del')) return;
      selectRegion(r.id);
    });
    item.querySelector('.region-del').addEventListener('click', (event) => {
      event.stopPropagation();
      deleteRegion(r.id);
    });
    ul.appendChild(item);
  }
}

function renderHintList() {
  const ul = $('hint-list');
  ul.innerHTML = '';
  const hints = state.report?.hints ?? [];
  $('hint-count').textContent = hints.length;
  if (hints.length === 0) {
    const li = document.createElement('li');
    li.className = 'muted';
    li.textContent = '未发现低对比瓦片（或转换已全部达标）';
    ul.appendChild(li);
    return;
  }
  const shown = hints.slice(0, 40);
  for (const h of shown) {
    const item = document.createElement('li');
    item.className = 'hint-item' + (h.id === state.focusHintId ? ' focused' : '');
    item.innerHTML = `
      <div class="hint-top"><span>低对比区域 ${h.regionId}</span><span>${h.severity === 'high' ? '高风险' : h.severity === 'warn' ? '仍偏低' : '提示'}</span></div>
      <div class="hint-coords">原坐标 x=${h.x}, y=${h.y}, ${h.width}×${h.height}</div>
      <div class="hint-cr">对比度 源 <b>${h.sourceContrast}</b> → 输出 <b class="${h.rescued ? 'ok' : ''}">${h.outputContrast}</b>${h.rescued ? '（已达标 ≥4.5）' : '（建议加大对比增强或缩小文字区）'}</div>`;
    item.addEventListener('click', () => {
      state.focusHintId = state.focusHintId === h.id ? null : h.id;
      state.toggles.hints = true;
      $('toggle-hints').checked = true;
      renderHintList();
      renderMap();
      redrawOverlays();
    });
    ul.appendChild(item);
  }
  if (hints.length > shown.length) {
    const more = document.createElement('li');
    more.className = 'muted';
    more.textContent = `其余 ${hints.length - shown.length} 处见处理区域图（琥珀虚线瓦片）与导出报告`;
    ul.appendChild(more);
  }
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
}

/* ---------------- 选中与编辑 ---------------- */

function selectRegion(id) {
  state.selectedId = id;
  renderRegionList();
  renderEditor();
  renderMap();
  redrawOverlays();
}

function selectedRegion() {
  return state.regions.find((r) => r.id === state.selectedId) ?? null;
}

function renderEditor() {
  const r = selectedRegion();
  const panel = $('editor-panel');
  if (!r) { panel.hidden = true; return; }
  panel.hidden = false;
  $('editor-id').textContent = r.id;
  for (const btn of document.querySelectorAll('#editor-type button')) {
    btn.classList.toggle('active', btn.dataset.type === r.type);
  }
  $('reg-x').value = Math.round(r.x);
  $('reg-y').value = Math.round(r.y);
  $('reg-w').value = Math.round(r.width);
  $('reg-h').value = Math.round(r.height);
  $('reg-feather').value = r.feather;
  $('reg-feather-value').textContent = `${r.feather}px`;
  $('reg-priority').value = r.priority;
  $('reg-label').value = r.label ?? '';
}

function deleteRegion(id) {
  state.regions = state.regions.filter((r) => r.id !== id);
  if (state.selectedId === id) state.selectedId = null;
  renderRegionList();
  renderEditor();
  scheduleConvert();
}

document.querySelectorAll('#editor-type button').forEach((btn) => {
  btn.addEventListener('click', () => {
    const r = selectedRegion();
    if (!r) return;
    r.type = btn.dataset.type;
    r.priority = REGION_TYPES[r.type].priority;
    renderEditor();
    renderRegionList();
    scheduleConvert();
  });
});

for (const [id, key] of [['reg-x', 'x'], ['reg-y', 'y'], ['reg-w', 'width'], ['reg-h', 'height']]) {
  $(id).addEventListener('change', () => {
    const r = selectedRegion();
    if (!r || !state.image) return;
    const value = Number($(id).value);
    if (!Number.isFinite(value)) return;
    r[key] = Math.max(key === 'width' || key === 'height' ? 1 : 0, Math.round(value));
    const clamped = clampRectToImage(r, state.image.width, state.image.height);
    Object.assign(r, clamped);
    renderEditor();
    renderRegionList();
    scheduleConvert();
  });
}

$('reg-feather').addEventListener('input', () => {
  const r = selectedRegion();
  if (!r) return;
  r.feather = Number($('reg-feather').value);
  $('reg-feather-value').textContent = `${r.feather}px`;
  scheduleConvert();
});
$('reg-priority').addEventListener('change', () => {
  const r = selectedRegion();
  if (!r) return;
  const v = Number($('reg-priority').value);
  if (Number.isFinite(v)) r.priority = clamp(Math.round(v), 0, 99);
  renderRegionList();
  scheduleConvert();
});
$('reg-label').addEventListener('input', () => {
  const r = selectedRegion();
  if (r) r.label = $('reg-label').value;
});
$('btn-delete-region').addEventListener('click', () => {
  if (state.selectedId) deleteRegion(state.selectedId);
});

/* ---------------- 工具与全局快捷键 ---------------- */

function setTool(tool) {
  state.tool = tool;
  document.querySelectorAll('.tool-btn').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.tool === tool);
  });
  for (const key of PANE_KEYS) panes[key].overlay.style.cursor = tool === 'select' ? 'default' : 'crosshair';
}
document.querySelectorAll('.tool-btn').forEach((btn) => {
  btn.addEventListener('click', () => setTool(btn.dataset.tool));
});

$('setting-feather').addEventListener('input', () => {
  state.settings.featherDefault = Number($('setting-feather').value);
  $('feather-value').textContent = `${state.settings.featherDefault}px`;
});
$('setting-boost').addEventListener('input', () => {
  state.settings.boost = Number($('setting-boost').value);
  $('boost-value').textContent = state.settings.boost.toFixed(2);
  scheduleConvert();
});

for (const [toggleId, key] of [['toggle-regions', 'regions'], ['toggle-hints', 'hints'], ['toggle-crosshair', 'crosshair']]) {
  $(toggleId).addEventListener('change', (event) => {
    state.toggles[key] = event.target.checked;
    renderMap();
    redrawOverlays();
  });
}

window.addEventListener('keydown', (event) => {
  const tag = (event.target.tagName || '').toLowerCase();
  const typing = tag === 'input' || tag === 'textarea' || tag === 'select' || event.target.isContentEditable;
  if (event.key === 'Escape') {
    state.draft = null; state.drag = null;
    if (!typing) { state.selectedId = null; renderEditor(); renderRegionList(); renderMap(); redrawOverlays(); }
    return;
  }
  if (typing) return;
  if ((event.key === 'Delete' || event.key === 'Backspace') && state.selectedId) {
    event.preventDefault();
    deleteRegion(state.selectedId);
  } else if (event.key === 'v' || event.key === 'V') setTool('select');
  else if (event.key === 't' || event.key === 'T') setTool('text');
  else if (event.key === 'p' || event.key === 'P') setTool('photo');
  else if (event.key === 'k' || event.key === 'K') setTool('keep');
});

/* ---------------- 指针绘制与命中 ---------------- */

function eventToImage(pane, event) {
  const rect = pane.overlay.getBoundingClientRect();
  return {
    x: ((event.clientX - rect.left) / rect.width) * state.image.width,
    y: ((event.clientY - rect.top) / rect.height) * state.image.height,
  };
}

function hitRegion(x, y) {
  let best = null;
  state.regions.forEach((r, index) => {
    if (x < r.x || x > r.x + r.width || y < r.y || y > r.y + r.height) return;
    if (!best || r.priority > best.r.priority || (r.priority === best.r.priority && index > best.index)) {
      best = { r, index };
    }
  });
  return best?.r ?? null;
}

function scheduleOverlayRedraw() {
  if (state.rafQueued) return;
  state.rafQueued = true;
  requestAnimationFrame(() => {
    state.rafQueued = false;
    redrawOverlays();
    updateStatus();
  });
}

for (const key of PANE_KEYS) {
  const pane = panes[key];

  pane.overlay.addEventListener('pointerdown', (event) => {
    if (!state.image) return;
    event.preventDefault();
    pane.overlay.setPointerCapture(event.pointerId);
    const pt = eventToImage(pane, event);
    if (state.tool !== 'select') {
      state.draft = { x0: pt.x, y0: pt.y, x1: pt.x, y1: pt.y, tool: state.tool };
    } else {
      const hit = hitRegion(pt.x, pt.y);
      if (hit) {
        selectRegion(hit.id);
        state.drag = { id: hit.id, startX: pt.x, startY: pt.y, origX: hit.x, origY: hit.y, moved: false };
      } else {
        state.selectedId = null;
        renderEditor(); renderRegionList(); renderMap();
      }
    }
    redrawOverlays();
  });

  pane.overlay.addEventListener('pointermove', (event) => {
    if (!state.image) return;
    const pt = eventToImage(pane, event);
    state.hover = { ...pt, pane: key };
    if (state.draft) {
      state.draft.x1 = pt.x; state.draft.y1 = pt.y;
    } else if (state.drag) {
      const r = state.regions.find((item) => item.id === state.drag.id);
      if (r) {
        const nx = state.drag.origX + (pt.x - state.drag.startX);
        const ny = state.drag.origY + (pt.y - state.drag.startY);
        const clamped = clampRectToImage({ x: nx, y: ny, width: r.width, height: r.height }, state.image.width, state.image.height);
        r.x = Math.round(clamped.x); r.y = Math.round(clamped.y);
        state.drag.moved = true;
        $('reg-x').value = Math.round(r.x);
        $('reg-y').value = Math.round(r.y);
      }
    }
    scheduleOverlayRedraw();
  });

  const endPointer = (event) => {
    if (state.draft) {
      const d = state.draft;
      const rect = rectFromPoints(d.x0, d.y0, d.x1, d.y1);
      state.draft = null;
      if (rect.width >= 6 && rect.height >= 6) {
        state.uid += 1;
        const id = `${d.tool[0]}${state.uid}`;
        state.regions = normalizeRegions([...state.regions, {
          id, type: d.tool,
          x: Math.round(rect.x), y: Math.round(rect.y),
          width: Math.round(rect.width), height: Math.round(rect.height),
          feather: state.settings.featherDefault,
          label: '',
        }], { imageWidth: state.image.width, imageHeight: state.image.height });
        state.selectedId = id;
        renderRegionList(); renderEditor(); renderMap();
        scheduleConvert();
        toast(`已添加${REGION_TYPES[d.tool].label} ${id}，可在右侧编辑`, 'ok');
      }
    } else if (state.drag) {
      const moved = state.drag.moved;
      state.drag = null;
      if (moved) { renderRegionList(); scheduleConvert(); }
    }
    try { pane.overlay.releasePointerCapture(event.pointerId); } catch { /* 已释放 */ }
    redrawOverlays();
  };
  pane.overlay.addEventListener('pointerup', endPointer);
  pane.overlay.addEventListener('pointercancel', endPointer);
  pane.overlay.addEventListener('pointerleave', () => {
    state.hover = null;
    redrawOverlays();
    $('status-coords').textContent = '坐标：—';
    $('status-color').textContent = '像素：—';
    $('status-owner').textContent = '覆盖：—';
  });
}

/* ---------------- 覆盖层绘制 ---------------- */

function drawRegionOverlay(ctx, W, H) {
  ctx.clearRect(0, 0, W, H);
  if (!state.image) return;

  if (state.toggles.hints && state.report) {
    for (const h of state.report.hints) {
      ctx.fillStyle = h.id === state.focusHintId ? 'rgba(245,158,11,0.35)' : 'rgba(245,158,11,0.14)';
      ctx.fillRect(h.x, h.y, h.width, h.height);
      ctx.setLineDash([7, 5]);
      ctx.lineWidth = 1.6;
      ctx.strokeStyle = h.id === state.focusHintId ? '#b45309' : 'rgba(217,119,6,0.9)';
      ctx.strokeRect(h.x + 0.5, h.y + 0.5, h.width, h.height);
      ctx.setLineDash([]);
    }
  }

  if (state.toggles.regions) {
    for (const r of state.regions) {
      const meta = REGION_TYPES[r.type];
      const selected = r.id === state.selectedId;
      ctx.fillStyle = meta.color + '22';
      ctx.fillRect(r.x, r.y, r.width, r.height);
      ctx.lineWidth = selected ? 3.5 : 2;
      ctx.strokeStyle = selected ? '#ffffff' : meta.color;
      ctx.strokeRect(r.x + 1, r.y + 1, r.width - 2, r.height - 2);
      // 徽标
      const label = `${r.id} ${meta.label} P${r.priority}`;
      ctx.font = '700 14px "PingFang SC", system-ui, sans-serif';
      const tw = ctx.measureText(label).width;
      const bh = 22;
      const bx = r.x;
      const by = Math.max(0, r.y - bh - 2);
      ctx.fillStyle = meta.color;
      ctx.fillRect(bx, by, tw + 14, bh);
      ctx.fillStyle = '#fff';
      ctx.textBaseline = 'middle';
      ctx.textAlign = 'left';
      ctx.fillText(label, bx + 7, by + bh / 2 + 1);
      ctx.textBaseline = 'top';
    }
  }

  if (state.draft) {
    const d = state.draft;
    const rect = rectFromPoints(d.x0, d.y0, d.x1, d.y1);
    const color = REGION_TYPES[d.tool].color;
    ctx.fillStyle = color + '22';
    ctx.fillRect(rect.x, rect.y, rect.width, rect.height);
    ctx.setLineDash([8, 5]);
    ctx.lineWidth = 2;
    ctx.strokeStyle = color;
    ctx.strokeRect(rect.x, rect.y, rect.width, rect.height);
    ctx.setLineDash([]);
    ctx.fillStyle = color;
    ctx.font = '700 13px system-ui, sans-serif';
    ctx.fillText(`${Math.round(rect.width)}×${Math.round(rect.height)}`, rect.x + 4, rect.y + 4);
  }

  if (state.toggles.crosshair && state.hover) {
    const { x, y } = state.hover;
    ctx.strokeStyle = 'rgba(255,255,255,0.55)';
    ctx.lineWidth = 1;
    ctx.setLineDash([4, 4]);
    ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, H); ctx.stroke();
    ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(W, y); ctx.stroke();
    ctx.setLineDash([]);
    ctx.fillStyle = 'rgba(10,14,20,0.8)';
    const tag = `(${Math.round(x)}, ${Math.round(y)})`;
    ctx.font = '600 13px ui-monospace, Menlo, monospace';
    const tw = ctx.measureText(tag).width;
    const tx = Math.min(x + 10, W - tw - 12);
    const ty = Math.min(y + 10, H - 24);
    ctx.fillRect(tx - 6, ty - 4, tw + 12, 22);
    ctx.fillStyle = '#fff';
    ctx.fillText(tag, tx, ty + 2);
  }
}

function redrawOverlays() {
  if (!state.image) return;
  for (const key of PANE_KEYS) {
    const p = panes[key];
    drawRegionOverlay(p.octx, state.image.width, state.image.height);
  }
}

/* ---------------- 状态栏坐标回溯 ---------------- */

function swatchCss(rgba) {
  return `<span class="swatch" style="background:rgba(${rgba.r},${rgba.g},${rgba.b},${rgba.a / 255})"></span>`;
}

function updateStatus() {
  if (!state.image || !state.hover || !state.result) return;
  const { x, y } = state.hover;
  const probe = probePixel(state.image, state.result.output.data, state.regions, x, y);
  $('status-coords').innerHTML = `坐标：<b>(${probe.x}, ${probe.y})</b> <span class="status-dim">/ ${state.image.width}×${state.image.height}，输出同坐标</span>`;
  $('status-color').innerHTML =
    `原 ${swatchCss(probe.source)}${probe.source.r},${probe.source.g},${probe.source.b},${probe.source.a} ` +
    `→ 出 ${swatchCss(probe.output)}${probe.output.r},${probe.output.g},${probe.output.b},${probe.output.a}`;
  if (probe.winner) {
    const meta = REGION_TYPES[probe.winner.type];
    $('status-owner').innerHTML =
      `生效：<b style="color:${meta.color}">${meta.label} ${probe.winner.id} P${probe.winner.priority}</b>` +
      ` <span class="status-dim">覆盖 ${probe.covering.length} 区</span>`;
  } else {
    $('status-owner').innerHTML = '生效：<b>默认文档转换</b>';
  }
}

/* ---------------- 导出 ---------------- */

function exportCanvas(canvas, filename) {
  canvas.toBlob((blob) => {
    if (blob) downloadBlob(blob, filename);
    else toast('导出失败：浏览器无法编码 PNG', 'error');
  }, 'image/png');
}

$('btn-export-png').addEventListener('click', () => {
  if (!state.result) return;
  const W = state.image.width, H = state.image.height;
  const c = document.createElement('canvas');
  c.width = W; c.height = H;
  const ctx = c.getContext('2d');
  ctx.putImageData(new ImageData(new Uint8ClampedArray(state.result.output.data), W, H), 0, 0);
  exportCanvas(c, `${baseName()}-dark.png`);
  toast('深色 PNG 已导出（与原图同尺寸，Alpha 保留）', 'ok');
});

$('btn-export-map').addEventListener('click', () => {
  if (!state.image || !state.report) return;
  const W = state.image.width, H = state.image.height;
  const c = document.createElement('canvas');
  c.width = W; c.height = H;
  drawRegionMap(new CanvasPainter(c.getContext('2d')), {
    width: W, height: H,
    regions: state.regions,
    hints: state.report.hints,
    overlaps: state.report.overlaps,
    selectedId: state.selectedId,
    focusHintId: state.focusHintId,
    showHints: state.toggles.hints,
    legend: true,
    scale: 1,
  });
  exportCanvas(c, `${baseName()}-region-map.png`);
  toast('处理区域图已导出', 'ok');
});

$('btn-export-report').addEventListener('click', () => {
  if (!state.report) return;
  downloadBlob(new Blob([JSON.stringify(state.report, null, 2)], { type: 'application/json' }), `${baseName()}-report.json`);
  toast('分析报告 JSON 已导出', 'ok');
});

/* ---------------- 启动：先画空地图，再自动载入示例 ---------------- */

renderRegionList();
renderMap();
setTool('select');
loadSample().catch((error) => toast('示例自动载入失败，可手动打开 PNG：' + error.message, 'error'));
