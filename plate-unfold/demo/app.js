// Demo application: load a local OBJ, analyse it, show the 3D model and the
// selected plate's unfolded face, and export the same analysis as SVG / CSV /
// JSON. All computation stays in the page; nothing is uploaded.

import { analyze } from '../src/analyze.js';
import { dimensionTableCsv, plateToSvg, reportJson, svgFileName } from '../src/exporters.js';
import { sampleObjText } from '../src/sample.js';
import {
  createViewState,
  drawModelView,
  drawPlateView,
  hitTestPlate,
  plateListLabel,
  preparePlateGeometry,
  selectPlate,
} from '../src/viewmodel.js';

const elements = {
  file: document.querySelector('#file'),
  loadSample: document.querySelector('#load-sample'),
  tolerance: document.querySelector('#tolerance'),
  angle: document.querySelector('#angle'),
  units: document.querySelector('#units'),
  unitsInline: document.querySelector('#units-inline'),
  up: document.querySelector('#up'),
  apply: document.querySelector('#apply'),
  status: document.querySelector('#input-status'),
  plateList: document.querySelector('#plate-list'),
  exportSvg: document.querySelector('#export-svg'),
  exportCsv: document.querySelector('#export-csv'),
  exportJson: document.querySelector('#export-json'),
  modelView: document.querySelector('#model-view'),
  plateView: document.querySelector('#plate-view'),
  directionBody: document.querySelector('#direction-body'),
  reportBody: document.querySelector('#report-body'),
  modelHint: document.querySelector('#model-hint'),
  toggleTri: document.querySelector('#toggle-tri'),
  toggleDir: document.querySelector('#toggle-dir'),
};

const modelContext = elements.modelView.getContext('2d');
const plateContext = elements.plateView.getContext('2d');

let current = null; // { analysis, view, sourceName }
let sourceText = '';
let sourceName = 'model';

function setStatus(message, kind = '') {
  elements.status.textContent = message;
  elements.status.className = `status ${kind}`.trim();
}

function readOptions() {
  const tolerance = Number(elements.tolerance.value);
  const angleToleranceDeg = Number(elements.angle.value);
  const units = elements.units.value.trim() || 'mm';
  const upText = elements.up.value.trim();
  const up = upText.split(',').map((value) => Number(value.trim()));
  if (!Number.isFinite(tolerance) || tolerance < 0) throw new Error('间距容差必须是非负数字');
  if (!Number.isFinite(angleToleranceDeg) || angleToleranceDeg <= 0 || angleToleranceDeg >= 180) throw new Error('共面角容差必须在 0 与 180 度之间');
  if (up.length !== 3 || up.some((value) => !Number.isFinite(value)) || up.every((value) => value === 0)) {
    throw new Error('参考上方向需为 3 个非零数字，例如 0, 1, 0');
  }
  return { tolerance, angleToleranceDeg, units, referenceUp: up, name: sourceName };
}

function runAnalysis() {
  if (!sourceText) {
    setStatus('请先选择 OBJ 文件或载入示例小模型。');
    return;
  }
  try {
    const options = readOptions();
    const analysis = analyze(sourceText, options);
    const previousSelection = current?.view?.selectedPlateId ?? null;
    const view = createViewState(analysis, {
      selectedPlateId: analysis.plates.some((plate) => plate.id === previousSelection) ? previousSelection : null,
    });
    preparePlateGeometry(view);
    current = { analysis, view, sourceName };
    elements.unitsInline.textContent = options.units;
    renderAll();
    setStatus(
      `已分析 ${analysis.report.inputStats.rawFaceCount} 个面 → ${analysis.plates.length} 块板；`
      + `${analysis.report.issues.length} 条检测报告。`,
      'ok',
    );
  } catch (error) {
    setStatus(`分析失败：${error.message}`, 'error');
    current = null;
    renderAll();
  }
}

function renderAll() {
  renderPlateList();
  renderModelView();
  renderPlateView();
  renderDirection();
  renderReport();
  const hasPlates = Boolean(current && current.analysis.plates.length > 0);
  for (const button of [elements.exportSvg, elements.exportCsv, elements.exportJson]) {
    button.disabled = !hasPlates;
  }
  if (!hasPlates) elements.modelHint.textContent = '拖动旋转 · 滚轮缩放 · 单击板面选择';
}

function renderPlateList() {
  elements.plateList.replaceChildren();
  if (!current) return;
  for (const plate of current.analysis.plates) {
    const item = document.createElement('button');
    item.type = 'button';
    item.className = 'plate-item';
    item.dataset.plateId = plate.id;
    item.setAttribute('aria-pressed', String(plate.id === current.view.selectedPlateId));
    const id = document.createElement('span');
    id.className = 'plate-id';
    id.textContent = plate.id;
    const meta = document.createElement('span');
    meta.className = 'plate-meta';
    meta.textContent = plateListLabel(plate);
    item.append(id, meta);
    if (plate.frame.fallbackUsed) {
      const flag = document.createElement('span');
      flag.className = 'plate-flag';
      flag.textContent = '参考上方向与板面平行，已用替代方向';
      item.append(flag);
    }
    item.addEventListener('click', () => {
      selectPlate(current.view, plate.id);
      renderAll();
    });
    elements.plateList.append(item);
  }
}

