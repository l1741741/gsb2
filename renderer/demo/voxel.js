// Browser demo wiring for the voxel shell preview.
//
// Everything geometric lives in ../src/voxel/*; this file only owns DOM,
// pointer input and the readouts.

import { buildGrid } from '../src/voxel/grid.js';
import { buildMesh } from '../src/voxel/mesh.js';
import { exportOBJ, importOBJ } from '../src/voxel/obj.js';
import { makeCamera, pickQuad } from '../src/voxel/camera.js';
import { drawQuads } from '../src/voxel/render.js';

const PALETTE = [
  '#d46a4f', '#4f8fc0', '#7fb069', '#d7b049', '#9a7cc0',
  '#5fb7a8', '#d98bb0', '#8c8f9e', '#b5c26b', '#c97f4f',
];

const element = (id) => document.getElementById(id);
const canvas = element('view');
const context = canvas.getContext('2d');

const state = {
  grid: null,
  mesh: null,
  rawEntries: [],
  mergedEntries: [],
  camera: makeCamera({ distance: 18, yaw: 0.7, pitch: 0.45 }),
  mode: 'merged',
  cullBackFaces: true,
  keepCavityWalls: true,
  showEdges: false,
  filter: new Set(),
  colors: {},
  picked: null,
  dragging: null,
};

const SAMPLE_FILES = {
  'two-tone-hole': 'samples/two-tone-hole.txt',
  'sealed-cavity': 'samples/sealed-cavity.txt',
  'chunked-wall': 'samples/chunked-wall.txt',
  'corner-gap': 'samples/corner-gap.txt',
  'duplicates': 'samples/duplicates.txt',
};

async function loadSample(name) {
  const file = SAMPLE_FILES[name];
  const response = await fetch(file);
  element('source').value = await response.text();
  sampleSelect.value = name;
  sampleCopy.value = name;
  // Show the new geometry from the default orbit.
  cameraFitted = false;
  rebuild();
}

function assignColors(grid) {
  state.colors = {};
  grid.materials.forEach((material, index) => {
    state.colors[material] = PALETTE[index % PALETTE.length];
  });
}

function rebuild() {
  const text = element('source').value;
  try {
    state.grid = buildGrid(text);
  } catch (error) {
    showError(error.message);
    return;
  }
  assignColors(state.grid);
  // fitCamera needs the new bounds before the first draw.
  fitCamera();
  rebuildMesh();
  buildFilterUi();
}

function rebuildMesh() {
  if (!state.grid) return;
  state.mesh = buildMesh(state.grid, { keepCavityWalls: state.keepCavityWalls });
  state.picked = null;
  updateStats();
  render();
}

function activeQuads() {
  if (!state.mesh) return [];
  // Raw faces now carry du/dv/cellCount too, so both modes share rendering.
  return state.mode === 'merged' ? state.mesh.quads : state.mesh.faces;
}

let cameraFitted = false;

function fitCamera(force = false) {
  const { bounds } = state.grid;
  if (bounds.empty) return;
  // Auto-fit the first load, then leave the user's orbit alone.
  if (cameraFitted && !force) return;
  cameraFitted = true;
  const center = [
    (bounds.min[0] + bounds.max[0] + 1) / 2,
    (bounds.min[1] + bounds.max[1] + 1) / 2,
    (bounds.min[2] + bounds.max[2] + 1) / 2,
  ];
  const radius = Math.max(bounds.size[0], bounds.size[1], bounds.size[2]);
  state.camera = makeCamera({
    target: center,
    distance: radius * 2.6 + 4,
    yaw: state.camera.yaw,
    pitch: state.camera.pitch,
  });
}

function render() {
  const stage = element('stage');
  const width = Math.max(1, Math.round(stage.clientWidth));
  const height = Math.max(1, Math.round(stage.clientHeight));
  if (canvas.width !== width || canvas.height !== height) {
    canvas.width = width;
    canvas.height = height;
  }
  const viewport = { width, height };
  // Recompute the projection every draw; the camera may have been fitted after
  // the last render (e.g. sample changes with auto-fit disabled).
  const quads = activeQuads();
  const entries = drawQuads(context, quads, state.camera, viewport, {
    cullBackFaces: state.cullBackFaces,
    colors: state.colors,
    filter: state.filter.size > 0 ? state.filter : null,
    showEdges: state.showEdges,
    highlightVoxels: state.picked ? selectedVoxels(state.picked) : [],
  });
  if (state.mode === 'merged') state.mergedEntries = entries;
  else state.rawEntries = entries;
  reportReadout();
}

function selectedVoxels(entry) {
  return entry.quad.voxels ?? [entry.quad.voxel];
}

