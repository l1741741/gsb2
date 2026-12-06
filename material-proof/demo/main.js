// Offline material proof application. Two ProofPanels render the same surface
// through two mip chains with identical camera, light and base material; every
// visible difference therefore traces back to the down-sampling rule.

import { buildAwarePyramid, buildNaivePyramid, edgeParticipation } from '../src/pyramid.js';
import {
  exportLevel,
  surfaceFromPngs,
} from '../src/encode.js';
import {
  createFlatSurface,
  createInterleavedSurface,
  createTestChart,
} from '../src/pattern.js';
import { decodePngChannels, downloadBytes } from './browser-png.js';
import { ProofPanel } from './panel.js';

const CHART_SIZE = { width: 33, height: 17 };

const state = {
  surface: null,
  source: null,
  aware: null,
  naive: null,
  mode: 'auto',
  fixedLod: 0,
  settings: {
    zoom: 1,
    lightAzimuth: 35,
    lightElevation: 45,
    baseReflectivity: 0.95,
    exposure: 1.4,
    baseColor: [0.62, 0.6, 0.57],
  },
};

const naivePanel = new ProofPanel(document.getElementById('naiveCanvas'), 'naive');
const awarePanel = new ProofPanel(document.getElementById('awareCanvas'), 'aware');

const elements = {
  normalFile: document.getElementById('normalFile'),
  roughnessFile: document.getElementById('roughnessFile'),
  loadGenerated: document.getElementById('loadGenerated'),
  loadChart: document.getElementById('loadChart'),
  loadFlat: document.getElementById('loadFlat'),
  loadInterleaved: document.getElementById('loadInterleaved'),
  sourceInfo: document.getElementById('sourceInfo'),
  zoom: document.getElementById('zoom'),
  zoomValue: document.getElementById('zoomValue'),
  lightAzimuth: document.getElementById('lightAzimuth'),
  lightAzimuthValue: document.getElementById('lightAzimuthValue'),
  lightElevation: document.getElementById('lightElevation'),
  lightElevationValue: document.getElementById('lightElevationValue'),
  reflectivity: document.getElementById('reflectivity'),
  reflectivityValue: document.getElementById('reflectivityValue'),
  exposure: document.getElementById('exposure'),
  exposureValue: document.getElementById('exposureValue'),
  levelSelect: document.getElementById('levelSelect'),
  levelInfo: document.getElementById('levelInfo'),
  exportNormal: document.getElementById('exportNormal'),
  exportRoughness: document.getElementById('exportRoughness'),
  exportManifest: document.getElementById('exportManifest'),
  reimportNormal: document.getElementById('reimportNormal'),
  reimportRoughness: document.getElementById('reimportRoughness'),
  tableBody: document.querySelector('#levelTable tbody'),
  status: document.getElementById('status'),
  diffCanvas: document.getElementById('diffCanvas'),
};

function setStatus(message, isError = false) {
  elements.status.textContent = message;
  elements.status.style.color = isError ? '#ff7676' : '';
}

function loadSurface(surface, source) {
  state.surface = surface;
  state.source = source;
  state.aware = buildAwarePyramid(surface);
  state.naive = buildNaivePyramid(surface);
  state.fixedLod = 0;
  naivePanel.setPyramid(state.naive);
  awarePanel.setPyramid(state.aware);
  elements.sourceInfo.textContent =
    `${source.kind} · ${surface.width}×${surface.height} · ${state.aware.levels.length} 级`;
  populateLevelSelect();
  populateLevelTable();
  applyMode();
  setStatus('已构建两条完整金字塔（原图 → 1×1）。');
  enableExports(true);
  renderAll();
}

function populateLevelSelect() {
  const select = elements.levelSelect;
  select.innerHTML = '';
  state.aware.levels.forEach((level) => {
    const option = document.createElement('option');
    option.value = String(level.level);
    option.textContent = `L${level.level} · ${level.width}×${level.height}`;
    select.add(option);
  });
  select.value = '0';
  select.disabled = state.mode !== 'fixed';
}