function renderModelView() {
  if (!current) {
    modelContext.clearRect(0, 0, elements.modelView.width, elements.modelView.height);
    return;
  }
  current.view.viewport = { width: elements.modelView.width, height: elements.modelView.height };
  drawModelView(modelContext, current.view);
}

function renderPlateView() {
  const plate = selectedPlate();
  drawPlateView(plateContext, plate, {
    width: elements.plateView.width,
    height: elements.plateView.height,
  });
}

function selectedPlate() {
  if (!current) return null;
  return current.analysis.plates.find((plate) => plate.id === current.view.selectedPlateId) ?? null;
}

function renderDirection() {
  elements.directionBody.replaceChildren();
  if (!current) {
    elements.directionBody.innerHTML = '<p class="empty">载入模型后显示参考方向与各板朝向。</p>';
    return;
  }
  const { analysis } = current;
  const grid = document.createElement('div');
  grid.className = 'dir-grid';
  const referenceCard = document.createElement('div');
  referenceCard.className = 'dir-card';
  referenceCard.innerHTML = `<strong>参考上方向</strong><dl>
    <dt>世界方向</dt><dd>${formatVec(analysis.report.referenceUp)}</dd>
    <dt>单位</dt><dd>${escapeHtml(analysis.report.units)}</dd>
    <dt>说明</dt><dd>展开面中 “up” 轴为参考方向在板面上的投影</dd>
  </dl>`;
  grid.append(referenceCard);

  for (const plate of analysis.plates) {
    const card = document.createElement('div');
    card.className = `dir-card${plate.frame.fallbackUsed ? ' warning' : ''}`;
    card.innerHTML = `<strong>${plate.id}${plate.frame.fallbackUsed ? ' · 替代方向' : ''}</strong>
      <dl>
        <dt>板面 up</dt><dd>${formatVec(plate.frame.upAxis)}</dd>
        <dt>法向</dt><dd>${formatVec(plate.frame.normal)}</dd>
        ${plate.frame.fallbackUsed ? `<dt>替代原因</dt><dd>参考方向与法向平行；替代方向 ${formatVec(plate.frame.fallbackDirection)}</dd>` : ''}
        <dt>导出方向</dt><dd>${escapeHtml(exportDirectionLabel(plate))}</dd>
      </dl>`;
    grid.append(card);
  }
  elements.directionBody.append(grid);
}

function exportDirectionLabel(plate) {
  const up = formatVec(plate.frame.upAxis);
  return plate.frame.fallbackUsed ? `up=${up}（替代方向）` : `up=${up}`;
}

function renderReport() {
  elements.reportBody.replaceChildren();
  if (!current) {
    elements.reportBody.innerHTML = '<p class="empty">载入模型后显示重复面、非流形边与跳过板件的处理结果。</p>';
    return;
  }
  const { analysis } = current;
  const stats = analysis.report.inputStats;
  const summary = document.createElement('p');
  summary.className = 'status';
  summary.textContent = `原始面 ${stats.rawFaceCount} · 可用三角片 ${stats.activeTriangleCount} · 焊后顶点 ${stats.weldedVertexCount} · 板件 ${stats.plateCount} · 跳过面 ${stats.zeroAreaFaceCount + (stats.duplicateFaceCount ?? 0)}`;
  elements.reportBody.append(summary);

  const table = document.createElement('table');
  const head = table.insertRow();
  for (const label of ['类型', '原始面号', '处理结果']) {
    const cell = document.createElement('th');
    cell.textContent = label;
    head.append(cell);
  }
  for (const issue of analysis.report.issues) {
    const row = table.insertRow();
    const typeCell = row.insertCell();
    typeCell.append(issueTag(issue.type));
    const faceCell = row.insertCell();
    faceCell.className = 'faces';
    faceCell.textContent = (issue.faces ?? []).join(', ') || '—';
    const resultCell = row.insertCell();
    resultCell.textContent = issue.resolution;
    resultCell.title = issue.detail ?? '';
  }
  if (analysis.report.issues.length === 0) {
    const row = table.insertRow();
    row.insertCell().textContent = '无异常';
    row.insertCell().textContent = '—';
    row.insertCell().textContent = '全部面参与成板并导出';
  }
  elements.reportBody.append(table);
}