function reportReadout() {
  if (!state.mesh) return;
  const { stats } = state.mesh;
  element('readout-mode').textContent = state.mode === 'merged' ? '合并后' : '原始面';
  const shown = state.mode === 'merged' ? stats.totalFaces : state.mesh.faces.length;
  element('readout-faces').textContent = `面数 ${shown}`;
  element('readout-area').textContent = `面积 ${stats.totalArea}`;
  element('readout-picked').innerHTML = state.picked
    ? `选中：${state.picked.quad.material} · ${state.mode === 'merged' ? '合并面' : '小面'} · ${selectedVoxels(state.picked).length} 个体素`
    : '未选中面';
}

function updateStats() {
  const { stats, faces } = state.mesh;
  const body = element('stats');
  body.innerHTML = '';
  for (const material of stats.materials) {
    const row = document.createElement('tr');
    row.innerHTML = `
      <td><span class="swatch" style="display:inline-block;background:${state.colors[material.material]}"></span> ${material.material}</td>
      <td class="num">${material.area}</td>
      <td class="num">${material.faceCount}</td>
      <td>${formatBox(material.min, material.max)}</td>`;
    body.appendChild(row);
  }
  const diagnostics = state.grid.diagnostics;
  const parts = [
    `体素 ${diagnostics.solidCount}`,
    `原始面 ${faces.length}`,
    `合并面 ${stats.totalFaces}`,
    `重复 ${diagnostics.duplicateCount}`,
    `冲突 ${diagnostics.conflictCount}`,
  ];
  element('diagnostics').textContent = parts.join(' · ');
  element('diagnostics').className = `note ${diagnostics.conflictCount ? 'warn' : 'ok'}`;
}

function formatBox(min, max) {
  return `[${min.join(',')}]–[${max.join(',')}]`;
}

function buildFilterUi() {
  const container = element('filters');
  // Keep the current filter selection across re-parses when the material still
  // exists; the filter set holds the hidden materials.
  const hidden = state.filter;
  container.innerHTML = '';
  const diagnostics = state.grid.diagnostics;
  for (const material of state.grid.materials) {
    const label = document.createElement('label');
    label.className = 'filter-row';
    const box = document.createElement('input');
    box.type = 'checkbox';
    box.checked = !hidden.has(material);
    const conflict = diagnostics.conflicts.some((c) => c.materials.includes(material));
    box.addEventListener('change', () => {
      if (box.checked) hidden.delete(material);
      else hidden.add(material);
      render();
    });
    const swatch = document.createElement('span');
    swatch.className = 'swatch';
    swatch.style.background = state.colors[material];
    label.append(box, swatch, document.createTextNode(material + (conflict ? '（冲突）' : '')));
    container.appendChild(label);
  }
}

function showError(message) {
  element('diagnostics').textContent = message;
  element('readout-picked').textContent = '输入解析失败';
  element('diagnostics').className = 'note bad';
}

// ---- pointer interaction -------------------------------------------------

function pointerPos(event) {
  const rect = canvas.getBoundingClientRect();
  return { x: event.clientX - rect.left, y: event.clientY - rect.top };
}

canvas.addEventListener('pointerdown', (event) => {
  canvas.setPointerCapture(event.pointerId);
  state.dragging = { pos: pointerPos(event), moved: false };
});

canvas.addEventListener('pointermove', (event) => {
  if (!state.dragging) return;
  const pos = pointerPos(event);
  const dx = pos.x - state.dragging.pos.x;
  const dy = pos.y - state.dragging.pos.y;
  if (Math.abs(dx) + Math.abs(dy) > 3) state.dragging.moved = true;
  state.camera = {
    ...state.camera,
    yaw: state.camera.yaw - dx * 0.008,
    pitch: Math.max(-1.45, Math.min(1.45, state.camera.pitch + dy * 0.008)),
  };
  state.camera = makeCamera({
    target: state.camera.target,
    distance: state.camera.distance,
    yaw: state.camera.yaw,
    pitch: state.camera.pitch,
  });
  state.dragging.pos = pos;
  render();
});

canvas.addEventListener('pointerup', (event) => {
  if (state.dragging && !state.dragging.moved) {
    const pos = pointerPos(event);
    pickAt(pos);
  }
  state.dragging = null;
});

canvas.addEventListener('wheel', (event) => {
  event.preventDefault();
  state.camera = makeCamera({
    target: state.camera.target,
    distance: Math.max(2, Math.min(120, state.camera.distance * (1 + Math.sign(event.deltaY) * 0.12))),
    yaw: state.camera.yaw,
    pitch: state.camera.pitch,
  });
  render();
}, { passive: false });

function pickAt(point) {
  const entries = state.mode === 'merged' ? state.mergedEntries : state.rawEntries;
  const hit = pickQuad(entries, point);
  state.picked = hit;
  if (hit) {
    const voxels = selectedVoxels(hit);
    const boxes = voxels.map((v) => v.x + ',' + v.y + ',' + v.z);
    element('readout-picked').textContent = `选中 ${hit.quad.material} @ ${boxes.slice(0, 4).join(' ')}${boxes.length > 4 ? ' …' : ''}`;
  }
  render();
}

