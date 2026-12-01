import { parsePointText } from '../src/importers.js';
import { computeSlice } from '../src/slicer.js';
import { renderGrid, cellAtPixel } from '../src/render2d.js';
import { buildSliceReport, hitRows, toHitCsv, toPpm } from '../src/report.js';
import { makeObliqueLayers } from '../src/synthetic.js';

const PIXELS_PER_CELL = 6;
const MAX_CANVAS = 640;

const els = {
  file: document.querySelector('#file'),
  sample: document.querySelector('#sample'),
  nx: document.querySelector('#nx'), ny: document.querySelector('#ny'), nz: document.querySelector('#nz'),
  ox: document.querySelector('#ox'), oy: document.querySelector('#oy'), oz: document.querySelector('#oz'),
  offset: document.querySelector('#offset'),
  thickness: document.querySelector('#thickness'),
  cellSize: document.querySelector('#cellSize'),
  boundary: document.querySelector('#boundary'),
  modeRadios: document.querySelectorAll('input[name="mode"]'),
  modeLegend: document.querySelector('#modeLegend'),
  canvas: document.querySelector('#view'),
  status: document.querySelector('#status'),
  stats: document.querySelector('#stats'),
  hits: document.querySelector('#hits'),
  exportReport: document.querySelector('#exportReport'),
  exportPpm: document.querySelector('#exportPpm'),
  exportHits: document.querySelector('#exportHits'),
};

const state = {
  points: null,
  sourceName: null,
  result: null,
  report: null,
  lastHits: null,
};

function numberInputs() {
  return {
    planeNormal: [Number(els.nx.value), Number(els.ny.value), Number(els.nz.value)],
    planeOrigin: [Number(els.ox.value), Number(els.oy.value), Number(els.oz.value)],
    planeOffset: Number(els.offset.value),
    thickness: Number(els.thickness.value),
    cellSize: Number(els.cellSize.value),
    boundaryRule: els.boundary.value,
    mode: document.querySelector('input[name="mode"]:checked').value,
  };
}

function refresh() {
  if (!state.points) return;
  const options = numberInputs();
  const context = els.canvas.getContext('2d');

  let result;
  try {
    result = computeSlice(state.points, options);
  } catch (error) {
    els.status.textContent = `参数错误：${error.message}`;
    return;
  }
  state.result = result;
  state.report = buildSliceReport({
    selection: result,
    grid: result.grid,
    mode: options.mode,
    sourceName: state.sourceName,
  });

  const scale = Math.min(
    PIXELS_PER_CELL,
    Math.floor(MAX_CANVAS / Math.max(1, result.grid.columns)),
    Math.floor(MAX_CANVAS / Math.max(1, result.grid.rows)),
  );
  const pixelsPerCell = Math.max(1, scale);
  els.canvas.width = result.grid.columns * pixelsPerCell;
  els.canvas.height = result.grid.rows * pixelsPerCell;
  renderGrid(context, result.grid, { pixelsPerCell, background: '#ffffff' });
  els.canvas.dataset.pixelsPerCell = String(pixelsPerCell);

  updateStats(options);
  updateLegend(options.mode);
  els.hits.innerHTML = '<p class="empty-note">点击图像中的单元查看命中的源点。</p>';
  state.lastHits = null;
  els.exportHits.disabled = true;
  els.exportReport.disabled = false;
  els.exportPpm.disabled = false;
  els.status.textContent = result.count === 0
    ? '当前切片没有命中任何点：整幅图保持背景白色。'
    : `已渲染 ${result.grid.cells.length} 个非空单元 / ${result.grid.columns * result.grid.rows} 个总单元。`;
}

function updateStats(options) {
  const { report, result } = state;
  const depth = report.depthRange;
  els.stats.innerHTML = `
    <div>源点数：<b>${state.points.length}</b></div>
    <div>切片内点：<b>${report.pointCount}</b></div>
    <div>深度范围：<b>${depth.min ?? '—'} .. ${depth.max ?? '—'}</b></div>
    <div>网格：<b>${report.grid.columns} × ${report.grid.rows}</b>，非空 <b>${report.grid.occupiedCells}</b></div>
    <div>平面 u 轴：${fmt(result.frame.u)}</div>
    <div>平面 v 轴：${fmt(result.frame.v)}</div>
    <div>厚度：<b>${report.thickness}</b>，边界：<b>${report.boundaryRule}</b></div>
    <div>内容哈希：<span class="hash">${report.contentHash}</span></div>
    <div class="legend">同一数据任意重排后，哈希与图像保持不变；文件名不参与哈希。</div>
  `;
}