function issueTag(type) {
  const tag = document.createElement('span');
  tag.className = 'tag';
  const labels = {
    'duplicate-face': ['重复面', 'warn'],
    'zero-area': ['零面积', 'warn'],
    'zero-area-triangle': ['零面积三角片', 'info'],
    'non-manifold-edge': ['非流形边', 'warn'],
    'inconsistent-winding': ['绕向不一致', 'warn'],
    'angle-split': ['超出角容差', 'info'],
    'plate-skipped': ['跳过板件', 'warn'],
    'reference-up-parallel': ['替代方向', 'info'],
    'self-touching-face': ['边界自交', 'warn'],
  };
  const [label, kind] = labels[type] ?? [type, 'info'];
  tag.textContent = label;
  if (kind === 'warn') tag.classList.add('warn');
  return tag;
}

function formatVec(vec) {
  return `(${vec.map((value) => round(value, 4)).join(', ')})`;
}

function round(value, digits) {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function escapeHtml(text) {
  return String(text)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

// ---- interactions -------------------------------------------------------

elements.file.addEventListener('change', async () => {
  const file = elements.file.files?.[0];
  if (!file) return;
  try {
    sourceText = await file.text();
    sourceName = file.name.replace(/\.obj$/i, '');
    elements.units.value = 'mm';
    runAnalysis();
  } catch (error) {
    setStatus(`读取文件失败：${error.message}`, 'error');
  }
});

elements.loadSample.addEventListener('click', () => {
  sourceText = sampleObjText();
  sourceName = 'sample-vault';
  elements.tolerance.value = '0.05';
  elements.angle.value = '0.5';
  elements.units.value = 'mm';
  elements.up.value = '0, 1, 0';
  runAnalysis();
});

elements.apply.addEventListener('click', runAnalysis);
elements.toggleTri.addEventListener('change', () => {
  if (!current) return;
  current.view.showTriangulation = elements.toggleTri.checked;
  renderModelView();
});
elements.toggleDir.addEventListener('change', () => {
  if (!current) return;
  current.view.showDirection = elements.toggleDir.checked;
  renderModelView();
});
elements.units.addEventListener('input', () => {
  elements.unitsInline.textContent = elements.units.value.trim() || 'mm';
});

// 3D view: drag to orbit, wheel to zoom, click to select.
let drag = null;
elements.modelView.addEventListener('pointerdown', (event) => {
  if (!current) return;
  drag = { x: event.clientX, y: event.clientY, yaw: current.view.camera.yaw, pitch: current.view.camera.pitch, moved: false };
  elements.modelView.setPointerCapture(event.pointerId);
});
elements.modelView.addEventListener('pointermove', (event) => {
  if (!current || !drag) return;
  const dx = event.clientX - drag.x;
  const dy = event.clientY - drag.y;
  if (Math.abs(dx) + Math.abs(dy) > 3) drag.moved = true;
  current.view.camera.yaw = drag.yaw - dx * 0.01;
  current.view.camera.pitch = Math.max(-1.45, Math.min(1.45, drag.pitch - dy * 0.01));
  renderModelView();
});
elements.modelView.addEventListener('pointerup', (event) => {
  if (!current || !drag) return;
  elements.modelView.releasePointerCapture(event.pointerId);
  const wasClick = !drag.moved;
  drag = null;
  if (!wasClick) return;
  const rect = elements.modelView.getBoundingClientRect();
  const scaleX = elements.modelView.width / rect.width;
  const scaleY = elements.modelView.height / rect.height;
  const x = (event.clientX - rect.left) * scaleX;
  const y = (event.clientY - rect.top) * scaleY;
  current.view.viewport = { width: elements.modelView.width, height: elements.modelView.height };
  const hit = hitTestPlate(current.view, x, y);
  current.view.selectedPlateId = hit;
  renderAll();
});
elements.modelView.addEventListener('wheel', (event) => {
  if (!current) return;
  event.preventDefault();
  const factor = Math.exp(event.deltaY * 0.0012);
  current.view.camera.distance = Math.max(current.view.bounds.radius * 0.6, current.view.camera.distance * factor);
  renderModelView();
}, { passive: false });

// ---- exports ------------------------------------------------------------

function download(name, text, type) {
  const blob = new Blob([text], { type });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

elements.exportSvg.addEventListener('click', () => {
  if (!current) return;
  for (const plate of current.analysis.plates) {
    download(svgFileName(plate), plateToSvg(plate), 'image/svg+xml');
  }
  setStatus(`已导出 ${current.analysis.plates.length} 个 SVG，板号、单位与方向见 dimensions.csv。`, 'ok');
});

elements.exportCsv.addEventListener('click', () => {
  if (!current) return;
  download(`${current.analysis.report.name}-dimensions.csv`, dimensionTableCsv(current.analysis), 'text/csv');
  setStatus('已导出尺寸表 dimensions.csv。', 'ok');
});

elements.exportJson.addEventListener('click', () => {
  if (!current) return;
  download(`${current.analysis.report.name}-report.json`, `${JSON.stringify(reportJson(current.analysis), null, 2)}\n`, 'application/json');
  setStatus('已导出检测报告 report.json。', 'ok');
});

// Auto-load the sample so the demo has something to inspect.
sourceText = sampleObjText();
sourceName = 'sample-vault';
runAnalysis();
