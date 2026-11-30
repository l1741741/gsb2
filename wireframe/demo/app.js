// Browser demo glue. All geometry, visibility and serialization lives in ../src;
// this file only wires DOM controls to computeView()/paintCanvas()/buildSVG().

import { OrthoCamera } from '../src/camera.js';
import { buildMeshFromPolygons } from '../src/mesh.js';
import { buildBox, buildHoledBlock, buildSteppedBlock } from '../src/models.js';
import { parseOBJ } from '../src/obj.js';
import { buildSVG, paintCanvas } from '../src/painters.js';
import { runSelfTest } from '../src/selftest.js';
import { computeView } from '../src/view.js';

const canvas = document.querySelector('#canvas');
const ctx = canvas.getContext('2d');

const state = {
  mesh: buildSteppedBlock(),
  azimuth: -Math.PI / 4,
  elevation: Math.PI / 6,
  showKinds: new Set(['outline', 'crease', 'smooth', 'flat']),
  showHidden: true,
  suppressedKeys: new Set(),
  view: null,
};

const KIND_LABELS = {
  outline: '轮廓/边界',
  crease: '折边',
  smooth: '平滑',
  flat: '三角分割',
};

const PRESETS = {
  front: { azimuth: 0, elevation: 0 },
  top: { azimuth: 0, elevation: Math.PI / 2 - 0.02 },
  right: { azimuth: Math.PI / 2, elevation: 0 },
  iso: { azimuth: -Math.PI / 4, elevation: Math.PI / 6 },
};

function recompute() {
  const camera = new OrthoCamera();
  camera.setAngles(state.azimuth, state.elevation);
  state.view = computeView(state.mesh, {
    camera,
    viewport: { width: canvas.width, height: canvas.height },
    showKinds: state.showKinds,
    suppressedKeys: state.suppressedKeys,
  });
  paint();
  renderEdgeList();
  syncAngleReadouts();
}

function paint() {
  paintCanvas(ctx, state.view, { showHidden: state.showHidden });
}

function syncAngleReadouts() {
  const deg = (rad) => `${Math.round((rad * 180) / Math.PI)}°`;
  document.querySelector('#azimuth-value').textContent = deg(state.azimuth);
  document.querySelector('#elevation-value').textContent = deg(state.elevation);
  document.querySelector('#azimuth').value = state.azimuth;
  document.querySelector('#elevation').value = state.elevation;
}

function renderEdgeList() {
  const list = document.querySelector('#edge-list');
  list.innerHTML = '';
  const { edges } = state.view;
  const hiddenCount = edges.filter((e) => !e.hasVisible).length;
  const partialCount = edges.filter((e) => e.hasVisible && e.hasHidden).length;
  document.querySelector('#edge-summary').textContent =
    `共 ${edges.length} 条，分段遮挡 ${partialCount} 条，全隐藏 ${hiddenCount} 条`;

  const ordered = [...edges].sort((a, b) => {
    const rank = { outline: 0, crease: 1, smooth: 2, flat: 3 };
    return rank[a.kind] - rank[b.kind] || a.key - b.key;
  });

  for (const edge of ordered) {
    const row = document.createElement('div');
    row.className = 'edge-row';
    if (state.suppressedKeys.has(edge.key)) row.classList.add('suppressed');

    const tag = document.createElement('span');
    tag.className = `kind-tag ${edge.kind}`;
    tag.textContent = KIND_LABELS[edge.kind];

    const label = document.createElement('span');
    const verdict = edge.hasVisible && edge.hasHidden
      ? '部分遮挡'
      : edge.hasVisible
        ? '可见'
        : '全遮挡';
    label.textContent = `#${edge.key} · ${edge.segments.length} 段 · ${verdict}`;

    const toggle = document.createElement('button');
    toggle.type = 'button';
    toggle.textContent = state.suppressedKeys.has(edge.key) ? '恢复' : '隐藏';
    toggle.addEventListener('click', () => {
      if (state.suppressedKeys.has(edge.key)) state.suppressedKeys.delete(edge.key);
      else state.suppressedKeys.add(edge.key);
      recompute();
    });

    row.append(tag, label, toggle);
    list.append(row);
  }
}

function describeMesh(mesh) {
  const counts = { outline: 0, crease: 0, smooth: 0, flat: 0 };
  for (const edge of mesh.edges) counts[edge.kind]++;
  return (
    `${mesh.name ?? 'mesh'}：${mesh.positions.length / 3} 顶点 / ${mesh.faces.length} 三角面 / ` +
    `${mesh.edges.length} 边（轮廓 ${counts.outline}，折边 ${counts.crease}，` +
    `平滑 ${counts.smooth}，共面分割 ${counts.flat}）`
  );
}

