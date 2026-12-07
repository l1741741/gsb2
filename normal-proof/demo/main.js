// 浏览器交互层：复用 src/ 下的同一套算法与软件光栅器，不引入任何依赖。
import { SAMPLES } from '../src/samples.js';
import { analyzeSmoothing, applyCornerNormalMode, NORMAL_WEIGHTED, NORMAL_EQUAL } from '../src/smoothing.js';
import { SoftwareRenderer, fitCamera, SHADE_CORNER, SHADE_FLAT } from '../src/raster.js';
import { drawOverlay, projectEdges, pickEdge } from '../src/overlay.js';
import { buildReport, formatReport, faceVectorInspection, edgeSideComparison } from '../src/report.js';
import { exportJSON, exportOBJ, importJSON } from '../src/io.js';
import { edgeKey } from '../src/mesh.js';
import { formatVec, normalize } from '../src/vec3.js';

const $ = (id) => document.getElementById(id);
const canvas = $('view');
const ctx = canvas.getContext('2d');

const state = {
  sampleName: 'creaseWall',
  mesh: null,
  analysis: null,
  weighting: NORMAL_WEIGHTED,
  selectedFace: -1,
  camera: null,
  lightYaw: 30,
  lightPitch: 45,
  segments: [],
  hardEdgeKeys: [],
  lastExport: null,
  reloaded: null, // 最近一次导出/读入的数据，供边两侧比对
};

const renderer = new SoftwareRenderer(canvas.width, canvas.height);

function lightDirFromAngles(yawDeg, pitchDeg) {
  const yaw = (yawDeg * Math.PI) / 180;
  const pitch = (pitchDeg * Math.PI) / 180;
  return normalize([
    Math.cos(pitch) * Math.sin(yaw),
    Math.sin(pitch),
    Math.cos(pitch) * Math.cos(yaw),
  ]);
}

function rebuildMesh({ keepCamera = false } = {}) {
  const built = SAMPLES[state.sampleName]();
  state.mesh = built.mesh;
  // 硬边登记保存在 UI 状态中，重建时重新登记。
  for (const key of state.hardEdgeKeys ?? []) {
    state.mesh.hardEdges.add(key);
  }
  const threshold = Number($('threshold').value);
  state.analysis = analyzeSmoothing(state.mesh, { thresholdDeg: threshold });
  applyCornerNormalMode(state.mesh, state.analysis, state.weighting);
  if (!keepCamera || !state.camera) {
    state.camera = fitCamera(state.mesh, canvas.width, canvas.height);
  }
  state.selectedFace = -1;
  render();
}

function render() {
  renderer.lightDir = lightDirFromAngles(state.lightYaw, state.lightPitch);
  renderer.shadeMode = $('shadeCorner').checked ? SHADE_CORNER : SHADE_FLAT;
  renderer.rasterize(state.mesh, state.camera);
  ctx.putImageData(renderer.buffer.image, 0, 0);
  state.segments = projectEdges(state.mesh, renderer, state.camera);
  drawOverlay(ctx, state.mesh, state.analysis, renderer, state.camera, {
    showFaceNormals: $('showFace').checked,
    showCornerNormals: $('showCorner').checked,
    showHardEdges: $('showHard').checked,
    showLight: true,
    selectedFace: state.selectedFace,
    arrowScale: arrowScaleForMesh(),
  });
  updatePanels();
}

function arrowScaleForMesh() {
  const p = state.mesh.positions;
  let span = 0;
  for (let i = 0; i < 3; i++) {
    const vals = p.map((q) => q[i]);
    span = Math.max(span, Math.max(...vals) - Math.min(...vals));
  }
  return Math.max(0.12, span * 0.18);
}

