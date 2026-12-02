// Demo state + UI wiring. The analysis is recomputed from inputs on every
// change; the preview canvas is redrawn from that analysis.

import { createProfile, profileHeight, truncateSamples } from '../src/profile.js';
import { createLabel, placeLabel } from '../src/label.js';
import { createCamera, fitView, normalizeAzimuth, clampElevation, DEFAULT_ELEVATION } from '../src/camera.js';
import { buildBottleScene } from '../src/bottlePreview.js';
import { CanvasRenderer } from '../src/renderer.js';
import { formatReport } from '../src/report.js';
import { manifest, loadManifest, flatProof, proofToSVG } from '../src/print.js';
import { EXAMPLES, BASE_BODY, WAIST_BODY, TAPER_BODY, UNDERSIZED_BODY } from '../src/examples.js';
import { makeDefaultArtwork, decodeArtwork, readPngFile } from './artwork.js';

const PROFILES = {
  base: { title: '直身 + 收肩', samples: BASE_BODY },
  waist: { title: '收腰', samples: WAIST_BODY },
  tapered: { title: '锥肩', samples: TAPER_BODY },
  slim: { title: '细小直身', samples: UNDERSIZED_BODY },
};

const EXAMPLE_PROFILE = { straight: 'base', waisted: 'waist', undersized: 'slim' };

const STATUS_COLOR = { normal: '#57c88a', 'needs-confirmation': '#f2b84b', illegal: '#f2545b' };

const state = {
  profileKey: 'base',
  bodyHeight: 238,
  samples: BASE_BODY,
  bandBottom: 18,
  startAngle: 0,
  label: { name: '260mm 全包标', width: 260, height: 96, seamAllowanceMm: 3 },
  artwork: null,
  artworkSource: 'generated',
  camera: { azimuth: 0.18, elevation: 0.16 },
  zoom: 1,
};

let analysis = null;
let profile = null;

const ui = {
  canvas: document.querySelector('#preview'),
  proof: document.querySelector('#proof'),
  bodyHeight: document.querySelector('#bodyHeight'),
  profilePreset: document.querySelector('#profilePreset'),
  bandBottom: document.querySelector('#bandBottom'),
  bandBottom2: document.querySelector('#bandBottom2'),
  labelWidth: document.querySelector('#labelWidth'),
  labelHeight: document.querySelector('#labelHeight'),
  seamAllowance: document.querySelector('#seamAllowance'),
  startAngle: document.querySelector('#startAngle'),
  startAngleValue: document.querySelector('#startAngleValue'),
  artworkFile: document.querySelector('#artworkFile'),
  importFile: document.querySelector('#importFile'),
  statusDot: document.querySelector('#statusDot'),
  statusText: document.querySelector('#statusText'),
  reasons: document.querySelector('#reasons'),
  metrics: document.querySelector('#metrics'),
  hBar: document.querySelector('#hBar'),
  vBar: document.querySelector('#vBar'),
  bandText: document.querySelector('#bandText'),
  profileText: document.querySelector('#profileText'),
  report: document.querySelector('#report'),
  examples: document.querySelector('#examples'),
  toast: document.querySelector('#toast'),
};

const renderer = new CanvasRenderer(ui.canvas.getContext('2d'));
const proofCtx = ui.proof.getContext('2d');

function toast(message) {
  ui.toast.textContent = message;
  ui.toast.classList.add('show');
  clearTimeout(toast._timer);
  toast._timer = setTimeout(() => ui.toast.classList.remove('show'), 1800);
}

function percent(value, digits = 1) {
  const sign = value > 0 ? '+' : '';
  return `${sign}${(value * 100).toFixed(digits)}%`;
}

function rebuildProfile() {
  // Clip the preset to the edited body height, interpolating the cut so the
  // wall does not gain a flat fake segment.
  const samples = truncateSamples(state.samples, state.bodyHeight);
  if (samples.length < 2) samples.push([state.bodyHeight, samples[0].radius]);
  profile = createProfile({ height: state.bodyHeight, samples });
}