function populateLevelTable() {
  const report = edgeParticipation(state.aware);
  elements.tableBody.innerHTML = '';
  state.aware.levels.forEach((level, index) => {
    const entry = report[index];
    const roughness = Array.from(level.roughness);
    const q = Array.from(level.meanLength);
    const row = document.createElement('tr');
    row.innerHTML = `
      <td>L${level.level}</td>
      <td>${level.width}×${level.height}</td>
      <td>${entry.borderTexels}</td>
      <td>${entry.partialCoverageTexels}</td>
      <td>${entry.minCoverage.toFixed(3)}</td>
      <td>${Math.min(...q).toFixed(4)}</td>
      <td>${Math.min(...roughness).toFixed(3)} – ${Math.max(...roughness).toFixed(3)}</td>`;
    elements.tableBody.appendChild(row);
  });
}

function enableExports(enabled) {
  for (const button of [elements.exportNormal, elements.exportRoughness, elements.exportManifest]) {
    button.disabled = !enabled;
  }
}

function applyMode() {
  const fixed = state.mode === 'fixed';
  elements.levelSelect.disabled = !fixed;
  naivePanel.setMode(state.mode, state.fixedLod);
  awarePanel.setMode(state.mode, state.fixedLod);
  const level = state.aware.levels[state.fixedLod];
  elements.levelInfo.textContent = fixed && level
    ? `固定查看 L${state.fixedLod}（${level.width}×${level.height}）`
    : '按屏幕导数自动选层';
  renderAll();
}

function renderSettings() {
  const { lightAzimuth, lightElevation } = state.settings;
  const azimuth = (lightAzimuth * Math.PI) / 180;
  const elevation = (lightElevation * Math.PI) / 180;
  const lightDir = [
    Math.cos(elevation) * Math.sin(azimuth),
    Math.cos(elevation) * Math.cos(azimuth),
    Math.sin(elevation),
  ];
  // Fit the texture's aspect ratio into the panel without stretching.
  const panel = awarePanel.canvas;
  const panelAspect = panel.width / panel.height;
  const textureAspect = state.surface.width / state.surface.height;
  const fit = textureAspect / panelAspect;
  const zoomX = state.settings.zoom;
  const zoomY = fit > 1 ? state.settings.zoom / fit : state.settings.zoom;
  return {
    zoomX: fit > 1 ? zoomX : zoomX * fit,
    zoomY,
    lightDir,
    viewDir: [0, 0, 1],
    baseColor: state.settings.baseColor,
    baseReflectivity: state.settings.baseReflectivity,
    exposure: state.settings.exposure,
  };
}

function renderAll() {
  if (!state.aware) return;
  const settings = renderSettings();
  naivePanel.render(settings);
  awarePanel.render(settings);
  renderDiff();
}

// Absolute per-pixel difference between the two panels, amplified 4x so a
// roughness-driven highlight-width change is easy to spot.
function renderDiff() {
  const canvas = elements.diffCanvas;
  const ctx = canvas.getContext('2d');
  const width = awarePanel.canvas.width;
  const height = awarePanel.canvas.height;
  if (canvas.width !== width || canvas.height !== height) {
    canvas.width = width;
    canvas.height = height;
  }
  const a = awarePanel.readPixels();
  const b = naivePanel.readPixels();
  const output = ctx.createImageData(width, height);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      // readPixels is bottom-up; flip rows to match the displayed panels.
      const sourceRow = height - 1 - y;
      const sourceIndex = (sourceRow * width + x) * 4;
      const targetIndex = (y * width + x) * 4;
      for (let channel = 0; channel < 3; channel += 1) {
        output.data[targetIndex + channel] = Math.min(
          255,
          Math.abs(a[sourceIndex + channel] - b[sourceIndex + channel]) * 4,
        );
      }
      output.data[targetIndex + 3] = 255;
    }
  }
  ctx.putImageData(output, 0, 0);
}

async function readFileBytes(input) {
  const file = input.files?.[0];
  if (!file) return null;
  return new Uint8Array(await file.arrayBuffer());
}

async function handleUserUpload() {
  try {
    const normalBytes = await readFileBytes(elements.normalFile);
    const roughnessBytes = await readFileBytes(elements.roughnessFile);
    if (!normalBytes || !roughnessBytes) {
      setStatus('请同时选择法线 PNG 和粗糙度 PNG。', true);
      return;
    }
    const normalPng = await decodePngChannels(normalBytes, 3);
    const roughnessPng = await decodePngChannels(roughnessBytes, 1);
    const surface = surfaceFromPngs(normalPng, roughnessPng);
    validateNormals(surface);
    loadSurface(surface, {
      kind: '用户上传',
      normalPng: elements.normalFile.files[0].name,
      roughnessPng: elements.roughnessFile.files[0].name,
    });
  } catch (error) {
    setStatus(`载入失败：${error.message}`, true);
  }
}

