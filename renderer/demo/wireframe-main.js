// Demo wiring for demo/wireframe.html.
//
// Everything that affects the drawing lives in src/wireframe/; this file only
// reads controls, keeps one camera state and repaints. The preview canvas and
// the SVG panel are fed the same `layout` object produced by one run of the
// pipeline.

import { createOrbitCamera, describeCamera } from '../src/wireframe/camera.js';
import { createStepBlock, createDrilledPlate } from '../src/wireframe/solids.js';
import { prepareMesh, meshBounds, centreMesh } from '../src/wireframe/mesh.js';
import { generateWireframe } from '../src/wireframe/index.js';
import { drawLayout } from '../src/wireframe/preview.js';
import { toSVG, filterLayout } from '../src/wireframe/svg.js';
import { parseMeshFile } from '../src/wireframe/mesh-io.js';
import { runSelfCheck, PARTIAL_OCCLUSION_SCENE } from '../src/wireframe/selfcheck.js';

const $ = (selector) => document.querySelector(selector);
const canvas = $('#scene');
const context = canvas.getContext('2d');
const svgView = $('#svg-view');
const viewport = $('#viewport');

const state = {
  modelKey: 'step',
  mesh: null,
  meshLabel: '阶梯块',
  azimuth: 35,
  elevation: 25,
  creaseAngleDeg: 20,
  showHidden: true,
  showTriangulation: false,
  layers: { silhouette: true, crease: true, triangulation: true },
  tab: 'preview',
  result: null,
  svg: '',
};

const BUILT_INS = {
  step: () => ({ mesh: createStepBlock(), label: '阶梯块', info: '阶梯轮廓 + 共面三角边' }),
  plate: () => ({ mesh: createDrilledPlate(), label: '带孔件', info: '方孔贯穿，孔壁前后遮挡' }),
  occlusion: () => ({ mesh: PARTIAL_OCCLUSION_SCENE, label: '遮挡测试', info: '横杆中段被台阶挡住' }),
};

function showError(message) {
  const box = $('#error');
  box.textContent = message;
  box.hidden = !message;
}

function setStatus(text, kind = '') {
  const badge = $('#status');
  badge.textContent = text;
  badge.className = `badge${kind ? ` ${kind}` : ''}`;
}

// Camera distance is derived from the model so arbitrary imports fit on screen.
function cameraFor(mesh) {
  const bounds = meshBounds(mesh);
  const radius = Math.max(bounds.diagonal / 2, 1e-6);
  return createOrbitCamera({
    azimuthDeg: state.azimuth,
    elevationDeg: state.elevation,
    distance: radius * 3.2 + 0.5,
    target: [0, 0, 0],
  });
}

function loadBuiltIn(key) {
  const built = BUILT_INS[key]();
  state.modelKey = key;
  // Orbit around the model's own centre, not the coordinate origin, so the
  // built-ins behave the same way as a centred imported mesh.
  state.mesh = centreMesh(built.mesh);
  state.meshLabel = built.label;
  $('#model-info').textContent = `${built.label} · ${state.mesh.triangles.length} 三角形 · ${built.info}`;
}

function renderSelfCheck() {
  const summary = runSelfCheck();
  const badge = $('#check-badge');
  badge.textContent = summary.passed ? '全部通过' : '有项目未通过';
  badge.className = `badge ${summary.passed ? 'ok' : 'bad'}`;
  const list = $('#check-list');
  list.replaceChildren();
  for (const entry of summary.results) {
    const row = document.createElement('div');
    row.className = 'item';
    const mark = document.createElement('span');
    mark.className = `mark ${entry.passed ? 'ok' : 'bad'}`;
    mark.textContent = entry.passed ? '✓' : '✗';
    const text = document.createElement('span');
    text.textContent = entry.title;
    const detail = document.createElement('span');
    detail.className = 'detail';
    detail.textContent = entry.detail;
    text.append(document.createElement('br'), detail);
    row.append(mark, text);
    list.append(row);
  }
}