function recompute() {
  rebuildProfile();
  const label = createLabel(state.label);
  // Guard against transiently invalid placements (e.g. the user clears a
  // number field): keep the last good analysis and surface the error in the
  // status panel instead of throwing out of the input handler.
  try {
    analysis = placeLabel({
      profile,
      label,
      bottom: state.bandBottom,
      startAngle: state.startAngle,
    });
    state.lastError = null;
  } catch (error) {
    state.lastError = error.message;
  }
  return label;
}

const STATUS_TEXT = { normal: '正常', 'needs-confirmation': '需确认', illegal: '不合法' };

function updateStatus() {
  const color = STATUS_COLOR[analysis.status] ?? '#9fb2bf';
  ui.statusDot.style.background = color;
  ui.statusText.style.color = color;
  ui.statusText.textContent = `${STATUS_TEXT[analysis.status]} · ${analysis.band.bottom}–${analysis.band.top} mm`;
  ui.reasons.replaceChildren();
  const items = state.lastError
    ? [{ severity: 'illegal', message: `输入无效：${state.lastError}` }]
    : analysis.reasons.length
      ? analysis.reasons
      : [{ severity: 'normal', message: '拉伸在常规范围内，接缝余量充足。' }];
  for (const reason of items) {
    const li = document.createElement('li');
    li.dataset.severity = reason.severity;
    li.textContent = reason.message;
    ui.reasons.append(li);
  }
}

function metricRows() {
  const { stretch, seam, circumference, reference, band } = analysis;
  const rows = [
    ['周向（水平）', `${percent(stretch.horizontal.minDeviation)} … ${percent(stretch.horizontal.maxDeviation)}`],
    ['纵向（斜面/高度）', `${percent(stretch.vertical.minDeviation)} … ${percent(stretch.vertical.maxDeviation)}`],
    ['最大斜率', `${stretch.vertical.maxSlopeDegrees}°`],
    ['零拉伸高度', reference.zeroStretchHeight === null ? '无' : `${reference.zeroStretchHeight} mm`],
    ['周长范围', `${circumference.min} – ${circumference.max} mm`],
    ['接头贴附宽度', `${seam.tab.minSurfaceWidth} – ${seam.tab.maxSurfaceWidth} mm`],
    ['接头两端差', `${seam.tab.widthVariationMm} mm (${seam.tab.widthVariationPercent.toFixed(1)}%)`],
    ['包覆高度', `${band.bottom} – ${band.top} mm`],
  ];
  return rows;
}

function updateMetrics() {
  ui.metrics.replaceChildren();
  for (const [key, value] of metricRows()) {
    const dt = document.createElement('dt');
    dt.textContent = key;
    const dd = document.createElement('dd');
    dd.textContent = value;
    ui.metrics.append(dt, dd);
  }
  const bar = (element, lo, hi) => {
    // Range is +/-25% around nominal; draw the band where the label sits.
    const span = 0.5;
    const left = Math.max(0, (lo + 0.25) / span);
    const right = Math.min(1, (hi + 0.25) / span);
    element.style.left = `${left * 100}%`;
    element.style.width = `${Math.max(1, (right - left) * 100)}%`;
    element.style.background = hi > 0.25 || lo < -0.25 ? '#f2545b' : (hi > 0.02 || lo < -0.02 ? '#f2b84b' : '#57c88a');
  };
  bar(ui.hBar, analysis.stretch.horizontal.minDeviation, analysis.stretch.horizontal.maxDeviation);
  bar(ui.vBar, analysis.stretch.vertical.minDeviation, analysis.stretch.vertical.maxDeviation);
  ui.bandText.textContent = `底边 ${analysis.band.bottom} mm · 顶边 ${analysis.band.top} mm · 包覆 ${analysis.band.coveredHeight} mm`
    + (analysis.band.overflowMm > 0 ? ` · 超出 ${analysis.band.overflowMm} mm` : '');
}

function updateProfileText() {
  ui.profileText.textContent = profileHeight(profile) >= 0
    ? state.samples.map(([h, r]) => `${h}mm/${r}mm`).join('  ·  ')
    : '';
}