function validateNormals(surface) {
  for (let i = 0; i < surface.width * surface.height; i += 1) {
    const length = Math.hypot(surface.nx[i], surface.ny[i], surface.nz[i]);
    if (length < 0.5 || length > 1.5) {
      throw new Error(`纹素 ${i} 的法线长度 ${length.toFixed(2)} 超出合理范围，确认 RGB 编码为局部 x,y,z`);
    }
    if (length > 1.01) {
      // Encoded normal maps may store slightly sub- or super-unit vectors;
      // renormalise once on import so level 0 starts from valid directions.
      surface.nx[i] /= length;
      surface.ny[i] /= length;
      surface.nz[i] /= length;
    }
  }
}

async function handleExport(kind) {
  if (!state.aware) return;
  const level = state.fixedLod;
  const pyramid = state.aware;
  const bundle = exportLevel(pyramid, level, {
    source: {
      normalPng: state.source?.normalPng ?? null,
      roughnessPng: state.source?.roughnessPng ?? null,
      width: pyramid.width,
      height: pyramid.height,
      kind: state.source?.kind ?? 'unknown',
    },
    exportedAt: new Date().toISOString(),
  });
  const stem = `proof_L${level}_${bundle.manifest.width}x${bundle.manifest.height}`;
  if (kind === 'normal') {
    downloadBytes(bundle.normalPng, `${stem}_normal.png`);
  } else if (kind === 'roughness') {
    downloadBytes(bundle.roughnessPng, `${stem}_roughness.png`);
  } else {
    downloadBytes(
      new TextEncoder().encode(`${JSON.stringify(bundle.manifest, null, 2)}\n`),
      `${stem}_manifest.json`,
      'application/json',
    );
  }
  setStatus(`已导出 L${level}（${bundle.manifest.width}×${bundle.manifest.height}），清单含各级尺寸与原图来源。`);
}

async function handleReimport() {
  try {
    const normalBytes = await readFileBytes(elements.reimportNormal);
    const roughnessBytes = await readFileBytes(elements.reimportRoughness);
    if (!normalBytes || !roughnessBytes) {
      setStatus('重导入需要同时选择导出的法线与粗糙度 PNG。', true);
      return;
    }
    const normalPng = await decodePngChannels(normalBytes, 3);
    const roughnessPng = await decodePngChannels(roughnessBytes, 1);
    const surface = surfaceFromPngs(normalPng, roughnessPng);
    const rebuilt = buildAwarePyramid(surface);

    // Compare against the originally exported level when its size matches a
    // level in the current pyramid; otherwise report numeric self-consistency.
    let message = `重导入 ${surface.width}×${surface.height}：法线长度 ` +
      `${minMaxLength(surface)}，粗糙度范围 ${minMaxRoughness(surface)}，可重现同级校样。`;
    const matching = state.aware?.levels.find(
      (level) => level.width === surface.width && level.height === surface.height,
    );
    if (matching) {
      const deltas = compareLevels(matching, surface);
      message += ` 与原 L${matching.level} 最大偏差：法线 ${deltas.normal.toFixed(5)}，粗糙度 ${deltas.roughness.toFixed(5)}。`;
    }
    loadSurface(surface, {
      kind: '重导入导出层级',
      normalPng: elements.reimportNormal.files[0].name,
      roughnessPng: elements.reimportRoughness.files[0].name,
    });
    setStatus(message);
  } catch (error) {
    setStatus(`重导入失败：${error.message}`, true);
  }
}

function compareLevels(level, surface) {
  let normal = 0;
  let roughness = 0;
  for (let i = 0; i < surface.width * surface.height; i += 1) {
    normal = Math.max(
      normal,
      Math.abs(level.nx[i] - surface.nx[i]),
      Math.abs(level.ny[i] - surface.ny[i]),
      Math.abs(level.nz[i] - surface.nz[i]),
    );
    roughness = Math.max(roughness, Math.abs(level.roughness[i] - surface.roughness[i]));
  }
  return { normal, roughness };
}

