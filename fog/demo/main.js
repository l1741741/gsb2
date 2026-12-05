import { OrbitCamera } from '../src/camera.js';
import { renderScene, probePixel } from '../src/renderer.js';
import {
  BUILTIN_SAMPLES,
  CAMERA_PRESETS,
  createScene,
  sceneFromJSON,
} from '../src/scene.js';

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

const view = document.querySelector('#view');
const overlay = document.querySelector('#overlay');
const wrap = document.querySelector('#canvasWrap');
const context = view.getContext('2d');
const overlayContext = overlay.getContext('2d');

// Single source of truth for the sampling-fineness choices, shared by the
// dropdown, the per-pixel comparison and the default state.
const STEP_SIZES = [0.5, 0.25, 0.125, 0.0625];

const state = {
  scene: createScene(),
  camera: null,
  resolution: [320, 240],
  stepSize: 0.25,
  extinction: 1.2,
  background: null,
  clipPlane: null,
  probe: null,
  lastProbePixel: null,
  renderMs: 0,
};

const $ = (id) => document.getElementById(id);

// ---------------------------------------------------------------------------
// Color helpers (the renderer works in linear RGB; the canvas expects sRGB)
// ---------------------------------------------------------------------------

function encodeSRGB(channel) {
  const c = Math.min(1, Math.max(0, channel));
  return c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055;
}

function decodeSRGB(channel) {
  const c = Math.min(1, Math.max(0, channel));
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}