// The single render path. Both tabs draw from `state.result.layout`, and the
// SVG is serialised from that same layout with the same visibility options.
function update({ rebuildSelfCheck = false } = {}) {
  if (!state.mesh) return;
  try {
    showError('');
    const camera = cameraFor(state.mesh);
    const result = generateWireframe(state.mesh, camera, {
      creaseAngleDeg: state.creaseAngleDeg,
      showTriangulation: state.showTriangulation,
      width: layoutSize().width,
      height: layoutSize().height,
      padding: 28,
    });
    state.result = result;
    // Layer toggles and the hidden-line switch are view-level filters. They
    // never rerun the visibility solve or the layout, so the frame is stable
    // and the export is a filtered view of the same drawing.
    const layout = filterLayout(result.layout, (segment) => (
      state.layers[segment.kind] !== false && (state.showHidden || !segment.hidden)
    ));
    state.layout = layout;
    state.svg = toSVG(layout, { showHidden: true });

    drawLayout(context, layout, {
      showHidden: true,
      devicePixelRatio: window.devicePixelRatio || 1,
    });

    if (state.tab === 'svg') {
      svgView.innerHTML = state.svg;
    }

    const described = describeCamera(camera);
    $('#camera-info').textContent =
      `方位 ${described.azimuthDeg}° · 仰角 ${described.elevationDeg}° · 正交`;
    const visible = layout.segments.filter((s) => !s.hidden).length;
    const hidden = layout.segments.filter((s) => s.hidden).length;
    const kinds = layout.segments.reduce((acc, s) => {
      if (!s.hidden) acc[s.kind] = (acc[s.kind] ?? 0) + 1;
      return acc;
    }, {});
    $('#stats').textContent =
      `可见 ${visible} 段 · 遮挡 ${hidden} 段 · 轮廓 ${kinds.silhouette ?? 0}`
      + ` · 折边 ${kinds.crease ?? 0} · 分割 ${kinds.triangulation ?? 0}`
      + ` · 拆分边 ${result.stats.splitEdges} · 退化边 ${result.stats.degenerateEdges}`;
    setStatus('已更新', 'ok');
  } catch (error) {
    showError(error.message);
    setStatus('渲染失败', 'bad');
  }
  if (rebuildSelfCheck) renderSelfCheck();
}

function layoutSize() {
  // clientWidth/Height exclude the viewport border, so the canvas fills the
  // content box without overflowing it.
  const width = Math.max(Math.round(viewport.clientWidth || viewport.getBoundingClientRect().width), 320);
  const height = Math.max(Math.round(viewport.clientHeight || viewport.getBoundingClientRect().height), 260);
  return { width, height };
}

function resizeCanvas() {
  const { width, height } = layoutSize();
  const ratio = window.devicePixelRatio || 1;
  canvas.width = Math.round(width * ratio);
  canvas.height = Math.round(height * ratio);
  canvas.style.width = `${width}px`;
  canvas.style.height = `${height}px`;
}

// ---- controls -------------------------------------------------------------

$('#model').addEventListener('change', (event) => {
  const key = event.target.value;
  loadBuiltIn(key);
  if (key === 'occlusion') {
    state.azimuth = 90;
    state.elevation = 0;
    $('#azimuth').value = '90';
    $('#azimuth-value').textContent = '90°';
    $('#elevation').value = '0';
    $('#elevation-value').textContent = '0°';
  }
  update();
});

$('#file').addEventListener('change', async (event) => {
  const file = event.target.files?.[0];
  if (!file) return;
  try {
    const isBinary = /\.stl$/i.test(file.name);
    const data = isBinary ? await file.arrayBuffer() : await file.text();
    let mesh = parseMeshFile(file.name, data);
    mesh = prepareMesh(mesh, { centre: true });
    const bounds = meshBounds(mesh);
    if (!(bounds.diagonal > 0)) throw new Error('模型尺寸为零，无法生成线框');
    state.mesh = mesh;
    state.meshLabel = file.name;
    state.modelKey = 'custom';
    $('#model-info').textContent = `${file.name} · ${mesh.triangles.length} 三角形 · 已焊接顶点、校正朝向`;
    update();
  } catch (error) {
    showError(`无法读取 ${file.name}：${error.message}`);
    setStatus('导入失败', 'bad');
  } finally {
    event.target.value = '';
  }
});

function bindRange(id, key, suffix = '°') {
  const input = $(`#${id}`);
  const output = $(`#${id}-value`);
  input.addEventListener('input', () => {
    state[key] = Number(input.value);
    output.textContent = `${input.value}${suffix}`;
    update();
  });
}
bindRange('azimuth', 'azimuth');
bindRange('elevation', 'elevation');
bindRange('crease', 'creaseAngleDeg');

$('#show-hidden').addEventListener('change', (event) => {
  state.showHidden = event.target.checked;
  update();
});
$('#show-triangulation').addEventListener('change', (event) => {
  state.showTriangulation = event.target.checked;
  update();
});
for (const layer of ['silhouette', 'crease', 'triangulation']) {
  $(`#layer-${layer}`).addEventListener('change', (event) => {
    state.layers[layer] = event.target.checked;
    update();
  });
}

const VIEWS = {
  front: [90, 0],
  top: [90, 89],
  iso: [35, 25],
  side: [0, 0],
};
for (const button of document.querySelectorAll('[data-view]')) {
  button.addEventListener('click', () => {
    const [azimuth, elevation] = VIEWS[button.dataset.view];
    state.azimuth = azimuth;
    state.elevation = elevation;
    $('#azimuth').value = String(azimuth);
    $('#azimuth-value').textContent = `${azimuth}°`;
    $('#elevation').value = String(elevation);
    $('#elevation-value').textContent = `${elevation}°`;
    update();
  });
}

