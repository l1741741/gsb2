// Workbench controller: wires the pure height-field core to the DOM.
// All heavy computation lives in ../src/hf/* and runs locally; this file
// only owns state, scheduling, canvas presentation and downloads.

import {
  DEFAULT_PARAMS,
  MATERIALS,
  validateParams,
  downsampleField,
  fieldFromPNG,
  dataClassAt,
  zMm,
  countClasses,
} from '../src/hf/field.js';
import { DATASET_SPECS } from '../src/hf/generate.js';
import { computeShadowMap } from '../src/hf/shadow.js';
import { renderFrame } from '../src/hf/raster.js';
import { buildReviewBundle } from '../src/hf/review.js';
import { zipStore } from '../src/hf/zip.js';
import { drawAnnotations, annotatedFramePNGBytes } from '../src/hf/annotate.js';
import { unprojectPixel, worldToGrid, niceScaleBar } from '../src/hf/camera.js';
import { encodeGray8PNG } from '../src/hf/png.js';

const VIEW_W = 1280;
const VIEW_H = 800;
const THUMB_W = 420;
const THUMB_H = 262;

const SHADOW_KEYS = new Set([
  'physicalWidthMm', 'physicalHeightMm', 'spanMm', 'zeroNorm', 'heightScale',
  'nodataRaw', 'nodataEnabled', 'lightAzDeg', 'lightElDeg',
]);

const LIGHT_PRESETS = {
  top: { lightAzDeg: 0, lightElDeg: 75 },
  rightLow: { lightAzDeg: 0, lightElDeg: 10 },
  leftLow: { lightAzDeg: 180, lightElDeg: 10 },
  labelRake: { lightAzDeg: 18, lightElDeg: 9 },
};
const CAM_PRESETS = {
  front: { camAzDeg: 0, camElDeg: 90 },
  oblique: { camAzDeg: -24, camElDeg: 52 },
  edge: { camAzDeg: 0, camElDeg: 12 },
};

const $ = (id) => document.getElementById(id);
const canvas = $('view');
const ctx = canvas.getContext('2d');
const thumbFront = $('thumbFront');
const thumbFrontMask = $('thumbFrontMask');
const thumbMainMask = $('thumbMainMask');
const tCtxFront = thumbFront.getContext('2d');
const tCtxFrontMask = thumbFrontMask.getContext('2d');
const tCtxMainMask = thumbMainMask.getContext('2d');

let params = validateParams({ ...DEFAULT_PARAMS });
let field = null;
let work = null;
let shadow = null;
let frame = null;
let updateTimer = null;
let shadowDirty = true;
let exporting = false;

// ---------- small UI helpers ----------
function toast(message, isError = false) {
  const el = $('toast');
  el.textContent = message;
  el.classList.toggle('error', isError);
  el.classList.add('show');
  clearTimeout(toast._t);
  toast._t = setTimeout(() => el.classList.remove('show'), 3600);
}