function hexToLinear(hex) {
  const value = Number.parseInt(hex.slice(1), 16);
  return [
    decodeSRGB(((value >> 16) & 255) / 255),
    decodeSRGB(((value >> 8) & 255) / 255),
    decodeSRGB((value & 255) / 255),
  ];
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

function currentOptions() {
  return {
    stepSize: state.stepSize,
    extinction: state.extinction,
    maxDistance: 120,
    background: state.background,
    clipPlane: state.clipPlane,
  };
}

function render() {
  const [width, height] = state.resolution;
  if (view.width !== width || view.height !== height) {
    view.width = width;
    view.height = height;
    overlay.width = width;
    overlay.height = height;
  }
  state.camera.aspect = width / height;
  const imageData = context.createImageData(width, height);
  const start = performance.now();
  renderScene(context, imageData, state.camera, state.scene, currentOptions());
  state.renderMs = performance.now() - start;

  // Linear light -> sRGB encoding for display and PNG export.
  for (let i = 0; i < imageData.data.length; i += 4) {
    const alpha = imageData.data[i + 3] / 255;
    if (alpha === 0) continue;
    // Un-premultiply before encoding so transparent fog edges keep their hue,
    // then re-premultiply the encoded sRGB value exactly once for compositing.
    const r = imageData.data[i] / 255 / alpha;
    const g = imageData.data[i + 1] / 255 / alpha;
    const b = imageData.data[i + 2] / 255 / alpha;
    imageData.data[i] = Math.round(encodeSRGB(r) * 255 * alpha);
    imageData.data[i + 1] = Math.round(encodeSRGB(g) * 255 * alpha);
    imageData.data[i + 2] = Math.round(encodeSRGB(b) * 255 * alpha);
  }
  context.putImageData(imageData, 0, 0);

  drawOverlay();
  $('renderInfo').textContent =
    `${width}×${height} · 步长 ${state.stepSize} · 渲染 ${state.renderMs.toFixed(1)} ms`;
  if (state.probe) showProbe(state.probe);
}

function drawOverlay() {
  overlayContext.clearRect(0, 0, overlay.width, overlay.height);
  if (!state.lastProbePixel) return;
  const [x, y] = state.lastProbePixel;
  overlayContext.strokeStyle = '#ffd166';
  overlayContext.lineWidth = 1;
  overlayContext.beginPath();
  overlayContext.arc(x + 0.5, y + 0.5, 5, 0, Math.PI * 2);
  overlayContext.moveTo(x - 9, y + 0.5);
  overlayContext.lineTo(x + 10, y + 0.5);
  overlayContext.moveTo(x + 0.5, y - 9);
  overlayContext.lineTo(x + 0.5, y + 10);
  overlayContext.stroke();
}

// ---------------------------------------------------------------------------
// Probe readout
// ---------------------------------------------------------------------------

const f = (v, digits = 4) => {
  if (!Number.isFinite(v)) return String(v);
  return Number(v.toFixed(digits)).toString();
};
const v3 = (p) => `[${p.map((c) => f(c, 3)).join(', ')}]`;

function runProbe(pixelX, pixelY) {
  const [width, height] = state.resolution;
  const x = Math.min(width - 1, Math.max(0, Math.round(pixelX)));
  const y = Math.min(height - 1, Math.max(0, Math.round(pixelY)));
  state.lastProbePixel = [x, y];
  state.probe = probePixel(x, y, width, height, state.camera,
    state.scene, currentOptions());
  render();
}

function showProbe(report) {
  const lines = [];
  lines.push(`像素 ${report.pixel[0]}, ${report.pixel[1]}`);
  lines.push(`视线起点 ${v3(report.origin)}`);
  lines.push(`视线方向 ${v3(report.dir)}`);
  lines.push(`积分区间 t ∈ [${f(report.segment[0], 3)}, ${f(report.segment[1], 3)}]`);
  lines.push('');
  lines.push(`总有效雾长  ${f(report.totalFogLength)}`);
  lines.push(`步进次数    ${report.steps}`);
  lines.push('');
  lines.push('各雾区贡献（几何长度 / 光学长度 τ）:');
  for (const grid of report.gridReports) {
    lines.push(`  · ${grid.name.padEnd(12)} L=${f(grid.geometricLength).padStart(9)}` +
      `  τ=${f(grid.opticalLength).padStart(9)}  色${v3(grid.color)}`);
  }
  lines.push('');
  if (report.solidHit) {
    lines.push(`实体截断    ${report.solidHit.name} (${report.solidHit.kind})`);
    lines.push(`截断距离 t  ${f(report.solidHit.t)}`);
    lines.push(`截断点      ${v3(report.solidHit.point)}`);
    lines.push(`表面处透光  ${f(report.transmittanceAtSurface)}` +
      `  (= e^${f(Math.log(Math.max(report.transmittanceAtSurface, 1e-12)), 3)})`);
  } else {
    lines.push('实体截断    无（视线未碰到不透明几何体）');
  }
  if (report.clipped) {
    lines.push(report.clipPoint
      ? `剖面截断    切面点 ${v3(report.clipPoint)}`
      : '剖面截断    视线整体位于被切去的一侧');
  }
  lines.push('');
  lines.push(`最终透光量 T  ${f(report.transmittance)}`);
  lines.push(`不透明度 1-T  ${f(1 - report.transmittance)}`);
  lines.push(`最终颜色(线性) ${v3(report.color)}  α=${f(report.alpha)}`);
  $('probeReadout').textContent = lines.join('\n');
}

function stepComparison() {
  if (!state.probe) {
    runProbe(state.resolution[0] / 2, state.resolution[1] / 2);
  }
  const [width, height] = state.resolution;
  const [x, y] = state.lastProbePixel;
  const rows = ['同一条视线、相同光程，仅改变采样步长：', ''];
  rows.push('步长     有效雾长      透光量 T        与最细档偏差');
  for (const step of STEP_SIZES) {
    const probe = probePixel(x, y, width, height, state.camera, state.scene,
      { ...currentOptions(), stepSize: step });
    rows.push({ step, probe });
  }
  const reference = rows[rows.length - 1].probe.transmittance;
  const text = rows.map((row) => {
    if (typeof row === 'string') return row;
    const { step, probe } = row;
    const delta = Math.abs(probe.transmittance - reference);
    return `${String(step).padEnd(9)}${f(probe.totalFogLength).padStart(9)}` +
      `   ${f(probe.transmittance, 7).padStart(12)}   ${delta < 1e-10 ? '≈0' : f(delta, 7)}`;
  });
  $('probeReadout').textContent = text.join('\n');
}

// ---------------------------------------------------------------------------
// Camera controls
// ---------------------------------------------------------------------------

function loadScene(scene, preset = CAMERA_PRESETS.outside) {
  state.scene = scene;
  state.camera = new OrbitCamera({
    position: preset.position,
    target: preset.target,
    fovDegrees: 55,
    aspect: state.resolution[0] / state.resolution[1],
  });
  state.probe = null;
  state.lastProbePixel = null;
  $('sceneName').textContent =
    `${scene.name} · ${scene.grids.length} 个密度格 · ${scene.solids.length} 个实体`;
  render();
}

const drag = { mode: null, x: 0, y: 0, moved: false };

wrap.addEventListener('contextmenu', (event) => event.preventDefault());

wrap.addEventListener('pointerdown', (event) => {
  drag.mode = event.button === 2 || event.shiftKey ? 'pan' : 'orbit';
  drag.x = event.clientX;
  drag.y = event.clientY;
  drag.moved = false;
  wrap.setPointerCapture(event.pointerId);
});

wrap.addEventListener('pointermove', (event) => {
  if (!drag.mode) return;
  const dx = event.clientX - drag.x;
  const dy = event.clientY - drag.y;
  if (Math.hypot(dx, dy) > 3) drag.moved = true;
  drag.x = event.clientX;
  drag.y = event.clientY;
  if (drag.mode === 'orbit') {
    state.camera.rotate(-dx * 0.008, -dy * 0.008);
  } else {
    state.camera.pan(-dx * 0.012 * state.camera.distance / 10,
      dy * 0.012 * state.camera.distance / 10);
  }
  render();
});

wrap.addEventListener('pointerup', (event) => {
  const wasClick = drag.mode === 'orbit' && !drag.moved;
  drag.mode = null;
  if (!wasClick) return;
  const rect = view.getBoundingClientRect();
  const pixelX = ((event.clientX - rect.left) / rect.width) * state.resolution[0];
  const pixelY = ((event.clientY - rect.top) / rect.height) * state.resolution[1];
  runProbe(pixelX, pixelY);
});

wrap.addEventListener('wheel', (event) => {
  event.preventDefault();
  state.camera.dolly(event.deltaY > 0 ? 1.12 : 0.89);
  render();
}, { passive: false });

// ---------------------------------------------------------------------------
// UI wiring
// ---------------------------------------------------------------------------

for (const sample of BUILTIN_SAMPLES) {
  const option = document.createElement('option');
  option.value = sample.key;
  option.textContent = sample.label;
  $('sampleSelect').append(option);
}
$('loadSample').addEventListener('click', () => {
  const sample = BUILTIN_SAMPLES.find((s) => s.key === $('sampleSelect').value);
  const preset = sample.key === 'corridor'
    ? CAMERA_PRESETS.corridor
    : CAMERA_PRESETS.outside;
  loadScene(sample.build(), preset);
});

const presetHost = $('cameraPresets');
for (const [key, preset] of Object.entries(CAMERA_PRESETS)) {
  const button = document.createElement('button');
  button.textContent = preset.label;
  button.addEventListener('click', () => {
    state.camera.setView(preset);
    render();
  });
  presetHost.append(button);
}

$('stepSelect').addEventListener('change', (event) => {
  state.stepSize = Number(event.target.value);
  render();
});

$('resSelect').addEventListener('change', (event) => {
  const [w, h] = event.target.value.split('x').map(Number);
  state.resolution = [w, h];
  state.lastProbePixel = null;
  state.probe = null;
  render();
});

$('extinction').addEventListener('change', (event) => {
  const value = Number(event.target.value);
  if (Number.isFinite(value) && value >= 0) {
    state.extinction = value;
    render();
  }
});

$('bgToggle').addEventListener('change', (event) => {
  $('bgColor').disabled = !event.target.checked;
  state.background = event.target.checked
    ? hexToLinear($('bgColor').value)
    : null;
  render();
});
$('bgColor').addEventListener('change', (event) => {
  state.background = hexToLinear(event.target.value);
  render();
});

$('clipToggle').addEventListener('change', syncClip);
$('clipAxis').addEventListener('change', syncClip);
$('clipPos').addEventListener('input', (event) => {
  $('clipPosValue').textContent = Number(event.target.value).toFixed(1);
  syncClip();
});

function syncClip() {
  if ($('clipToggle').checked) {
    state.clipPlane = {
      axis: Number($('clipAxis').value),
      position: Number($('clipPos').value),
    };
  } else {
    state.clipPlane = null;
  }
  render();
}

$('swapGrids').addEventListener('click', () => {
  if (state.scene.grids.length < 2) {
    $('probeReadout').textContent = '当前场景少于两个雾区，无法交换顺序。';
    return;
  }
  const before = state.probe
    ? { T: state.probe.transmittance, color: [...state.probe.color] }
    : null;
  state.scene = createScene({
    name: state.scene.name,
    grids: [...state.scene.grids].reverse(),
    solids: state.scene.solids,
  });
  render();
  if (before && state.probe) {
    const sameT = Math.abs(before.T - state.probe.transmittance) < 1e-12;
    const sameColor = before.color.every((c, i) =>
      Math.abs(c - state.probe.color[i]) < 1e-12);
    $('probeReadout').textContent +=
      `\n\n交换雾区顺序后：透光量${sameT ? '一致' : '不一致'}，` +
      `颜色${sameColor ? '一致' : '不一致'}（顺序无关合成）。`;
  }
});

$('stepCompare').addEventListener('click', stepComparison);

// ---------------------------------------------------------------------------
// Import / export
// ---------------------------------------------------------------------------

$('importButton').addEventListener('click', () => $('importFile').click());
$('importFile').addEventListener('change', async (event) => {
  const file = event.target.files[0];
  if (!file) return;
  try {
    const data = JSON.parse(await file.text());
    loadScene(sceneFromJSON(data));
  } catch (error) {
    $('probeReadout').textContent = `导入失败：${error.message}`;
  } finally {
    event.target.value = '';
  }
});

function download(blob, filename) {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  anchor.click();
  URL.revokeObjectURL(url);
}

function timestamp() {
  return new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
}

$('exportPng').addEventListener('click', () => {
  view.toBlob((blob) => download(blob, `fog-proof-${timestamp()}.png`), 'image/png');
});

$('exportJson').addEventListener('click', () => {
  if (!state.probe) {
    runProbe(state.resolution[0] / 2, state.resolution[1] / 2);
  }
  const payload = {
    exportedAt: new Date().toISOString(),
    scene: {
      name: state.scene.name,
      grids: state.scene.grids.map((g) => g.toJSON()),
      solids: state.scene.solids.map((s) => s.toJSON()),
    },
    camera: state.camera.toJSON(),
    options: currentOptions(),
    probe: state.probe,
  };
  download(new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' }),
    `fog-probe-${timestamp()}.json`);
});

// ---------------------------------------------------------------------------
// Boot with the overlap sample, the centerpiece of the proofing requirements.
// ---------------------------------------------------------------------------

loadScene(
  BUILTIN_SAMPLES.find((s) => s.key === 'overlap').build(),
  CAMERA_PRESETS.outside,
);