function updatePanels() {
  const s = state.analysis.stats;
  $('stats').innerHTML = [
    ['顶点/面', `${s.vertexCount} / ${s.faceCount}（退化 ${s.degenerateFaceCount}）`],
    ['平滑扇区', s.sectorCount],
    ['平滑边', s.smoothEdgeCount],
    ['超阈值断开', s.angleBreakCount],
    ['硬边断开', s.hardEdgeCount],
    ['三面共边断开', s.nonManifoldCount],
    ['边界边', s.boundaryCount],
    ['面积悬殊扇区', s.disparitySectorCount],
  ].map(([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`).join('');

  const report = buildReport(state.mesh, state.analysis);
  $('report').textContent = formatReport(report);

  populateEdgeSelect();
  renderHardList();
  renderWeightHint();
  renderInspection();
  renderEdgeComparison();
}

function renderWeightHint() {
  const flagged = state.analysis.sectors.filter((x) => x.disparity);
  if (!flagged.length) {
    $('weightHint').textContent = '当前网格没有面积比 ≥4× 的扇区，两种权重结果一致。';
    return;
  }
  $('weightHint').innerHTML =
    `检出 <b class="bad">${flagged.length}</b> 个面积悬殊扇区（如顶点 ${
      [...new Set(flagged.map((x) => x.vertex + 1))].join('、')
    }），切换复选框可对照明暗偏向。`;
}

function renderInspection() {
  const host = $('inspect');
  if (state.selectedFace < 0) {
    host.className = 'hint';
    host.textContent = '在画布上点击任意面，查看面法线与该面三个角点法线（含等权对照与亮度）。';
    return;
  }
  const light = renderer.lightDir;
  const info = faceVectorInspection(state.mesh, state.analysis, state.selectedFace, light);
  if (info.degenerate) {
    host.className = '';
    host.innerHTML = `<div class="inspect-block"><h3>面 #${info.originalIndex}
      <span class="pill warn">退化 · 法线记空</span></h3><div class="hint">${info.message}</div></div>`;
    return;
  }
  host.className = '';
  const row = (name, n, brightness, extra = '') => `
    <h3>${name} ${extra}</h3>
    <div class="vec">n = ${formatVec(n)}</div>
    <div class="hint">亮度 ${brightness === null ? '—' : brightness.toFixed(4)}</div>`;
  host.innerHTML = `
    <div class="inspect-block">${row(`面 #${info.originalIndex} 面法线（材质 ${info.material ?? '默认'}）`,
      info.faceNormal, info.faceBrightness)}</div>` +
    info.corners.map((c) => {
      const divergence = c.disparity ? '<span class="pill warn">面积悬殊</span>' : '';
      return `<div class="inspect-block">
        ${row(`角点：顶点 ${c.vertex}（扇区 #${c.sectorId}）`, c.normal, c.brightness, divergence)}
        <div class="vec muted" style="margin-top:4px">等权法线 ${formatVec(c.equalWeightNormal)}，
          等权亮度 ${c.equalWeightBrightness.toFixed(4)}；面积比 ${c.areaRatio.toFixed(2)}×</div>
      </div>`;
    }).join('');
}

function currentComparisonEdgeKey() {
  const select = $('edgeInput');
  if (!select.value) return null;
  const [a, b] = select.value.split(',').map(Number);
  return edgeKey(a, b);
}

function renderEdgeComparison() {
  const host = $('edgeCmp');
  const key = currentComparisonEdgeKey();
  if (!key) {
    host.className = 'hint';
    host.textContent = '选择一条两面共享边后显示两侧法线与亮度。';
    return;
  }
  const cmp = edgeSideComparison(state.mesh, state.analysis, key, renderer.lightDir);
  if (!cmp) {
    host.className = 'hint';
    host.textContent = '该边不是两面共享边（边界或三面共边），无法做两侧对照。';
    return;
  }
  const side = (label, sideInfo) => `
    <h3>${label} 面 #${sideInfo.face}</h3>` +
    sideInfo.corners.map((c) =>
      `<div class="vec">顶点 ${c.vertex}: ${formatVec(c.normal)}
        <span class="muted">亮度 ${c.brightness.toFixed(4)}</span></div>`).join('');
  const statusText = {
    smooth: ['平滑', ''],
    'break-angle': ['超阈值断开', 'pill warn'],
    'break-hard': ['硬边断开', 'pill hard'],
    'break-non-manifold': ['三面共边断开', 'pill warn'],
    boundary: ['边界', 'pill warn'],
  }[cmp.status] ?? [cmp.status, ''];
  host.className = '';
  host.innerHTML = `
    <div class="inspect-block">
      <h3>边 (${cmp.edge[0]},${cmp.edge[1]}) 夹角 ${cmp.angleDeg?.toFixed?.(2) ?? cmp.angleDeg}°
        <span class="pill ${statusText[1]}">${statusText[0]}</span></h3>
      ${side('A 侧', cmp.sideA)}
      <div style="height:6px"></div>
      ${side('B 侧', cmp.sideB)}
    </div>`;
}

function populateEdgeSelect() {
  const select = $('edgeInput');
  const previous = select.value;
  select.innerHTML = state.analysis.edges
    .slice()
    .sort((a, b) => a.a - b.a || a.b - b.b)
    .map((e) => `<option value="${e.a},${e.b}">(${e.a}, ${e.b}) · ${e.status}${
      e.topology === 'non-manifold' ? ' · 非流形' : ''
    }</option>`).join('');
  if (previous && [...select.options].some((o) => o.value === previous)) {
    select.value = previous;
  }
}

function renderHardList() {
  const keys = [...state.mesh.hardEdges];
  $('hardList').innerHTML = keys.length
    ? keys.map((k) => `<div><span class="pill hard">硬边</span> ${k}</div>`).join('')
    : '<span class="muted">暂无登记硬边</span>';
}

// ---------- 交互：相机轨道 ----------
let dragging = false;
let lastPointer = { x: 0, y: 0 };
canvas.addEventListener('pointerdown', (e) => {
  dragging = true;
  lastPointer = { x: e.offsetX, y: e.offsetY };
  canvas.setPointerCapture(e.pointerId);
});
canvas.addEventListener('pointermove', (e) => {
  if (!dragging) return;
  const dx = e.offsetX - lastPointer.x;
  const dy = e.offsetY - lastPointer.y;
  lastPointer = { x: e.offsetX, y: e.offsetY };
  state.camera.yawDeg += dx * 0.4;
  state.camera.pitchDeg = Math.max(-85, Math.min(85, state.camera.pitchDeg + dy * 0.4));
  render();
});
canvas.addEventListener('pointerup', () => { dragging = false; });
canvas.addEventListener('wheel', (e) => {
  e.preventDefault();
  state.camera.distance *= Math.exp(e.deltaY * 0.0012);
  render();
}, { passive: false });

// ---------- 交互：点面 / 点边 ----------
canvas.addEventListener('click', (e) => {
  const rect = canvas.getBoundingClientRect();
  const x = (e.offsetX / rect.width) * canvas.width;
  const y = (e.offsetY / rect.height) * canvas.height;
  if ($('edgePickMode').checked) {
    const seg = pickEdge(state.segments, x, y, 9);
    if (!seg) return;
    const key = seg.key;
    if (state.mesh.hardEdges.has(key)) state.mesh.hardEdges.delete(key);
    else state.mesh.hardEdges.add(key);
    state.hardEdgeKeys = [...state.mesh.hardEdges];
    const threshold = Number($('threshold').value);
    state.analysis = analyzeSmoothing(state.mesh, { thresholdDeg: threshold });
    applyCornerNormalMode(state.mesh, state.analysis, state.weighting);
    $('edgeInput').value = `${seg.a},${seg.b}`;
    render();
    return;
  }
  const faceIndex = renderer.buffer.pick(x, y);
  state.selectedFace = faceIndex;
  render();
});

// ---------- 控件绑定 ----------
$('sample').addEventListener('change', (e) => {
  state.sampleName = e.target.value;
  state.hardEdgeKeys = [];
  rebuildMesh();
});
$('threshold').addEventListener('input', () => {
  $('thresholdVal').textContent = `${$('threshold').value}°`;
  state.analysis = analyzeSmoothing(state.mesh, { thresholdDeg: Number($('threshold').value) });
  applyCornerNormalMode(state.mesh, state.analysis, state.weighting);
  render();
});
$('weightMode').addEventListener('change', (e) => {
  state.weighting = e.target.checked ? NORMAL_EQUAL : NORMAL_WEIGHTED;
  applyCornerNormalMode(state.mesh, state.analysis, state.weighting);
  render();
});
['lightYaw', 'lightPitch'].forEach((id) => {
  $(id).addEventListener('input', () => {
    state.lightYaw = Number($('lightYaw').value);
    state.lightPitch = Number($('lightPitch').value);
    $('lightYawVal').textContent = `${state.lightYaw}°`;
    $('lightPitchVal').textContent = `${state.lightPitch}°`;
    render();
  });
});
['showFace', 'showCorner', 'showHard', 'shadeCorner'].forEach((id) => {
  $(id).addEventListener('change', render);
});
$('edgeInput').addEventListener('change', renderEdgeComparison);
$('toggleHard').addEventListener('click', () => {
  const key = currentComparisonEdgeKey();
  if (!key) return;
  if (state.mesh.hardEdges.has(key)) state.mesh.hardEdges.delete(key);
  else state.mesh.hardEdges.add(key);
  state.hardEdgeKeys = [...state.mesh.hardEdges];
  state.analysis = analyzeSmoothing(state.mesh, { thresholdDeg: Number($('threshold').value) });
  applyCornerNormalMode(state.mesh, state.analysis, state.weighting);
  render();
});

// ---------- 导出 / 读入 ----------
function download(filename, text, mime = 'application/json') {
  const blob = new Blob([text], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

$('exportBtn').addEventListener('click', () => {
  const data = exportJSON(state.mesh, state.analysis, { weighting: state.weighting });
  state.lastExport = data;
  download(`${state.mesh.name}-proof.json`, JSON.stringify(data, null, 2));
  $('ioStatus').innerHTML = '<span class="ok">已导出 JSON（含角点法线、扇区、硬边与退化面空法线）。</span>';
});
$('exportObjBtn').addEventListener('click', () => {
  download(`${state.mesh.name}-proof.obj`, exportOBJ(state.mesh), 'text/plain');
});
$('reloadBtn').addEventListener('click', () => {
  if (!state.lastExport) {
    $('ioStatus').innerHTML = '<span class="bad">请先导出一次 JSON。</span>';
    return;
  }
  const result = importJSON(JSON.parse(JSON.stringify(state.lastExport)));
  state.reloaded = result;
  // 先留存导入的角点法线，再以相同阈值/硬边复算，逐角点比对（与 CLI reload 一致）。
  const importedNormals = result.mesh.faces.map((f) => (f.corners ?? []).map((c) => c.normal));
  const analysis = analyzeSmoothing(result.mesh, { thresholdDeg: state.analysis.thresholdDeg });
  let mismatch = 0;
  result.mesh.faces.forEach((face, fi) => {
    if (face.kind === 'degenerate') return;
    face.corners.forEach((c, slot) => {
      const a = c.normal;
      const b = importedNormals[fi][slot];
      const delta = Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
      if (delta > 1e-6) mismatch++;
    });
  });
  $('ioStatus').innerHTML =
    `<span class="ok">重新读入成功：</span>硬边 ${[...result.mesh.hardEdges].length} 条，` +
    `重算与导出角点法线不一致 <b class="${mismatch ? 'bad' : 'ok'}">${mismatch}</b> 个。` +
    `右侧边对照可直接选择登记的硬边查看两侧向量与亮度。`;
  // 把重载网格放回视图，阈值与硬边保持一致。
  state.mesh = result.mesh;
  state.analysis = analysis;
  applyCornerNormalMode(state.mesh, state.analysis, state.weighting);
  state.camera = fitCamera(state.mesh, canvas.width, canvas.height);
  render();
});
$('importFileBtn').addEventListener('click', () => $('importFile').click());
$('importFile').addEventListener('change', async (e) => {
  const file = e.target.files[0];
  if (!file) return;
  try {
    const data = JSON.parse(await file.text());
    const result = importJSON(data);
    state.sampleName = '__imported__';
    SAMPLES.__imported__ = () => ({ mesh: result.mesh });
    state.hardEdgeKeys = [...result.mesh.hardEdges];
    $('threshold').value = result.thresholdDeg ?? 30;
    $('thresholdVal').textContent = `${$('threshold').value}°`;
    state.mesh = result.mesh;
    state.analysis = analyzeSmoothing(state.mesh, { thresholdDeg: Number($('threshold').value) });
    applyCornerNormalMode(state.mesh, state.analysis, state.weighting);
    state.camera = fitCamera(state.mesh, canvas.width, canvas.height);
    $('ioStatus').innerHTML = `<span class="ok">已读入 ${file.name}</span>，警告 ${result.warnings.length} 条。`;
    render();
  } catch (err) {
    $('ioStatus').innerHTML = `<span class="bad">读入失败：${err.message}</span>`;
  }
});

// 初始化
rebuildMesh();