function redraw() {
  const cssWidth = ui.canvas.clientWidth || 900;
  const cssHeight = ui.canvas.clientHeight || 700;
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const pixelWidth = Math.round(cssWidth * dpr);
  const pixelHeight = Math.round(cssHeight * dpr);
  if (ui.canvas.width !== pixelWidth || ui.canvas.height !== pixelHeight) {
    ui.canvas.width = pixelWidth;
    ui.canvas.height = pixelHeight;
  }
  const camera = createCamera(state.camera);
  const view = fitView({
    width: pixelWidth,
    height: pixelHeight,
    profile,
    bandBottom: state.bandBottom,
    bandHeight: state.label.height,
    camera,
    zoom: state.zoom,
  });
  const scene = buildBottleScene({ profile, analysis, view, artwork: state.artwork });
  renderer.render(scene, { width: pixelWidth, height: pixelHeight });
}

function drawProof() {
  const label = createLabel(state.label);
  const proof = flatProof({ profile, label, analysis });
  const { width: cssWidth } = ui.proof;
  const { width, height } = proof.stock;
  const margin = 14;
  const scale = Math.min((cssWidth - margin * 2) / width, (ui.proof.height - margin * 2) / height);
  const originX = margin;
  const originY = margin;
  const context = proofCtx;
  context.clearRect(0, 0, ui.proof.width, ui.proof.height);
  context.fillStyle = '#0d1822';
  context.fillRect(0, 0, ui.proof.width, ui.proof.height);
  // Paper
  context.fillStyle = '#f7f2e8';
  context.fillRect(originX, originY, proof.stock.width * scale, proof.stock.height * scale);
  // Artwork (decoded image if available, tinted field otherwise)
  if (state.artwork?.image) {
    context.save();
    context.globalAlpha = 1;
    context.drawImage(state.artwork.image, originX, originY, proof.artwork.width * scale, proof.artwork.height * scale);
    context.restore();
  } else {
    context.fillStyle = '#2f8fb8';
    context.fillRect(originX, originY, proof.artwork.width * scale, proof.artwork.height * scale);
  }
  // Transparent-margin notice: draw a checker under the artwork when the
  // sample artwork has transparency, so the proof itself is self-checking.
  if (state.artwork && state.artwork.hasTransparency) {
    context.strokeStyle = '#2a3b48';
    context.strokeRect(originX, originY, proof.artwork.width * scale, proof.artwork.height * scale);
  }
  // Joint
  context.fillStyle = 'rgba(242,184,75,0.35)';
  context.fillRect(originX + proof.joint.x * scale, originY, proof.joint.width * scale, proof.joint.height * scale);
  context.strokeStyle = '#d08a20';
  context.setLineDash([3, 2]);
  context.strokeRect(originX + proof.joint.x * scale, originY, proof.joint.width * scale, proof.joint.height * scale);
  context.setLineDash([]);
  // Trim marks
  context.strokeStyle = '#c23b3b';
  context.lineWidth = 1;
  for (const mark of proof.trim.marks) {
    const x = originX + mark.x * scale;
    const y = originY + mark.y * scale;
    context.beginPath();
    context.moveTo(x - 8, y); context.lineTo(x, y);
    context.moveTo(x, y - 8); context.lineTo(x, y);
    context.stroke();
  }
  context.fillStyle = '#9fb2bf';
  context.font = '11px ui-monospace, monospace';
  context.fillText(`${width} × ${height} mm（含接头 ${proof.joint.width} mm）`, originX, originY + proof.stock.height * scale + 16);
  return proof;
}

function refresh() {
  const label = recompute();
  updateStatus();
  updateMetrics();
  updateProfileText();
  redraw();
  drawProof();
  ui.report.textContent = formatReport(analysis);
  ui.startAngleValue.textContent = `${Math.round((state.startAngle * 180) / Math.PI) % 360}°`;
}

// ---- interaction -------------------------------------------------------

let dragging = null;

ui.canvas.addEventListener('pointerdown', (event) => {
  dragging = { x: event.clientX, y: event.clientY, azimuth: state.camera.azimuth, elevation: state.camera.elevation };
  ui.canvas.setPointerCapture(event.pointerId);
});