function fmt(vector) {
  return `[${vector.map((value) => value.toFixed(3)).join(', ')}]`;
}

function updateLegend(mode) {
  els.modeLegend.textContent = mode === 'nearest'
    ? '每个单元显示深度绝对值最小的点的颜色；同深度时按规范序稳定选择。'
    : '颜色取单元内均值，透明度随点数从 0.35 增至 1.0，重复扫描会累积。';
}

// Reverse lookup: canvas pixel -> cell -> source rows.
els.canvas.addEventListener('click', (event) => {
  if (!state.result) return;
  const rect = els.canvas.getBoundingClientRect();
  const pixelsPerCell = Number(els.canvas.dataset.pixelsPerCell);
  const pixelX = Math.floor((event.clientX - rect.left) * (els.canvas.width / rect.width));
  const pixelY = Math.floor((event.clientY - rect.top) * (els.canvas.height / rect.height));
  const cell = cellAtPixel(state.result.grid, pixelsPerCell, pixelX, pixelY);

  if (cell === null) {
    els.hits.innerHTML = '<p class="empty-note">该位置在网格之外，没有数据。</p>';
    state.lastHits = null;
    els.exportHits.disabled = true;
    return;
  }
  const rows = hitRows(state.result.records, cell.cids);
  if (rows.length === 0) {
    els.hits.innerHTML = `<p class="empty-note">单元 (${cell.column}, ${cell.row}) 为空：无数据区域保持白色，不会画成黑点。</p>`;
    state.lastHits = null;
    els.exportHits.disabled = true;
    return;
  }
  state.lastHits = { cell, rows };
  els.exportHits.disabled = false;
  renderHits(cell, rows);
});

function renderHits(cell, rows) {
  const head = '<tr><th>cid</th><th>源行</th><th>x</th><th>y</th><th>z</th><th>r</th><th>g</th><th>b</th><th>u</th><th>v</th><th>深度</th></tr>';
  const body = rows.map((row) => `
    <tr>
      <td>${row.cid}</td><td>${row.row}</td>
      <td>${row.x}</td><td>${row.y}</td><td>${row.z}</td>
      <td>${row.r}</td><td>${row.g}</td><td>${row.b}</td>
      <td>${row.u}</td><td>${row.v}</td><td>${row.depth}</td>
    </tr>`).join('');
  els.hits.innerHTML = `<p>单元 (${cell.column}, ${cell.row}) 命中 <b>${rows.length}</b> 个源点：</p><table>${head}${body}</table>`;
}

function download(filename, content, mime) {
  const blob = content instanceof Uint8Array
    ? new Blob([content], { type: mime })
    : new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  anchor.click();
  URL.revokeObjectURL(url);
}

els.exportReport.addEventListener('click', () => {
  if (!state.report) return;
  download('slice-report.json', `${JSON.stringify(state.report, null, 2)}\n`, 'application/json');
});

els.exportPpm.addEventListener('click', () => {
  if (!state.result) return;
  const pixelsPerCell = Number(els.canvas.dataset.pixelsPerCell);
  download('slice-raster.ppm', toPpm(state.result.grid, { pixelsPerCell }), 'image/x-portable-pixmap');
});

els.exportHits.addEventListener('click', () => {
  if (!state.lastHits) return;
  const { cell, rows } = state.lastHits;
  const csv = `# cell column,row: ${cell.column},${cell.row}\n${toHitCsv(rows)}\n`;
  download('slice-hits.csv', csv, 'text/csv');
});

els.file.addEventListener('change', async (event) => {
  const file = event.target.files[0];
  if (!file) return;
  try {
    const text = await file.text();
    state.points = parsePointText(text, file.name);
    state.sourceName = file.name;
    fitControlsToData();
    refresh();
  } catch (error) {
    els.status.textContent = `导入失败：${error.message}`;
  }
});

els.sample.addEventListener('click', () => {
  const dataset = makeObliqueLayers();
  state.points = dataset.allPoints;
  state.sourceName = 'synthetic-oblique-layers';
  fitControlsToData();
  refresh();
});

function fitControlsToData() {
  const zs = state.points.map((point) => point.z);
  const mid = (Math.min(...zs) + Math.max(...zs)) / 2;
  els.oz.value = Number(mid.toFixed(2));
  els.offset.value = 0;
}

for (const element of [els.nx, els.ny, els.nz, els.ox, els.oy, els.oz, els.offset,
  els.thickness, els.cellSize, els.boundary, ...els.modeRadios]) {
  element.addEventListener('change', refresh);
}

els.status.textContent = '载入文件或点击“载入自生成斜层样例”开始。';
