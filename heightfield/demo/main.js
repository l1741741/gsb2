// Browser workbench controller. All rendering happens locally through the
// same software pipeline the Node tests exercise; no network calls beyond
// fetching the static generated datasets next to this page.

import { DATASET_GENERATORS } from '../src/datasets.js';
import { createHeightField } from '../src/heightfield.js';
import { loadHeightFieldFromPng, loadHeightFieldFromRaw } from '../src/loader.js';
import { createCamera, fitViewport } from '../src/camera.js';
import { CLASS, CLASS_NAMES, classificationToRgb, renderHeightField } from '../src/render.js';
import { buildRuler, drawRuler } from '../src/ruler.js';
import { buildExportBuffers } from '../src/exporter.js';

const $ = (id) => document.getElementById(id);

const DEFAULTS = Object.freeze({
  camAz: 25,
  camEl: 55,
  ppm: 3,
  lightAz: 315,
  lightEl: 18,
  z: 1,
  ambient: 0.25,
  shadows: true,
  ruler: true,
});

const state = {
  field: null,
  fieldName: 'steps',
  // Dimension inputs only take effect on explicit reload/apply.
  pendingDimensions: null,
  result: null,
  camera: null,
  viewport: null,
  ruler: null,
};

const controls = {
  camAz: $('camAz'), camEl: $('camEl'), ppm: $('ppm'),
  lightAz: $('lightAz'), lightEl: $('lightEl'), z: $('z'), amb: $('amb'),
};

function setStatus(message, isError = false) {
  const node = $('status');
  node.textContent = message;
  node.classList.toggle('error', isError);
}

function syncLabels() {
  $('camAzV').textContent = `${controls.camAz.value}°`;
  $('camElV').textContent = `${controls.camEl.value}°`;
  $('ppmV').textContent = `${Number(controls.ppm.value).toFixed(1)} px/mm`;
  $('lightAzV').textContent = `${controls.lightAz.value}°`;
  $('lightElV').textContent = `${controls.lightEl.value}°`;
  $('zV').textContent = `${Number(controls.z.value).toFixed(2)}×`;
  $('ambV').textContent = Number(controls.amb.value).toFixed(2);
}

function syncDimensionInputs(field) {
  $('physW').value = field.physicalWidthMm;
  $('physH').value = field.physicalHeightMm;
  $('amp').value = field.amplitudeMm;
  $('signed').checked = field.signed;
  $('physWV').textContent = `${field.physicalWidthMm} mm`;
  $('physHV').textContent = `${field.physicalHeightMm} mm`;
  $('ampV').textContent = `${field.amplitudeMm} mm`;
}

function readParams() {
  return {
    zExaggeration: Number(controls.z.value),
    lightAzimuthDegrees: Number(controls.lightAz.value),
    lightElevationDegrees: Number(controls.lightEl.value),
    ambient: Number(controls.amb.value),
    shadowEnabled: $('shadows').checked,
    shadowBiasMm: 0.03,
  };
}

function blitGray(canvas, gray, width, height) {
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext('2d');
  const image = context.createImageData(width, height);
  for (let i = 0; i < gray.length; i += 1) {
    const tone = gray[i];
    image.data[i * 4] = tone;
    image.data[i * 4 + 1] = tone;
    image.data[i * 4 + 2] = tone;
    image.data[i * 4 + 3] = 255;
  }
  context.putImageData(image, 0, 0);
  return context;
}

function blitRgb(canvas, rgb, width, height) {
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext('2d');
  const image = context.createImageData(width, height);
  for (let i = 0; i < width * height; i += 1) {
    image.data[i * 4] = rgb[i * 3];
    image.data[i * 4 + 1] = rgb[i * 3 + 1];
    image.data[i * 4 + 2] = rgb[i * 3 + 2];
    image.data[i * 4 + 3] = 255;
  }
  context.putImageData(image, 0, 0);
  return context;
}

function countsOf(classification) {
  const counts = CLASS_NAMES.map(() => 0);
  for (const value of classification) counts[value] += 1;
  return counts;
}

function render() {
  if (!state.field) return;
  const camera = createCamera({
    azimuthDegrees: Number(controls.camAz.value),
    elevationDegrees: Number(controls.camEl.value),
    pixelsPerMm: Number(controls.ppm.value),
  });
  const viewport = fitViewport(state.field, camera);
  const result = renderHeightField(state.field, camera, viewport, readParams());

  const shadingContext = blitGray($('shadingCanvas'), result.shading, result.width, result.height);
  blitGray($('shadowCanvas'), result.shadowMask, result.width, result.height);
  blitRgb($('classCanvas'), classificationToRgb(result), result.width, result.height);

  let ruler = null;
  if ($('rulerOn').checked) {
    ruler = buildRuler(state.field, camera, viewport);
    drawRuler(shadingContext, ruler);
  }

  const counts = countsOf(result.classification);
  const stats = state.field.stats();
  const metaBase = `${state.fieldName} · ${state.field.width}×${state.field.height} 格 · `
    + `视口 ${result.width}×${result.height} px · ${camera.pixelsPerMm.toFixed(1)} px/mm`;
  $('metaShading').textContent = `${metaBase} · z×${result.params.zExaggeration}`;
  $('metaShadow').textContent = `灯光方位 ${result.params.lightAzimuthDegrees}° / 仰角 ${result.params.lightElevationDegrees}° · `
    + `阴影像素 ${counts[CLASS.SHADOW]}`;
  $('metaClass').textContent = `表面 ${counts[CLASS.SURFACE]} · 阴影 ${counts[CLASS.SHADOW]} · `
    + `无数据 ${counts[CLASS.NODATA]} · 边缘 ${counts[CLASS.EDGE]} · 背景 ${counts[CLASS.EMPTY]}`
    + ` · 有效高度 min ${stats.min.toFixed(3)} / max ${stats.max.toFixed(3)}`;

  state.result = result;
  state.camera = camera;
  state.viewport = viewport;
  state.ruler = ruler;
}