ui.canvas.addEventListener('pointermove', (event) => {
  if (!dragging) return;
  const dx = event.clientX - dragging.x;
  const dy = event.clientY - dragging.y;
  // Dragging right rotates the bottle to show its left side: the camera
  // orbits the other way, matching the "turn the physical object" gesture.
  state.camera.azimuth = normalizeAzimuth(dragging.azimuth + dx * 0.008);
  state.camera.elevation = clampElevation(dragging.elevation + dy * 0.006);
  schedule();
});

ui.canvas.addEventListener('pointerup', () => { dragging = null; });
ui.canvas.addEventListener('pointercancel', () => { dragging = null; });
ui.canvas.addEventListener('dblclick', () => {
  state.camera = { azimuth: 0.18, elevation: DEFAULT_ELEVATION };
  state.zoom = 1;
  schedule();
});
ui.canvas.addEventListener('wheel', (event) => {
  event.preventDefault();
  state.zoom = Math.max(0.6, Math.min(3, state.zoom * (event.deltaY > 0 ? 0.92 : 1.08)));
  schedule();
}, { passive: false });

let scheduled = false;
function schedule() {
  if (scheduled) return;
  scheduled = true;
  requestAnimationFrame(() => {
    scheduled = false;
    redraw();
  });
}

function bindNumber(input, key, { min = 0, onChange } = {}) {
  input.addEventListener('input', () => {
    const value = Number(input.value);
    if (!Number.isFinite(value) || value < min) return;
    if (key === 'labelWidth') state.label.width = value;
    else if (key === 'labelHeight') state.label.height = value;
    else if (key === 'seamAllowance') state.label.seamAllowanceMm = value;
    else if (key === 'bandBottom') state.bandBottom = value;
    else if (key === 'bodyHeight') {
      state.bodyHeight = value;
      if (input === ui.bodyHeight) ui.bandBottom.max = value;
    }
    if (onChange) onChange(value);
    refresh();
  });
}

bindNumber(ui.labelWidth, 'labelWidth', { min: 1 });
bindNumber(ui.labelHeight, 'labelHeight', { min: 1 });
bindNumber(ui.seamAllowance, 'seamAllowance', { min: 0 });
bindNumber(ui.bandBottom, 'bandBottom');
bindNumber(ui.bandBottom2, 'bandBottom');
bindNumber(ui.bodyHeight, 'bodyHeight', { min: 1, onChange: () => {
  ui.bandBottom.max = state.bodyHeight;
  ui.bandBottom2.max = Math.max(0, state.bodyHeight - state.label.height);
} });

ui.profilePreset.addEventListener('change', () => {
  state.profileKey = ui.profilePreset.value;
  state.samples = PROFILES[state.profileKey].samples;
  state.bodyHeight = state.samples.at(-1)[0];
  ui.bodyHeight.value = state.bodyHeight;
  refresh();
});

ui.startAngle.addEventListener('input', () => {
  state.startAngle = (Number(ui.startAngle.value) * Math.PI) / 180;
  refresh();
});

ui.bandBottom.addEventListener('input', () => { ui.bandBottom2.value = ui.bandBottom.value; });
ui.bandBottom2.addEventListener('input', () => { ui.bandBottom.value = ui.bandBottom2.value; });

document.querySelector('#viewFront').addEventListener('click', () => {
  state.camera.azimuth = 0;
  schedule();
});
document.querySelector('#viewSeam').addEventListener('click', () => {
  state.camera.azimuth = normalizeAzimuth(state.startAngle - Math.PI / 2);
  schedule();
});
document.querySelector('#viewBack').addEventListener('click', () => {
  state.camera.azimuth = normalizeAzimuth(state.startAngle + Math.PI / 2);
  schedule();
});

// ---- artwork -----------------------------------------------------------

function hasTransparency(image) {
  try {
    const probe = document.createElement('canvas');
    probe.width = Math.min(64, image.naturalWidth);
    probe.height = Math.min(64, image.naturalHeight);
    const context = probe.getContext('2d', { willReadFrequently: true });
    context.drawImage(image, 0, 0, probe.width, probe.height);
    const data = context.getImageData(0, 0, probe.width, probe.height).data;
    for (let index = 3; index < data.length; index += 4) {
      if (data[index] < 250) return true;
    }
  } catch {
    return false;
  }
  return false;
}