function downloadBytes(filename, bytes, mime) {
  const blob = new Blob([bytes], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

function downloadText(filename, text, mime = 'text/plain') {
  downloadBytes(filename, new TextEncoder().encode(text), mime);
}

function slug(name) {
  return String(name).replace(/[^\w一-鿿]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48) || 'heightfield';
}

function clamp(v, lo, hi) { return Math.min(hi, Math.max(lo, v)); }
function normalizeAngle(a) {
  let x = ((a + 180) % 360 + 360) % 360 - 180;
  return x;
}
function rgbToHex([r, g, b]) {
  return `#${[r, g, b].map((v) => Math.round(v).toString(16).padStart(2, '0')).join('')}`;
}
function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// ---------- control binding ----------
const valueFormatters = {
  spanMm: (v) => `${v.toFixed(1)} mm`,
  zeroNorm: (v) => `${Math.round(v * 100)}%`,
  heightScale: (v) => `× ${v.toFixed(2)}`,
  lightAzDeg: (v) => `${Math.round(v)}°`,
  lightElDeg: (v) => `${v.toFixed(1)}°`,
  camAzDeg: (v) => `${Math.round(v)}°`,
  camElDeg: (v) => `${v.toFixed(1)}°`,
  ambient: (v) => v.toFixed(2),
  shadowStrength: (v) => v.toFixed(2),
  zoom: (v) => `× ${v.toFixed(2)}`,
};

function updateValueLabels() {
  for (const [key, fmt] of Object.entries(valueFormatters)) {
    const el = $(`val-${key}`);
    if (el) el.textContent = fmt(params[key]);
  }
  $('compassLabel').textContent = `光 ${Math.round(params.lightAzDeg)}° / ${Math.round(params.lightElDeg)}°`;
  const arrow = $('compassArrow');
  if (arrow) arrow.setAttribute('transform', `rotate(${-params.lightAzDeg} 42 42)`);
}

function syncControl(key) {
  const el = document.querySelector(`[data-key="${key}"]`);
  if (!el) return;
  if (el.type === 'checkbox') el.checked = params[key];
  else el.value = params[key];
}

function syncControls() {
  document.querySelectorAll('[data-key]').forEach((el) => {
    const key = el.dataset.key;
    if (!(key in params)) return;
    if (el.type === 'checkbox') el.checked = params[key];
    else el.value = params[key];
  });
  const mat = $('materialSelect');
  if (mat) mat.value = params.material === 'custom' ? 'custom' : params.material;
  $('albedoColor').value = rgbToHex(params.albedo);
  document.querySelectorAll('.seg').forEach((btn) => btn.classList.toggle('active', btn.dataset.mode === params.mode));
  updateValueLabels();
}

document.querySelectorAll('[data-key]').forEach((el) => {
  const key = el.dataset.key;
  const handler = () => {
    if (el.type === 'checkbox') params[key] = el.checked;
    else if (el.tagName === 'SELECT') params[key] = el.value;
    else params[key] = Number(el.value);
    if (key === 'material') {
      if (params.material !== 'custom' && MATERIALS[params.material]) {
        params.albedo = [...MATERIALS[params.material].albedo];
        $('albedoColor').value = rgbToHex(params.albedo);
      }
    }
    params = validateParams(params);
    syncControl(key);
    updateValueLabels();
    scheduleUpdate(SHADOW_KEYS.has(key));
  };
  el.addEventListener('input', handler);
  el.addEventListener('change', handler);
});

$('albedoColor').addEventListener('input', (e) => {
  const hex = e.target.value;
  params.albedo = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
  params.material = 'custom';
  $('materialSelect').value = 'custom';
  scheduleUpdate(false);
});

document.querySelectorAll('.seg').forEach((btn) => {
  btn.addEventListener('click', () => {
    params.mode = btn.dataset.mode;
    document.querySelectorAll('.seg').forEach((b) => b.classList.toggle('active', b === btn));
    scheduleUpdate(false);
  });
});

document.querySelectorAll('[data-light-preset]').forEach((btn) => {
  btn.addEventListener('click', () => {
    Object.assign(params, LIGHT_PRESETS[btn.dataset.lightPreset]);
    params = validateParams(params);
    syncControls();
    scheduleUpdate(true);
  });
});
document.querySelectorAll('[data-cam-preset]').forEach((btn) => {
  btn.addEventListener('click', () => {
    Object.assign(params, CAM_PRESETS[btn.dataset.camPreset]);
    params = validateParams(params);
    syncControls();
    scheduleUpdate(false);
  });
});

// ---------- field loading ----------
function syncFieldFromParams() {
  for (const f of [field, work]) {
    if (!f) continue;
    f.physicalWidthMm = params.physicalWidthMm;
    f.physicalHeightMm = params.physicalHeightMm;
    f.nodataRaw = params.nodataEnabled ? Math.round(params.nodataRaw) : null;
  }
}

function applyField(nextField, recommended) {
  field = nextField;
  work = downsampleField(field, 1024);
  const keep = {
    mode: params.mode,
    material: params.material,
    albedo: [...params.albedo],
    annotations: params.annotations,
    skirt: params.skirt,
  };
  params = validateParams({ ...DEFAULT_PARAMS, ...(recommended ?? {}), ...keep });
  shadowDirty = true;
  syncControls();
  $('sourceInfo').textContent =
    `当前数据：${field.name}｜源 ${field.nx}×${field.ny} px${work !== field ? `｜工作 ${work.nx}×${work.ny}` : ''}｜` +
    `${params.physicalWidthMm}×${params.physicalHeightMm} mm`;
  clearTimeout(updateTimer);
  void recompute();
}

async function loadSample(id) {
  const spec = DATASET_SPECS.find((d) => d.id === id);
  if (!spec) return;
  $('sourceInfo').textContent = `正在载入内置示例「${spec.label}」…`;
  let loaded;
  try {
    const resp = await fetch(`../samples/${id}.png`);
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const bytes = new Uint8Array(await resp.arrayBuffer());
    loaded = await fieldFromPNG(bytes, {
      name: spec.label,
      physicalWidthMm: spec.recommended.physicalWidthMm,
      physicalHeightMm: spec.recommended.physicalHeightMm,
      nodataRaw: 65535,
      nodataEnabled: true,
    });
  } catch (err) {
    loaded = spec.generate();
  }
  applyField(loaded, spec.recommended);
  toast(`已载入示例「${spec.label}」：${loaded.nx}×${loaded.ny}，可调整灯光/相机`);
}

document.querySelectorAll('[data-sample]').forEach((btn) => {
  btn.addEventListener('click', () => loadSample(btn.dataset.sample));
});

$('fileInput').addEventListener('change', async (e) => {
  const file = e.target.files?.[0];
  if (!file) return;
  try {
    const bytes = new Uint8Array(await file.arrayBuffer());
    const loaded = await fieldFromPNG(bytes, {
      name: file.name,
      physicalWidthMm: params.physicalWidthMm,
      physicalHeightMm: params.physicalHeightMm,
      nodataRaw: params.nodataRaw,
      nodataEnabled: params.nodataEnabled,
    });
    applyField(loaded, null);
    toast(`已载入 ${file.name}（${loaded.nx}×${loaded.ny}）；请确认实物宽高`);
  } catch (err) {
    console.error(err);
    toast(`PNG 载入失败：${err.message}`, true);
  }
  e.target.value = '';
});

// Drag & drop PNG anywhere.
const wrap = $('canvasWrap');
let dragDepth = 0;
window.addEventListener('dragenter', (e) => {
  e.preventDefault();
  dragDepth += 1;
  wrap.classList.add('dragover');
});
window.addEventListener('dragover', (e) => e.preventDefault());
window.addEventListener('dragleave', (e) => {
  e.preventDefault();
  dragDepth = Math.max(0, dragDepth - 1);
  if (dragDepth === 0) wrap.classList.remove('dragover');
});
window.addEventListener('drop', async (e) => {
  e.preventDefault();
  dragDepth = 0;
  wrap.classList.remove('dragover');
  const file = e.dataTransfer?.files?.[0];
  if (!file) return;
  if (!/\.png$/i.test(file.name) && file.type !== 'image/png') {
    toast('请拖入 PNG 高度图（8/16 位灰阶最佳）', true);
    return;
  }
  try {
    const bytes = new Uint8Array(await file.arrayBuffer());
    const loaded = await fieldFromPNG(bytes, {
      name: file.name,
      physicalWidthMm: params.physicalWidthMm,
      physicalHeightMm: params.physicalHeightMm,
      nodataRaw: params.nodataRaw,
      nodataEnabled: params.nodataEnabled,
    });
    applyField(loaded, null);
    toast(`已拖入 ${file.name}（${loaded.nx}×${loaded.ny}）`);
  } catch (err) {
    toast(`PNG 载入失败：${err.message}`, true);
  }
});

// ---------- render scheduling ----------
function scheduleUpdate(dirtyShadow) {
  if (dirtyShadow) shadowDirty = true;
  clearTimeout(updateTimer);
  updateTimer = setTimeout(recompute, 55);
}

async function flushUpdate() {
  clearTimeout(updateTimer);
  await recompute();
}

function putImage(ctx2d, buffer, w, h) {
  const image = new ImageData(new Uint8ClampedArray(buffer.data), w, h);
  ctx2d.putImageData(image, 0, 0);
}

function paintMain() {
  if (!frame) return;
  const buffer = params.mode === 'mask' ? frame.maskImage : params.mode === 'category' ? frame.category : frame.shade;
  putImage(ctx, buffer, VIEW_W, VIEW_H);
  drawAnnotations(ctx, frame, work, params);
}

function renderThumbs() {
  if (!work || !shadow) return;
  const frontParams = { ...params, camAzDeg: 0, camElDeg: 90 };
  const front = renderFrame(work, frontParams, { width: THUMB_W, height: THUMB_H, shadow });
  putImage(tCtxFront, front.shade, THUMB_W, THUMB_H);
  putImage(tCtxFrontMask, front.maskImage, THUMB_W, THUMB_H);
  const mainSmall = renderFrame(work, params, { width: THUMB_W, height: THUMB_H, shadow });
  putImage(tCtxMainMask, mainSmall.maskImage, THUMB_W, THUMB_H);
}

function updateStats() {
  if (!frame || !shadow) return;
  const bar = niceScaleBar(frame.camera.ppm, Math.round(VIEW_W * 0.085));
  $('viewTitle').textContent = {
    shade: `合成明暗 · 相机 ${Math.round(params.camAzDeg)}° / ${params.camElDeg.toFixed(1)}°`,
    mask: `阴影遮罩 · 灯光 ${Math.round(params.lightAzDeg)}° / ${Math.round(params.lightElDeg)}°`,
    category: '分类诊断 · 正常 / 负高度 / 无数据 / 边缘',
  }[params.mode];
  $('renderStats').innerHTML =
    `${work.nx}×${work.ny} px · ${params.physicalWidthMm}×${params.physicalHeightMm} mm` +
    ` ｜ ppm ${frame.camera.ppm.toFixed(2)} · 标尺 ${bar.label}` +
    ` ｜ ${frame.stats.triangles.toLocaleString()} 三角 · ${frame.stats.renderMs} ms` +
    ` ｜ 阴影样本 ${shadow.stats.shadowed}/${shadow.stats.valid}`;
}

async function recompute() {
  if (!work || !field) return;
  params = validateParams(params);
  syncFieldFromParams();
  if (shadowDirty || !shadow) {
    shadow = computeShadowMap(work, params);
    shadowDirty = false;
  }
  frame = renderFrame(work, params, { width: VIEW_W, height: VIEW_H, shadow });
  paintMain();
  renderThumbs();
  updateStats();
  updateValueLabels();
}

// ---------- canvas interaction: orbit + zoom + pick ----------
let drag = null;
canvas.addEventListener('pointerdown', (e) => {
  drag = { x: e.clientX, y: e.clientY, az: params.camAzDeg, el: params.camElDeg, id: e.pointerId };
  canvas.setPointerCapture(e.pointerId);
  canvas.classList.add('dragging');
});
canvas.addEventListener('pointermove', (e) => {
  if (drag) {
    const dx = e.clientX - drag.x;
    const dy = e.clientY - drag.y;
    params.camAzDeg = normalizeAngle(drag.az + dx * 0.35);
    params.camElDeg = clamp(drag.el - dy * 0.22, 2, 89.9);
    params = validateParams(params);
    syncControl('camAzDeg');
    syncControl('camElDeg');
    updateValueLabels();
    scheduleUpdate(false);
  } else {
    updateReadout(e);
  }
});
function endDrag(e) {
  if (drag && canvas.hasPointerCapture?.(drag.id)) canvas.releasePointerCapture(drag.id);
  drag = null;
  canvas.classList.remove('dragging');
}
canvas.addEventListener('pointerup', endDrag);
canvas.addEventListener('pointercancel', endDrag);
canvas.addEventListener('pointerleave', () => {
  if (!drag) $('readout').textContent = '悬停读取样本';
});
canvas.addEventListener('wheel', (e) => {
  e.preventDefault();
  params.zoom = clamp(params.zoom * Math.exp(-e.deltaY * 0.0012), 0.4, 3);
  params = validateParams(params);
  syncControl('zoom');
  updateValueLabels();
  scheduleUpdate(false);
}, { passive: false });

function updateReadout(e) {
  if (!frame || !work) return;
  const rect = canvas.getBoundingClientRect();
  const px = ((e.clientX - rect.left) * canvas.width) / rect.width;
  const py = ((e.clientY - rect.top) * canvas.height) / rect.height;
  const pxi = Math.floor(px);
  const pyi = Math.floor(py);
  if (pxi < 0 || pyi < 0 || pxi >= VIEW_W || pyi >= VIEW_H) return;
  const depth = frame.depth[pyi * VIEW_W + pxi];
  const world = unprojectPixel(frame.camera, px, py, depth);
  const out = $('readout');
  if (!world) { out.textContent = '背景区域'; return; }
  const { gi, gj } = worldToGrid(work, world.x, world.y);
  const i = clamp(Math.round(gi), 0, work.nx - 1);
  const j = clamp(Math.round(gj), 0, work.ny - 1);
  const k = j * work.nx + i;
  const raw = work.raw[k];
  const cls = dataClassAt(work, k, params);
  const isEdge = i === 0 || j === 0 || i === work.nx - 1 || j === work.ny - 1;
  const z = zMm(work, k, params);
  const clsLabel = { normal: '正常表面', negative: '负高度', nodata: '无数据' }[cls];
  out.textContent =
    `网格 (${i}, ${j})${isEdge ? ' · 图像边缘' : ''}\n` +
    `raw16 ${raw} ｜ z ${z >= 0 ? '+' : ''}${z.toFixed(3)} mm ｜ ${clsLabel}`;
}

// ---------- export ----------
function exportSize() {
  const width = Number($('exportWidth').value) || 1600;
  return { width, height: Math.round((width * VIEW_H) / VIEW_W) };
}

async function buildBundleForExport(annotate) {
  await flushUpdate();
  const { width, height } = exportSize();
  const annotateHook = annotate
    ? async ({ frame: fr, field: f, params: p }) =>
        annotatedFramePNGBytes(fr, f, { ...p, mode: 'shade' })
    : undefined;
  return buildReviewBundle(work, params, {
    width, height,
    generatedAt: new Date().toISOString(),
    annotate: annotateHook,
  });
}

$('btnExportZip').addEventListener('click', async () => {
  if (exporting) return;
  exporting = true;
  const btn = $('btnExportZip');
  btn.disabled = true;
  toast('正在渲染对照集并打包 ZIP…');
  try {
    const bundle = await buildBundleForExport(true);
    const zip = zipStore(bundle.files.map((f) => ({ name: f.name, data: f.bytes })));
    downloadBytes(`relief-review-${slug(field?.name ?? 'heightfield')}-${Date.now()}.zip`, zip, 'application/zip');
    toast(`已导出对照包：${bundle.files.length} 个文件（含内嵌图片的 comparison.html）`);
  } catch (err) {
    console.error(err);
    toast(`导出失败：${err.message}`, true);
  } finally {
    exporting = false;
    btn.disabled = false;
  }
});

$('btnExportHtml').addEventListener('click', async () => {
  if (exporting) return;
  exporting = true;
  try {
    toast('正在生成自包含对照页…');
    const bundle = await buildBundleForExport(true);
    downloadText(`comparison-${slug(field?.name ?? 'heightfield')}.html`, bundle.html, 'text/html;charset=utf-8');
    toast('对照页已下载：图片全部内嵌，可离线独立打开');
  } catch (err) {
    console.error(err);
    toast(`对照页生成失败：${err.message}`, true);
  } finally {
    exporting = false;
  }
});

$('btnDownloadShade').addEventListener('click', async () => {
  try {
    await flushUpdate();
    const { width, height } = exportSize();
    const fr = renderFrame(work, params, { width, height, shadow });
    const bytes = await annotatedFramePNGBytes(fr, work, { ...params, mode: 'shade' });
    downloadBytes(`shade-${slug(field?.name)}-${width}.png`, bytes, 'image/png');
    toast('已下载带标尺与边缘框的明暗 PNG');
  } catch (err) {
    toast(`PNG 导出失败：${err.message}`, true);
  }
});

$('btnDownloadMask').addEventListener('click', async () => {
  try {
    await flushUpdate();
    const { width, height } = exportSize();
    const fr = renderFrame(work, params, { width, height, shadow });
    const png = await encodeGray8PNG(width, height, fr.maskGray);
    downloadBytes(`shadow-mask-${slug(field?.name)}-${width}.png`, png, 'image/png');
    toast('已下载同一视角阴影遮罩（255 = 阴影）');
  } catch (err) {
    toast(`遮罩导出失败：${err.message}`, true);
  }
});

$('btnDownloadParams').addEventListener('click', async () => {
  try {
    await flushUpdate();
    const counts = countClasses(work, params);
    const bar = niceScaleBar(frame.camera.ppm, 150);
    const payload = {
      title: `浅浮雕展签工作台参数 — ${field.name}`,
      exportedAt: new Date().toISOString(),
      source: { name: field.name, source: field.source, sourceNx: field.nx, sourceNy: field.ny, workNx: work.nx, workNy: work.ny },
      physical: { widthMm: params.physicalWidthMm, heightMm: params.physicalHeightMm },
      heightMapping: {
        formula: 'z_mm = (raw/65535 - zeroNorm) * spanMm * heightScale',
        spanMm: params.spanMm, zeroNorm: params.zeroNorm, heightScale: params.heightScale,
        nodataRaw: params.nodataEnabled ? params.nodataRaw : null,
      },
      light: { azDeg: params.lightAzDeg, elevationDeg: params.lightElDeg, ambient: params.ambient, shadowStrength: params.shadowStrength, shadowsEnabled: params.shadowsEnabled },
      camera: { azDeg: params.camAzDeg, elevationDeg: params.camElDeg, zoom: params.zoom },
      scaleCalibration: { pixelsPerMm: frame.camera.ppm, scaleBarMm: bar.mm, scaleBarPixels: bar.px, label: bar.label },
      classification: counts,
      shadowStats: shadow.stats,
      convention: '阴影在对象/世界坐标中计算，与相机无关；遮罩 PNG 中 255=阴影。',
    };
    downloadText(`params-${slug(field?.name)}.json`, JSON.stringify(payload, null, 2), 'application/json');
    toast('已下载当前参数 JSON（含标尺校准）');
  } catch (err) {
    toast(`参数导出失败：${err.message}`, true);
  }
});

// ---------- in-browser self check over the three generated datasets ----------
$('btnSelfCheck').addEventListener('click', runSelfCheck);

async function runSelfCheck() {
  const btn = $('btnSelfCheck');
  const out = $('selfCheckOutput');
  btn.disabled = true;
  out.textContent = '正在运行三组数据自检…';
  const results = [];
  const check = (name, ok, detail = '') => results.push({ name, ok: Boolean(ok), detail });

  try {
    for (const spec of DATASET_SPECS) {
      const f = spec.generate();
      const p = validateParams({ ...spec.recommended });
      const s1 = computeShadowMap(f, p);
      const s2 = computeShadowMap(f, p);
      let shadowSame = s1.factor.length === s2.factor.length;
      for (let k = 0; k < s1.factor.length && shadowSame; k += 1) {
        if (s1.factor[k] !== s2.factor[k]) shadowSame = false;
      }
      check(`[${spec.id}] 阴影可重复`, shadowSame, `shadowed=${s1.stats.shadowed}`);

      const a = renderFrame(f, p, { width: 256, height: 160, shadow: s1 });
      const b = renderFrame(f, p, { width: 256, height: 160, shadow: s2 });
      let renderSame = a.shade.data.length === b.shade.data.length;
      for (let k = 0; k < a.shade.data.length && renderSame; k += 1) {
        if (a.shade.data[k] !== b.shade.data[k]) renderSame = false;
      }
      check(`[${spec.id}] 渲染逐字节可重复`, renderSame);

      const counts = countClassesLocal(f, p);
      check(`[${spec.id}] 边缘/无数据/负高度均可分类`,
        counts.edge === 2 * f.nx + 2 * f.ny - 4 && counts.nodata > 0 && counts.negative > 0,
        `edge=${counts.edge} nodata=${counts.nodata} neg=${counts.negative}`);

      const pRot = validateParams({ ...p, camAzDeg: p.camAzDeg + 137, camElDeg: 31 });
      const rRot = renderFrame(f, pRot, { width: 256, height: 160, shadow: s1 });
      check(`[${spec.id}] 相机旋转复用同一对象阴影`, rRot.shadow === s1);
      let viewChanged = false;
      for (let k = 0; k < a.shade.data.length; k += 7) {
        if (a.shade.data[k] !== rRot.shade.data[k]) { viewChanged = true; break; }
      }
      check(`[${spec.id}] 相机变化确实改变画面`, viewChanged);
    }

    // Direction probe.
    const probe = makeBlockProbe();
    const sR = computeShadowMap(probe, validateParams({ lightAzDeg: 0, lightElDeg: 18 }));
    const cR = centroid(sR, probe.nx, probe.ny);
    check('方向探针：右光阴影在块左侧', cR.c > 0 && cR.i < 18, `centroid i=${cR.i.toFixed(1)}`);
    const sL = computeShadowMap(probe, validateParams({ lightAzDeg: 180, lightElDeg: 18 }));
    const cL = centroid(sL, probe.nx, probe.ny);
    check('方向探针：左光阴影在块右侧', cL.c > 0 && cL.i > 26, `centroid i=${cL.i.toFixed(1)}`);

    // Scale calibration across height scales.
    const f0 = DATASET_SPECS[0].generate();
    const cals = [0.25, 1, 4].map((hs) => {
      const p = validateParams({ ...DATASET_SPECS[0].recommended, heightScale: hs });
      const fr = renderFrame(f0, p, { width: 640, height: 400 });
      const bar = niceScaleBar(fr.camera.ppm, 80);
      return Math.abs(bar.px - bar.mm * fr.camera.ppm) < 1e-9;
    });
    check('标尺：三种高度比例下校准恒成立', cals.every(Boolean));

    const passed = results.filter((r) => r.ok).length;
    out.innerHTML =
      `<span class="head">${passed}/${results.length} 项通过（三组数据：台阶 / 细脊 / 低角度文字）</span>\n` +
      results.map((r) =>
        `<span class="${r.ok ? 'pass' : 'fail'}">${r.ok ? '✓' : '✗'} ${escapeHtml(r.name)}${r.detail ? ` — ${escapeHtml(r.detail)}` : ''}</span>`).join('\n');
    toast(`自检完成：${passed}/${results.length} 项通过`);
  } catch (err) {
    console.error(err);
    out.textContent = `自检异常：${err.stack || err.message}`;
    toast('自检出现异常，详见面板', true);
  } finally {
    btn.disabled = false;
  }
}

// Local helpers for the self-check (kept here so the panel needs no extra import).
function countClassesLocal(f, p) {
  const counts = { normal: 0, negative: 0, nodata: 0, edge: 0 };
  for (let j = 0; j < f.ny; j += 1) {
    for (let i = 0; i < f.nx; i += 1) {
      const k = j * f.nx + i;
      const cls = dataClassAt(f, k, p);
      counts[cls] += 1;
      if (i === 0 || j === 0 || i === f.nx - 1 || j === f.ny - 1) counts.edge += 1;
    }
  }
  return counts;
}
function makeBlockProbe() {
  const nx = 48; const ny = 48;
  const raw = new Uint16Array(nx * ny).fill(32768);
  for (let j = 16; j < 32; j += 1) for (let i = 18; i < 26; i += 1) raw[j * nx + i] = 56000;
  return createProbeField(nx, ny, raw);
}
function createProbeField(nx, ny, raw) {
  // Lightweight field-shaped object satisfying the core modules.
  return {
    name: 'probe-block', nx, ny, raw,
    physicalWidthMm: 96, physicalHeightMm: 96,
    nodataRaw: null, source: 'probe',
  };
}
function centroid(sh, nx, ny) {
  let si = 0; let sj = 0; let c = 0;
  for (let j = 0; j < ny; j += 1) for (let i = 0; i < nx; i += 1) {
    if (sh.factor[j * nx + i] > 0.5) { si += i; sj += j; c += 1; }
  }
  return { i: c ? si / c : -1, j: c ? sj / c : -1, c };
}

// ---------- boot ----------
syncControls();
loadSample('steps');