function setMesh(mesh) {
  state.mesh = mesh;
  state.suppressedKeys = new Set();
  document.querySelector('#model-info').textContent = describeMesh(mesh);
  recompute();
}

// ---- model selection & OBJ import -----------------------------------------

document.querySelector('#model-select').addEventListener('change', (event) => {
  const value = event.target.value;
  if (value === 'stepped') setMesh(buildSteppedBlock());
  else if (value === 'holed') setMesh(buildHoledBlock());
  else setMesh(buildBox());
});

document.querySelector('#obj-file').addEventListener('change', async (event) => {
  const file = event.target.files?.[0];
  if (!file) return;
  try {
    const text = await file.text();
    const { positions, polygons } = parseOBJ(text);
    const mesh = buildMeshFromPolygons(positions, polygons);
    mesh.name = file.name.replace(/\.obj$/i, '');
    setMesh(mesh);
  } catch (error) {
    document.querySelector('#model-info').textContent = `OBJ 导入失败：${error.message}`;
  } finally {
    event.target.value = '';
  }
});

// ---- camera controls -------------------------------------------------------

const angleInput = (id, key) => {
  document.querySelector(id).addEventListener('input', (event) => {
    state[key] = Number(event.target.value);
    recompute();
  });
};
angleInput('#azimuth', 'azimuth');
angleInput('#elevation', 'elevation');

document.querySelectorAll('[data-preset]').forEach((button) => {
  button.addEventListener('click', () => {
    const preset = PRESETS[button.dataset.preset];
    state.azimuth = preset.azimuth;
    state.elevation = preset.elevation;
    recompute();
  });
});

// Drag to rotate: horizontal movement drives azimuth, vertical drives elevation.
let dragging = null;
canvas.addEventListener('pointerdown', (event) => {
  dragging = { x: event.clientX, y: event.clientY, azimuth: state.azimuth, elevation: state.elevation };
  canvas.classList.add('dragging');
  canvas.setPointerCapture(event.pointerId);
});
canvas.addEventListener('pointermove', (event) => {
  if (!dragging) return;
  const dx = event.clientX - dragging.x;
  const dy = event.clientY - dragging.y;
  state.azimuth = dragging.azimuth + dx * 0.01;
  state.elevation = Math.max(-1.55, Math.min(1.55, dragging.elevation - dy * 0.01));
  recompute();
});
const endDrag = (event) => {
  if (!dragging) return;
  dragging = null;
  canvas.classList.remove('dragging');
  try { canvas.releasePointerCapture(event.pointerId); } catch { /* already released */ }
};
canvas.addEventListener('pointerup', endDrag);
canvas.addEventListener('pointercancel', endDrag);

// ---- edge kind & hidden toggles -------------------------------------------

document.querySelectorAll('input[data-kind]').forEach((checkbox) => {
  checkbox.addEventListener('change', () => {
    const kind = checkbox.dataset.kind;
    if (checkbox.checked) state.showKinds.add(kind);
    else state.showKinds.delete(kind);
    recompute();
  });
});

document.querySelector('#show-hidden').addEventListener('change', (event) => {
  state.showHidden = event.target.checked;
  paint(); // visibility computation is unchanged; only the painter switches
});

// ---- SVG export ------------------------------------------------------------

document.querySelector('#export-svg').addEventListener('click', () => {
  const svg = buildSVG(state.view, { showHidden: state.showHidden });
  const blob = new Blob([svg], { type: 'image/svg+xml;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = `${state.mesh.name ?? 'wireframe'}.svg`;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
});

// ---- in-page self-test -----------------------------------------------------

document.querySelector('#run-selftest').addEventListener('click', () => {
  const report = runSelfTest();
  const panel = document.querySelector('#selftest');
  panel.classList.remove('hidden');
  panel.innerHTML = '';
  const summary = document.createElement('div');
  summary.className = 'summary';
  summary.textContent = `自检结果：${report.passed} 通过 / ${report.failed} 失败`;
  panel.append(summary);
  for (const result of report.results) {
    const item = document.createElement('div');
    item.className = `item ${result.ok ? 'ok' : 'bad'}`;
    item.textContent = `${result.ok ? '✔' : '✘'} ${result.name} —— ${result.detail}`;
    panel.append(item);
  }
});

setMesh(state.mesh);