function useGeneratedArtwork() {
  const art = makeDefaultArtwork({
    widthMm: state.label.width,
    heightMm: state.label.height,
    name: state.label.name,
  });
  state.artworkSource = 'generated';
  decodeArtwork(art.dataUrl, art).then((decoded) => {
    decoded.hasTransparency = false;
    state.artwork = decoded;
    redraw();
    drawProof();
  });
}

document.querySelector('#pickArtwork').addEventListener('click', () => ui.artworkFile.click());
document.querySelector('#resetArtwork').addEventListener('click', () => {
  state.label.name = '示例贴纸';
  useGeneratedArtwork();
  toast('已使用示例贴纸');
});
ui.artworkFile.addEventListener('change', async () => {
  const file = ui.artworkFile.files?.[0];
  if (!file) return;
  try {
    const { dataUrl, name } = await readPngFile(file);
    const decoded = await decodeArtwork(dataUrl, { name });
    decoded.hasTransparency = hasTransparency(decoded.image);
    state.label.name = name;
    state.artwork = decoded;
    state.artworkSource = 'file';
    redraw();
    drawProof();
    toast(`已加载 ${name}（${decoded.width}×${decoded.height} 像素）`);
  } catch (error) {
    toast(error.message);
  } finally {
    ui.artworkFile.value = '';
  }
});

// ---- examples ----------------------------------------------------------

function buildExampleButtons() {
  ui.examples.replaceChildren();
  for (const example of EXAMPLES) {
    const button = document.createElement('button');
    button.type = 'button';
    button.innerHTML = `<span>${example.title}</span><span class="tag" data-status="${example.expectedStatus}">${STATUS_TEXT[example.expectedStatus]}</span>`;
    button.addEventListener('click', () => selectExample(example.id));
    ui.examples.append(button);
  }
}

function selectExample(id) {
  const example = EXAMPLES.find((entry) => entry.id === id);
  if (!example) return;
  state.profileKey = EXAMPLE_PROFILE[id];
  state.samples = PROFILES[state.profileKey].samples;
  state.bodyHeight = example.bodyHeight;
  state.bandBottom = example.bottom;
  state.startAngle = example.startAngle;
  state.label = { ...example.label };
  ui.profilePreset.value = state.profileKey;
  ui.bodyHeight.value = state.bodyHeight;
  ui.bandBottom.value = state.bandBottom;
  ui.bandBottom2.value = state.bandBottom;
  ui.labelWidth.value = state.label.width;
  ui.labelHeight.value = state.label.height;
  ui.seamAllowance.value = state.label.seamAllowanceMm;
  ui.startAngle.value = Math.round((state.startAngle * 180) / Math.PI);
  state.camera.azimuth = normalizeAzimuth(state.startAngle + 0.3);
  state.zoom = 1;
  for (const button of ui.examples.children) button.dataset.active = 'false';
  [...ui.examples.children][EXAMPLES.indexOf(example)].dataset.active = 'true';
  useGeneratedArtwork();
  refresh();
}

// ---- export / import ---------------------------------------------------