// ---- controls ------------------------------------------------------------

function setPressed(id, value) {
  element(id).setAttribute('aria-pressed', value ? 'true' : 'false');
}

element('mode-raw').addEventListener('click', () => {
  state.mode = 'raw';
  setPressed('mode-raw', true);
  setPressed('mode-merged', false);
  state.picked = null;
  render();
});
element('mode-merged').addEventListener('click', () => {
  state.mode = 'merged';
  setPressed('mode-raw', false);
  setPressed('mode-merged', true);
  state.picked = null;
  render();
});

function toggleCull() {
  state.cullBackFaces = !state.cullBackFaces;
  element('opt-cull').checked = state.cullBackFaces;
  setPressed('cull', state.cullBackFaces);
  render();
}
element('cull').addEventListener('click', toggleCull);
element('opt-cull').addEventListener('change', toggleCull);

function toggleCavity() {
  state.keepCavityWalls = !state.keepCavityWalls;
  element('opt-cavity').checked = state.keepCavityWalls;
  setPressed('cavity', state.keepCavityWalls);
  rebuildMesh();
}
element('cavity').addEventListener('click', toggleCavity);
element('opt-cavity').addEventListener('change', toggleCavity);

element('opt-edges').addEventListener('change', (event) => {
  state.showEdges = event.target.checked;
  render();
});

element('apply').addEventListener('click', () => {
  cameraFitted = false;
  rebuild();
});

function resetView() {
  cameraFitted = false;
  fitCamera(true);
  render();
}
element('reset-view').addEventListener('click', resetView);

const sampleSelect = element('sample');
const sampleCopy = element('sample-copy');
for (const [value, label] of [['two-tone-hole', '双色墙 + 通孔'], ['sealed-cavity', '封闭空腔'], ['chunked-wall', '跨分块直墙'], ['corner-gap', '角接不通的空腔'], ['duplicates', '重复 / 冲突记录']]) {
  for (const select of [sampleSelect, sampleCopy]) {
    const option = document.createElement('option');
    option.value = value;
    option.textContent = label;
    select.appendChild(option);
  }
}
for (const select of [sampleSelect, sampleCopy]) {
  select.addEventListener('change', (event) => {
    sampleSelect.value = event.target.value;
    sampleCopy.value = event.target.value;
    loadSample(event.target.value);
  });
}

// ---- export / import ----------------------------------------------------

function download(name, text, type) {
  const blob = new Blob([text], { type });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  link.click();
  URL.revokeObjectURL(url);
}

function currentBundle() {
  const quads = state.mesh.quads;
  return exportOBJ(quads, { colors: state.colors, mtlName: 'voxel-shell.mtl' });
}

element('download-obj').addEventListener('click', () => {
  if (!state.mesh) return;
  download('voxel-shell.obj', currentBundle().obj, 'text/plain');
});
element('download-mtl').addEventListener('click', () => {
  if (!state.mesh) return;
  download('voxel-shell.mtl', currentBundle().mtl, 'text/plain');
});

const loaded = { obj: null, mtl: null };

async function readFile(input) {
  const file = input.files?.[0];
  return file ? file.text() : null;
}

async function verifyImport() {
  if (!loaded.obj) return;
  try {
    const result = importOBJ(loaded.obj, loaded.mtl ?? '');
    const expected = state.mesh.stats.materials;
    const rows = result.groups.map((group) => {
      const match = expected.find((entry) => `mat_${entry.material}` === group.token);
      const same = match && Math.abs(match.area - group.area) < 1e-6 && match.faceCount === group.faceCount;
      return `${group.token}: 面积 ${group.area}, 面数 ${group.faceCount} ${same ? '✓' : '✗'}`;
    });
    const areaMatch = Math.abs(result.totals.area - state.mesh.stats.totalArea) < 1e-6;
    element('import-check').innerHTML = rows.join('<br>')
      + `<br>总面积 ${result.totals.area} / 预览 ${state.mesh.stats.totalArea} ${areaMatch ? '<span class="ok">一致</span>' : '<span class="bad">不一致</span>'}`;
    element('import-check').className = 'note';
  } catch (error) {
    element('import-check').textContent = error.message;
    element('import-check').className = 'note bad';
  }
}

element('file-obj').addEventListener('change', async (event) => {
  loaded.obj = await readFile(event.target);
  await verifyImport();
});
element('file-mtl').addEventListener('change', async (event) => {
  loaded.mtl = await readFile(event.target);
  await verifyImport();
});

// ---- boot ---------------------------------------------------------------

loadSample('two-tone-hole').then(() => {
  render();
});
window.addEventListener('resize', render);
// Expose a small handle for manual browser-console inspection.
window.voxelPreview = { state, rebuild, render, loadSample };