// Drag to orbit: horizontal movement changes azimuth, vertical changes
// elevation. This only changes the camera; visibility is re-solved afterwards.
let drag = null;
canvas.addEventListener('pointerdown', (event) => {
  drag = { x: event.clientX, y: event.clientY, azimuth: state.azimuth, elevation: state.elevation };
  canvas.setPointerCapture(event.pointerId);
  canvas.classList.add('dragging');
});
canvas.addEventListener('pointermove', (event) => {
  if (!drag) return;
  const dx = event.clientX - drag.x;
  const dy = event.clientY - drag.y;
  const azimuth = Math.max(-180, Math.min(180, drag.azimuth + dx * 0.45));
  const elevation = Math.max(-89, Math.min(89, drag.elevation + dy * 0.3));
  state.azimuth = Math.round(azimuth);
  state.elevation = Math.round(elevation);
  $('#azimuth').value = String(state.azimuth);
  $('#azimuth-value').textContent = `${state.azimuth}°`;
  $('#elevation').value = String(state.elevation);
  $('#elevation-value').textContent = `${state.elevation}°`;
  update();
});
function endDrag(event) {
  if (!drag) return;
  drag = null;
  canvas.classList.remove('dragging');
  if (event?.pointerId !== undefined && canvas.hasPointerCapture(event.pointerId)) {
    canvas.releasePointerCapture(event.pointerId);
  }
}
canvas.addEventListener('pointerup', endDrag);
canvas.addEventListener('pointercancel', endDrag);

canvas.addEventListener('keydown', (event) => {
  const step = event.shiftKey ? 10 : 2;
  let handled = true;
  if (event.key === 'ArrowLeft') state.azimuth -= step;
  else if (event.key === 'ArrowRight') state.azimuth += step;
  else if (event.key === 'ArrowUp') state.elevation = Math.min(89, state.elevation + step);
  else if (event.key === 'ArrowDown') state.elevation = Math.max(-89, state.elevation - step);
  else handled = false;
  if (!handled) return;
  event.preventDefault();
  state.azimuth = Math.max(-180, Math.min(180, state.azimuth));
  $('#azimuth').value = String(state.azimuth);
  $('#azimuth-value').textContent = `${state.azimuth}°`;
  $('#elevation').value = String(state.elevation);
  $('#elevation-value').textContent = `${state.elevation}°`;
  update();
});
canvas.tabIndex = 0;

// ---- tabs -----------------------------------------------------------------

function setTab(tab) {
  state.tab = tab;
  $('#tab-preview').setAttribute('aria-selected', String(tab === 'preview'));
  $('#tab-svg').setAttribute('aria-selected', String(tab === 'svg'));
  svgView.hidden = tab !== 'svg';
  canvas.hidden = tab === 'svg';
  $('#hint').hidden = tab === 'svg';
  if (tab === 'svg') svgView.innerHTML = state.svg;
}
$('#tab-preview').addEventListener('click', () => setTab('preview'));
$('#tab-svg').addEventListener('click', () => setTab('svg'));

// ---- export ---------------------------------------------------------------

$('#export').addEventListener('click', () => {
  if (!state.svg) return;
  const blob = new Blob([state.svg], { type: 'image/svg+xml' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  const safeName = state.meshLabel.replace(/[^\w一-龥-]+/g, '-').replace(/^-|-$/g, '') || 'wireframe';
  link.href = url;
  link.download = `${safeName}-az${state.azimuth}-el${state.elevation}.svg`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
  setStatus('已导出 SVG', 'ok');
});

$('#copy').addEventListener('click', async () => {
  if (!state.svg) return;
  try {
    await navigator.clipboard.writeText(state.svg);
    setStatus('已复制 SVG', 'ok');
  } catch {
    setStatus('剪贴板不可用', 'bad');
  }
});

// ---- self-check -----------------------------------------------------------

$('#run-check').addEventListener('click', () => {
  renderSelfCheck();
  setStatus('自检完成', 'ok');
});

// ---- boot -----------------------------------------------------------------

const resizeObserver = new ResizeObserver(() => {
  resizeCanvas();
  update();
});
resizeObserver.observe(viewport);

loadBuiltIn('step');
resizeCanvas();
update();
renderSelfCheck();

// Keyboard focus: clicking or dragging the canvas should let the arrow keys
// work immediately, not only after a second click.
canvas.addEventListener('pointerdown', () => canvas.focus?.());

// Expose a tiny hook for the browser smoke test / debugging.
window.__wireframeDemo = {
  state,
  getSvg: () => state.svg,
  getLayout: () => state.layout,
  setView: (azimuth, elevation) => {
    state.azimuth = azimuth;
    state.elevation = elevation;
    $('#azimuth').value = String(azimuth);
    $('#azimuth-value').textContent = `${azimuth}°`;
    $('#elevation').value = String(elevation);
    $('#elevation-value').textContent = `${elevation}°`;
    update();
  },
  setModel: (key) => {
    $('#model').value = key;
    loadBuiltIn(key);
    update();
  },
};