function download(name, blob) {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = name;
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

function exportName(extension) {
  return `label-${analysis.status}-${analysis.band.bottom}mm.${extension}`;
}

document.querySelector('#exportPng').addEventListener('click', () => {
  // Render the proof at 4x for print legibility; mm -> px scale is annotated
  // in the related JSON manifest.
  const proof = drawProof();
  const width = Math.max(1, Math.round(proof.stock.width));
  const height = Math.max(1, Math.round(proof.stock.height));
  const canvas = document.createElement('canvas');
  const scale = 4;
  canvas.width = Math.round(width * scale + 40);
  canvas.height = Math.round(height * scale + 60);
  const context = canvas.getContext('2d');
  context.fillStyle = '#ffffff';
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.scale(scale, scale);
  const margin = 5;
  context.fillStyle = '#f7f2e8';
  context.fillRect(margin, margin, proof.stock.width, proof.stock.height);
  if (state.artwork?.image) {
    context.drawImage(state.artwork.image, margin, margin, proof.artwork.width, proof.artwork.height);
  }
  context.fillStyle = 'rgba(242,184,75,0.35)';
  context.fillRect(margin + proof.joint.x, margin, proof.joint.width, proof.joint.height);
  context.strokeStyle = '#c23b3b';
  context.setLineDash([]);
  context.strokeRect(margin, margin, proof.stock.width, proof.stock.height);
  context.fillStyle = '#334';
  context.font = '0.4px ui-sans-serif, sans-serif';
  context.font = '3px ui-monospace, monospace';
  context.fillText(`${proof.stock.width}×${proof.stock.height} mm @ ${scale}px/mm — 含接头 ${proof.joint.width} mm`, margin, margin + proof.stock.height + 7);
  canvas.toBlob((blob) => download(exportName('png'), blob), 'image/png');
  toast('已导出展开小样 PNG（4 px/mm）');
});

document.querySelector('#exportSvg').addEventListener('click', () => {
  const label = createLabel(state.label);
  const proof = flatProof({ profile, label, analysis });
  const svg = proofToSVG({ proof, artworkDataUrl: state.artwork?.dataUrl ?? null });
  download(exportName('svg'), new Blob([svg], { type: 'image/svg+xml' }));
  toast('已导出展开小样 SVG（毫米单位）');
});

document.querySelector('#exportJson').addEventListener('click', () => {
  const label = createLabel(state.label);
  const payload = manifest({
    profile,
    label,
    placement: { bottom: state.bandBottom, startAngle: state.startAngle },
    analysis,
    tolerances: analysis.tolerances,
  });
  payload.view = { azimuth: state.camera.azimuth, elevation: state.camera.elevation, zoom: state.zoom };
  download(exportName('json'), new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' }));
  toast('已导出位置数据 JSON');
});

document.querySelector('#importJson').addEventListener('click', () => ui.importFile.click());
ui.importFile.addEventListener('change', async () => {
  const file = ui.importFile.files?.[0];
  if (!file) return;
  try {
    const text = await file.text();
    const loaded = loadManifest(text);
    const stored = loaded.stored;
    state.samples = stored.profile.samples;
    state.bodyHeight = stored.profile.height;
    state.bandBottom = stored.placement.bottom;
    state.startAngle = stored.placement.startAngle ?? 0;
    state.label = {
      name: stored.label.name,
      width: stored.label.width,
      height: stored.label.height,
      seamAllowanceMm: stored.label.seamAllowanceMm,
    };
    ui.profilePreset.value = 'base';
    ui.bodyHeight.value = state.bodyHeight;
    ui.bandBottom.value = state.bandBottom;
    ui.bandBottom2.value = state.bandBottom;
    ui.labelWidth.value = state.label.width;
    ui.labelHeight.value = state.label.height;
    ui.seamAllowance.value = state.label.seamAllowanceMm;
    ui.startAngle.value = Math.round((state.startAngle * 180) / Math.PI);
    if (stored.label.artwork?.dataUrl) {
      const decoded = await decodeArtwork(stored.label.artwork.dataUrl, {
        name: stored.label.name,
        widthMm: stored.label.width,
        heightMm: stored.label.height,
      });
      decoded.hasTransparency = stored.label.artwork.hasTransparency ?? hasTransparency(decoded.image);
      state.artwork = decoded;
      state.artworkSource = 'file';
    } else {
      useGeneratedArtwork();
    }
    if (stored.view) state.camera = { azimuth: stored.view.azimuth, elevation: stored.view.elevation };
    refresh();
    toast(`已重新打开：${STATUS_TEXT[loaded.analysis.status] ?? loaded.analysis.status}`);
  } catch (error) {
    toast(`打开失败：${error.message}`);
  } finally {
    ui.importFile.value = '';
  }
});

// ---- boot --------------------------------------------------------------

buildExampleButtons();
for (const button of ui.examples.children) button.dataset.active = 'false';
ui.bandBottom.max = state.bodyHeight;
ui.bandBottom2.max = Math.max(0, state.bodyHeight - state.label.height);
ui.bandBottom.value = state.bandBottom;
ui.bandBottom2.value = state.bandBottom;
ui.startAngle.value = Math.round((state.startAngle * 180) / Math.PI);
useGeneratedArtwork();
selectExample('straight');
window.addEventListener('resize', schedule);
refresh();