function minMaxLength(surface) {
  let min = Infinity;
  let max = 0;
  for (let i = 0; i < surface.width * surface.height; i += 1) {
    const length = Math.hypot(surface.nx[i], surface.ny[i], surface.nz[i]);
    min = Math.min(min, length);
    max = Math.max(max, length);
  }
  return `${min.toFixed(4)}–${max.toFixed(4)}`;
}

function minMaxRoughness(surface) {
  let min = Infinity;
  let max = 0;
  for (let i = 0; i < surface.width * surface.height; i += 1) {
    min = Math.min(min, surface.roughness[i]);
    max = Math.max(max, surface.roughness[i]);
  }
  return `${min.toFixed(3)}–${max.toFixed(3)}`;
}

// ---- UI wiring -------------------------------------------------------------

elements.normalFile.addEventListener('change', handleUserUpload);
elements.roughnessFile.addEventListener('change', handleUserUpload);

elements.loadGenerated.addEventListener('click', () => {
  loadSurface(createTestChart(CHART_SIZE.width, CHART_SIZE.height), {
    kind: '内置奇数宽测试图',
    normalPng: 'testchart_normal.png',
    roughnessPng: 'testchart_roughness.png',
  });
});
elements.loadChart.addEventListener('click', () => {
  loadSurface(createTestChart(CHART_SIZE.width, CHART_SIZE.height), {
    kind: '内置奇数宽测试图',
    normalPng: 'testchart_normal.png',
    roughnessPng: 'testchart_roughness.png',
  });
});
elements.loadFlat.addEventListener('click', () => {
  loadSurface(createFlatSurface(CHART_SIZE.width, CHART_SIZE.height), {
    kind: '内置纯平坦图',
    normalPng: 'flat_normal.png',
    roughnessPng: 'flat_roughness.png',
  });
});
elements.loadInterleaved.addEventListener('click', () => {
  loadSurface(createInterleavedSurface(CHART_SIZE.width, CHART_SIZE.height), {
    kind: '内置交错斜面图',
    normalPng: 'interleaved_normal.png',
    roughnessPng: 'interleaved_roughness.png',
  });
});

elements.zoom.addEventListener('input', (event) => {
  state.settings.zoom = Number(event.target.value);
  elements.zoomValue.textContent = `${state.settings.zoom.toFixed(2)}×`;
  renderAll();
});
elements.lightAzimuth.addEventListener('input', (event) => {
  state.settings.lightAzimuth = Number(event.target.value);
  elements.lightAzimuthValue.textContent = `${state.settings.lightAzimuth}°`;
  renderAll();
});
elements.lightElevation.addEventListener('input', (event) => {
  state.settings.lightElevation = Number(event.target.value);
  elements.lightElevationValue.textContent = `${state.settings.lightElevation}°`;
  renderAll();
});
elements.reflectivity.addEventListener('input', (event) => {
  state.settings.baseReflectivity = Number(event.target.value);
  elements.reflectivityValue.textContent = state.settings.baseReflectivity.toFixed(2);
  renderAll();
});
elements.exposure.addEventListener('input', (event) => {
  state.settings.exposure = Number(event.target.value);
  elements.exposureValue.textContent = state.settings.exposure.toFixed(2);
  renderAll();
});

document.querySelectorAll('input[name="lodMode"]').forEach((radio) => {
  radio.addEventListener('change', (event) => {
    state.mode = event.target.value;
    applyMode();
  });
});
elements.levelSelect.addEventListener('change', (event) => {
  state.fixedLod = Number(event.target.value);
  applyMode();
});

elements.exportNormal.addEventListener('click', () => handleExport('normal'));
elements.exportRoughness.addEventListener('click', () => handleExport('roughness'));
elements.exportManifest.addEventListener('click', () => handleExport('manifest'));
elements.reimportNormal.addEventListener('change', handleReimport);
elements.reimportRoughness.addEventListener('change', handleReimport);

// Boot with the odd-width chart so the page is useful immediately, offline.
loadSurface(createTestChart(CHART_SIZE.width, CHART_SIZE.height), {
  kind: '内置奇数宽测试图',
  normalPng: 'testchart_normal.png',
  roughnessPng: 'testchart_roughness.png',
});