let renderQueued = false;
function scheduleRender() {
  if (renderQueued) return;
  renderQueued = true;
  requestAnimationFrame(() => {
    renderQueued = false;
    render();
  });
}

async function adoptField(field, name) {
  state.field = field;
  state.fieldName = name;
  syncDimensionInputs(field);
  setStatus(`已载入 ${name}：${field.width}×${field.height}，有效 ${field.stats().valid} 格`);
  render();
}

async function loadDataset(name) {
  // Prefer the static raw+json files when served over HTTP so the demo
  // exercises the real loader; fall back to the in-page generator under
  // file:// where fetch is unavailable.
  try {
    const [rawResponse, jsonResponse] = await Promise.all([
      fetch(`./data/${name}/${name}.raw`),
      fetch(`./data/${name}/${name}.json`),
    ]);
    if (!rawResponse.ok || !jsonResponse.ok) throw new Error('dataset fetch failed');
    const bytes = new Uint8Array(await rawResponse.arrayBuffer());
    const header = await jsonResponse.json();
    const field = await loadHeightFieldFromRaw(bytes, header);
    await adoptField(field, name);
    return;
  } catch (error) {
    const field = DATASET_GENERATORS[name]();
    await adoptField(field, name);
    setStatus(`已用内置生成器载入 ${name}（静态数据不可取：${error.message}）`);
  }
}

async function handleUpload(fileList) {
  const files = [...fileList];
  const png = files.find((file) => file.name.toLowerCase().endsWith('.png'));
  const raw = files.find((file) => /\.(raw|u16)$/.test(file.name.toLowerCase()));
  const json = files.find((file) => file.name.toLowerCase().endsWith('.json'));
  try {
    const dimensions = {
      physicalWidthMm: Number($('physW').value),
      physicalHeightMm: Number($('physH').value),
      amplitudeMm: Number($('amp').value),
      signed: $('signed').checked,
    };
    if (png) {
      const bytes = new Uint8Array(await png.arrayBuffer());
      const field = await loadHeightFieldFromPng(bytes, { ...dimensions, source: png.name });
      await adoptField(field, png.name);
    } else if (raw) {
      if (!json) throw new Error('RAW 高度图需要同时选择同名 .json 边车文件');
      const bytes = new Uint8Array(await raw.arrayBuffer());
      const header = { ...(await json.text().then(JSON.parse)), ...dimensions };
      const field = await loadHeightFieldFromRaw(bytes, header);
      await adoptField(field, raw.name);
    } else {
      throw new Error('未识别的文件：支持 .png 或 .raw + .json');
    }
  } catch (error) {
    setStatus(`载入失败：${error.message}`, true);
  }
}

function download(bytes, name, mime) {
  const blob = new Blob([bytes], { type: mime });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = name;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

async function exportBundle() {
  if (!state.result) {
    setStatus('没有可导出的渲染结果', true);
    return;
  }
  const base = state.fieldName.replace(/\.[^.]+$/, '').replace(/[^\w-]+/g, '_');
  const buffers = await buildExportBuffers(state.field, state.result, {
    baseName: base,
    sourceName: state.fieldName,
    generatedAt: new Date().toISOString(),
    notes: state.ruler
      ? `ruler interval ${state.ruler.intervalMm} mm = ${state.ruler.tickPx.toFixed(2)} px at ${state.camera.pixelsPerMm} px/mm`
      : '',
  });
  for (const file of buffers) download(file.bytes, file.name, file.mime);
  setStatus(`已导出 ${buffers.length} 个同视角文件（前缀 ${base}-）`);
}

function applyDimensions() {
  if (!state.field) return;
  const field = createHeightField({
    width: state.field.width,
    height: state.field.height,
    values: state.field.values,
    mask: state.field.mask,
    signed: state.field.signed,
    physicalWidthMm: Number($('physW').value),
    physicalHeightMm: Number($('physH').value),
    amplitudeMm: Number($('amp').value),
    source: state.field.source,
    metadata: state.field.metadata,
  });
  state.field = field;
  syncDimensionInputs(field);
  render();
  setStatus('尺寸参数已应用，横向尺寸与标尺同步更新');
}

function resetControls() {
  for (const [key, value] of Object.entries(DEFAULTS)) {
    if (key === 'shadows') { $('shadows').checked = value; continue; }
    if (key === 'ruler') { $('rulerOn').checked = value; continue; }
    controls[key].value = value;
  }
  syncLabels();
  render();
}

function bind() {
  for (const input of Object.values(controls)) {
    input.addEventListener('input', () => { syncLabels(); scheduleRender(); });
  }
  $('shadows').addEventListener('change', scheduleRender);
  $('rulerOn').addEventListener('change', scheduleRender);
  $('dataset').addEventListener('change', (event) => loadDataset(event.target.value));
  $('file').addEventListener('change', (event) => handleUpload(event.target.files));
  $('export').addEventListener('click', () => { exportBundle().catch((error) => setStatus(`导出失败：${error.message}`, true)); });
  $('reset').addEventListener('click', resetControls);
  for (const id of ['physW', 'physH', 'amp']) {
    $(id).addEventListener('change', applyDimensions);
  }
  $('signed').addEventListener('change', () => setStatus('有符号选项会在下次载入高度图时生效'));
}

bind();
Object.entries(DEFAULTS).forEach(([key, value]) => {
  if (controls[key]) controls[key].value = value;
});
$('shadows').checked = DEFAULTS.shadows;
$('rulerOn').checked = DEFAULTS.ruler;
syncLabels();
loadDataset('steps');
