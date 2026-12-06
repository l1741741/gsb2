import {
  parseScene,
  computeField,
  fieldValueForDisplay,
  cellExplanation,
  exportFieldCsv,
} from '../src/photometry/index.js';

const SAMPLE_URL = new URL('./data/sample-cabinet.json', import.meta.url);
const LAMP_COLORS = ['#ffb567', '#6fd6ff', '#d9ff7a', '#ff8fb1', '#c5a3ff'];
const GRID_STEP_M = 0.2;

const state = {
  scene: null,
  sceneError: null,
  field: null,
  surfaceId: null,
  view: 'total',
  selectedIndex: null,
  hoverIndex: null,
  hoverAnchor: null,
  schemeB: null,
  lockedMax: null,
  palette: createPalette(),
};

const els = {
  surface: document.querySelector('#surface-select'),
  view: document.querySelector('#view-select'),
  lockMax: document.querySelector('#lock-max'),
  lockMaxValue: document.querySelector('#lock-max-value'),
  exportCsv: document.querySelector('#export-csv'),
  plots: document.querySelector('#plots'),
  plotA: document.querySelector('#plan-a'),
  plotB: document.querySelector('#plan-b'),
  plotBWrapper: document.querySelector('#plot-b'),
  plotATitle: document.querySelector('#plot-a-title'),
  plotBTitle: document.querySelector('#plot-b-title'),
  messages: document.querySelector('#messages'),
  tables: document.querySelector('#tables'),
  cellPanel: document.querySelector('#cell-panel'),
  hoverPanel: document.querySelector('#hover-panel'),
  legendMin: document.querySelector('#legend-min'),
  legendMax: document.querySelector('#legend-max'),
  legendBar: document.querySelector('#legend-bar'),
  viewHint: document.querySelector('#view-hint'),
  sceneFile: document.querySelector('#scene-file'),
  sceneBFile: document.querySelector('#scene-b-file'),
  clearB: document.querySelector('#clear-b'),
  loadSample: document.querySelector('#load-sample'),
  loadSampleB: document.querySelector('#load-sample-b'),
};

const contextA = els.plotA.getContext('2d');
const contextB = els.plotB.getContext('2d');
const SURFACE_PAD = 26;

/* ---------- 颜色 ---------- */

function createPalette(steps = 256, gamma = 0.62) {
  // 暗蓝 -> 青 -> 黄 -> 暖白，亮度单调递增，便于在深色界面上读数值。
  const stops = [
    [7, 18, 28],
    [12, 56, 92],
    [16, 118, 156],
    [56, 184, 162],
    [214, 212, 92],
    [255, 246, 218],
  ];
  const colors = [];
  for (let i = 0; i < steps; i += 1) {
    const t = (i / (steps - 1)) ** gamma;
    const scaled = t * (stops.length - 1);
    const lower = Math.floor(scaled);
    const upper = Math.min(stops.length - 1, lower + 1);
    const f = scaled - lower;
    const a = stops[lower];
    const b = stops[upper];
    colors.push([
      Math.round(a[0] + (b[0] - a[0]) * f),
      Math.round(a[1] + (b[1] - a[1]) * f),
      Math.round(a[2] + (b[2] - a[2]) * f),
    ]);
  }
  return colors;
}

function colorForRatio(ratio) {
  const clamped = Math.min(1, Math.max(0, ratio));
  return state.palette[Math.round(clamped * (state.palette.length - 1))];
}

function css(rgb, alpha = 1) {
  return `rgba(${rgb[0]}, ${rgb[1]}, ${rgb[2]}, ${alpha})`;
}

/* ---------- 状态 ---------- */

function activeSurface(scene = state.scene, surfaceId = state.surfaceId) {
  if (!scene) return null;
  return scene.surfaces.find((surface) => surface.id === surfaceId) ?? scene.surfaces[0];
}

function recompute() {
  if (!state.scene) {
    state.field = null;
    return;
  }
  state.field = computeField(state.scene, activeSurface());
  if (state.selectedIndex !== null && state.selectedIndex >= state.field.cellCount) {
    state.selectedIndex = null;
  }
}

function viewMaximum() {
  if (!state.field) return 0;
  if (state.lockedMax !== null) return state.lockedMax;
  const bMaximum = state.schemeB?.field ? state.schemeB.field.maximum : 0;
  if (state.view === 'total') {
    return Math.max(state.field.maximum, bMaximum);
  }
  const entry = state.field.lampFields.get(state.view);
  // 方案 B 面板固定展示叠加值，因此单灯视图的色标也要容纳 B 的最大值，
  // 否则两张图并列时色标会不一致。
  return Math.max(entry ? entry.maximum : 0, bMaximum);
}

/* ---------- 绘图 ---------- */

function plotRect(canvas, scene) {
  const grid = scene.grid;
  const spanU = grid.uMax - grid.uMin;
  const spanV = grid.vMax - grid.vMin;
  const scale = Math.min((canvas.width - SURFACE_PAD * 2) / spanU, (canvas.height - SURFACE_PAD * 2) / spanV);
  const plotWidth = spanU * scale;
  const plotHeight = spanV * scale;
  return {
    x: (canvas.width - plotWidth) / 2,
    y: (canvas.height - plotHeight) / 2,
    width: plotWidth,
    height: plotHeight,
    scale,
    uMin: grid.uMin,
    vMin: grid.vMin,
  };
}

function plotToCanvas(rect, u, v) {
  return {
    x: rect.x + (u - rect.uMin) * rect.scale,
    // 台面 v 轴朝上，画布 y 轴朝下。
    y: rect.y + rect.height - (v - rect.vMin) * rect.scale,
  };
}

function canvasToCell(rect, x, y) {
  const field = state.field;
  if (!field) return null;
  const grid = state.scene.grid;
  const u = rect.uMin + (x - rect.x) / rect.scale;
  const v = rect.vMin + (rect.y + rect.height - y) / rect.scale;
  const column = Math.floor((u - grid.uMin) / grid.spacing);
  const row = Math.floor((v - grid.vMin) / grid.spacing);
  if (column < 0 || row < 0 || column >= field.columns || row >= field.rows) return null;
  return { column, row, index: row * field.columns + column };
}

function drawArrow(ctx, from, to, color) {
  ctx.save();
  ctx.strokeStyle = color;
  ctx.fillStyle = color;
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(from.x, from.y);
  ctx.lineTo(to.x, to.y);
  ctx.stroke();
  const angle = Math.atan2(to.y - from.y, to.x - from.x);
  const size = 8;
  ctx.beginPath();
  ctx.moveTo(to.x, to.y);
  ctx.lineTo(to.x - size * Math.cos(angle - 0.42), to.y - size * Math.sin(angle - 0.42));
  ctx.lineTo(to.x - size * Math.cos(angle + 0.42), to.y - size * Math.sin(angle + 0.42));
  ctx.closePath();
  ctx.fill();
  ctx.restore();
}

function drawField(ctx, plot, field, scene, view, maximum, alpha = 1) {
  const grid = scene.grid;
  ctx.save();
  for (let row = 0; row < field.rows; row += 1) {
    for (let column = 0; column < field.columns; column += 1) {
      const index = row * field.columns + column;
      const value = fieldValueForDisplay(field, view, index);
      const rgb = colorForRatio(maximum > 0 ? value / maximum : 0);
      const topLeft = plotToCanvas(plot, grid.uMin + column * grid.spacing, grid.vMin + (row + 1) * grid.spacing);
      const size = grid.spacing * plot.scale;
      ctx.fillStyle = css(rgb, alpha);
      ctx.fillRect(topLeft.x, topLeft.y, size, size);

      let unsupported;
      if (view === 'total') {
        unsupported = field.cells[index].unsupported.length > 0;
      } else {
        const entry = field.lampFields.get(view);
        unsupported = entry ? entry.supported[index] === 0 : false;
      }
      if (unsupported) {
        ctx.fillStyle = `rgba(255, 255, 255, ${0.2 * alpha})`;
        ctx.beginPath();
        ctx.arc(topLeft.x + size / 2, topLeft.y + size / 2, Math.max(1.5, size / 9), 0, Math.PI * 2);
        ctx.fill();
      }
    }
  }
  ctx.restore();
}

function drawGridLines(ctx, plot, scene) {
  const grid = scene.grid;
  ctx.save();
  ctx.strokeStyle = 'rgba(160, 190, 210, 0.10)';
  ctx.lineWidth = 1;
  const startU = Math.ceil(grid.uMin / GRID_STEP_M) * GRID_STEP_M;
  const startV = Math.ceil(grid.vMin / GRID_STEP_M) * GRID_STEP_M;
  for (let u = startU; u <= grid.uMax + 1e-9; u += GRID_STEP_M) {
    const a = plotToCanvas(plot, u, grid.vMin);
    const b = plotToCanvas(plot, u, grid.vMax);
    ctx.beginPath();
    ctx.moveTo(a.x, a.y);
    ctx.lineTo(b.x, b.y);
    ctx.stroke();
  }
  for (let v = startV; v <= grid.vMax + 1e-9; v += GRID_STEP_M) {
    const a = plotToCanvas(plot, grid.uMin, v);
    const b = plotToCanvas(plot, grid.uMax, v);
    ctx.beginPath();
    ctx.moveTo(a.x, a.y);
    ctx.lineTo(b.x, b.y);
    ctx.stroke();
  }
  ctx.strokeStyle = 'rgba(160, 190, 210, 0.38)';
  ctx.strokeRect(plot.x, plot.y, plot.width, plot.height);

  // 坐标刻度：u/v 轴各每隔 0.2 m 标数字。
  ctx.fillStyle = 'rgba(147, 168, 185, 0.85)';
  ctx.font = '10px ui-sans-serif, system-ui, sans-serif';
  for (let u = startU; u <= grid.uMax + 1e-9; u += GRID_STEP_M) {
    if (Math.abs(u) < 1e-9 || Math.round(u * 100) % 100 === 0) {
      const at = plotToCanvas(plot, u, grid.vMin);
      ctx.fillText(u.toFixed(1), at.x + 2, at.y + plot.height + 12);
    }
  }
  for (let v = startV; v <= grid.vMax + 1e-9; v += GRID_STEP_M) {
    if (Math.abs(v) < 1e-9 || Math.round(v * 100) % 100 === 0) {
      const at = plotToCanvas(plot, grid.uMin, v);
      ctx.fillText(v.toFixed(1), at.x - 30, at.y + 4);
    }
  }
  ctx.fillStyle = 'rgba(147, 168, 185, 0.85)';
  ctx.fillText(`u (m) →`, plot.x + plot.width - 38, plot.y + plot.height + 22);
  ctx.fillText('v (m)', plot.x - 24, plot.y + 10);
  ctx.restore();
}

function drawLampMarkers(ctx, plot, scene) {
  const surface = activeSurface(scene);
  const lamps = scene.lamps.filter((lamp) => lamp.enabled);
  lamps.forEach((lamp, index) => {
    const color = LAMP_COLORS[index % LAMP_COLORS.length];
    const rel = [
      lamp.position[0] - surface.origin[0],
      lamp.position[1] - surface.origin[1],
      lamp.position[2] - surface.origin[2],
    ];
    const u = rel[0] * surface.u[0] + rel[1] * surface.u[1] + rel[2] * surface.u[2];
    const v = rel[0] * surface.v[0] + rel[1] * surface.v[1] + rel[2] * surface.v[2];
    const at = plotToCanvas(plot, u, v);
    ctx.save();
    ctx.strokeStyle = color;
    ctx.fillStyle = color;
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.arc(at.x, at.y, 6, 0, Math.PI * 2);
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(at.x - 9, at.y);
    ctx.lineTo(at.x + 9, at.y);
    ctx.moveTo(at.x, at.y - 9);
    ctx.lineTo(at.x, at.y + 9);
    ctx.stroke();
    ctx.font = '12px ui-sans-serif, system-ui, sans-serif';
    ctx.fillStyle = 'rgba(231, 238, 244, 0.92)';
    ctx.fillText(`${index + 1}. ${lamp.label}`, at.x + 12, at.y - 8);
    ctx.restore();

    // 水平零方向：把局部零方向投影到台面平面，用箭头标出。
    const n = surface.normal;
    const zero = lamp.zero;
    const alongNormal = zero[0] * n[0] + zero[1] * n[1] + zero[2] * n[2];
    const projected = [zero[0] - n[0] * alongNormal, zero[1] - n[1] * alongNormal, zero[2] - n[2] * alongNormal];
    const zu = projected[0] * surface.u[0] + projected[1] * surface.u[1] + projected[2] * surface.u[2];
    const zv = projected[0] * surface.v[0] + projected[1] * surface.v[1] + projected[2] * surface.v[2];
    const length = Math.hypot(zu, zv);
    if (length > 1e-6) {
      const reach = 36 / plot.scale;
      const tip = plotToCanvas(plot, u + (zu / length) * reach, v + (zv / length) * reach);
      drawArrow(ctx, at, tip, color);
      ctx.save();
      ctx.fillStyle = color;
      ctx.font = '11px ui-sans-serif, system-ui, sans-serif';
      ctx.fillText('0°', tip.x + 4, tip.y + 4);
      ctx.restore();
    }
  });
}

function drawSelection(ctx, plot, scene, index, selected) {
  const field = state.field;
  if (!field || index === null) return;
  const cell = field.cells[index];
  const at = plotToCanvas(plot, cell.u, cell.v);
  const size = scene.grid.spacing * plot.scale;
  ctx.save();
  ctx.strokeStyle = selected ? '#ffffff' : 'rgba(255, 255, 255, 0.6)';
  ctx.lineWidth = selected ? 2.5 : 1.5;
  ctx.strokeRect(at.x - size / 2, at.y - size / 2, size, size);
  if (selected) {
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(at.x - size * 0.5, at.y - size * 0.5);
    ctx.lineTo(at.x + size * 0.5, at.y + size * 0.5);
    ctx.moveTo(at.x + size * 0.5, at.y - size * 0.5);
    ctx.lineTo(at.x - size * 0.5, at.y + size * 0.5);
    ctx.stroke();
  }
  ctx.restore();
}

function hoverValueText(index) {
  const field = state.field;
  if (!field) return '';
  const value = fieldValueForDisplay(field, state.view, index);
  return `${format(value, value >= 100 ? 0 : 2)} lx`;
}

function drawHoverTooltip(ctx, plot) {
  if (state.hoverIndex === null || state.hoverIndex === state.selectedIndex) return;
  if (!state.hoverAnchor) return;
  const text = hoverValueText(state.hoverIndex);
  const cell = state.field.cells[state.hoverIndex];
  const label = `(${format(cell.u, 2)}, ${format(cell.v, 2)}) m · ${text}`;
  ctx.save();
  ctx.font = '12px ui-sans-serif, system-ui, sans-serif';
  const width = ctx.measureText(label).width + 14;
  const x = Math.min(plot.x + plot.width - width - 4, Math.max(plot.x + 4, state.hoverAnchor.x + 12));
  const y = Math.max(plot.y + 4, state.hoverAnchor.y - 28);
  ctx.fillStyle = 'rgba(8, 19, 28, 0.9)';
  ctx.fillRect(x, y, width, 22);
  ctx.strokeStyle = 'rgba(124, 192, 255, 0.6)';
  ctx.strokeRect(x, y, width, 22);
  ctx.fillStyle = '#e7eef4';
  ctx.fillText(label, x + 7, y + 15);
  ctx.restore();
}

function renderHoverPanel(index, anchor) {
  els.hoverPanel.replaceChildren();
  if (!state.field || index === null) {
    const empty = document.createElement('div');
    empty.className = 'empty';
    empty.textContent = '悬停平面图可在此预览采样值。';
    els.hoverPanel.append(empty);
    return;
  }
  const cell = state.field.cells[index];
  const kv = document.createElement('div');
  kv.className = 'kv';
  const add = (label, value) => {
    const key = document.createElement('span');
    key.textContent = label;
    const val = document.createElement('strong');
    val.textContent = value;
    kv.append(key, val);
  };
  add('台面 u / v (m)', `${format(cell.u)} / ${format(cell.v)}`);
  add('当前视图数值 (lx)', hoverValueText(index));
  add('合计 (lx)', format(cell.total));
  els.hoverPanel.append(kv);
  void anchor;
}

function cellAtEvent(event) {
  if (!state.field) return null;
  const bounds = els.plotA.getBoundingClientRect();
  if (!bounds.width || !bounds.height) return null;
  const x = (event.clientX - bounds.left) * (els.plotA.width / bounds.width);
  const y = (event.clientY - bounds.top) * (els.plotA.height / bounds.height);
  return canvasToCell(plotRect(els.plotA, state.scene), x, y);
}

function renderPlanA() {
  const canvas = els.plotA;
  contextA.clearRect(0, 0, canvas.width, canvas.height);
  contextA.fillStyle = '#08131c';
  contextA.fillRect(0, 0, canvas.width, canvas.height);
  if (!state.scene || !state.field) return;
  const plot = plotRect(canvas, state.scene);
  const maximum = viewMaximum();
  drawField(contextA, plot, state.field, state.scene, state.view, maximum);
  drawGridLines(contextA, plot, state.scene);
  drawLampMarkers(contextA, plot, state.scene);
  drawSelection(contextA, plot, state.scene, state.selectedIndex, true);
  if (state.hoverIndex !== null && state.hoverIndex !== state.selectedIndex) {
    drawSelection(contextA, plot, state.scene, state.hoverIndex, false);
  }
  drawHoverTooltip(contextA, plot);
}

function renderPlanB() {
  if (!state.schemeB?.field) {
    els.plotBWrapper.hidden = true;
    return;
  }
  els.plotBWrapper.hidden = false;
  const canvas = els.plotB;
  contextB.clearRect(0, 0, canvas.width, canvas.height);
  contextB.fillStyle = '#08131c';
  contextB.fillRect(0, 0, canvas.width, canvas.height);
  const scene = state.schemeB.scene;
  // 方案 B 固定展示“叠加”，与 A 共用同一色标上限。
  const plot = plotRect(canvas, scene);
  drawField(contextB, plot, state.schemeB.field, scene, 'total', viewMaximum());
  drawGridLines(contextB, plot, scene);
  drawLampMarkers(contextB, plot, scene);
  contextB.save();
  contextB.fillStyle = 'rgba(8, 19, 28, 0.82)';
  contextB.fillRect(10, 10, 190, 44);
  contextB.strokeStyle = 'rgba(124, 192, 255, 0.5)';
  contextB.strokeRect(10, 10, 190, 44);
  contextB.fillStyle = '#e7eef4';
  contextB.font = '12px ui-sans-serif, system-ui, sans-serif';
  contextB.fillText(scene.name, 20, 30);
  contextB.fillStyle = '#93a8b9';
  contextB.fillText(`最大 ${state.schemeB.field.maximum.toFixed(0)} lx`, 20, 46);
  contextB.restore();
}

/* ---------- 图例与提示 ---------- */

function updateLegend() {
  if (!state.field) {
    els.legendMin.textContent = '—';
    els.legendMax.textContent = '—';
    els.legendBar.style.background = 'transparent';
    return;
  }
  const maximum = viewMaximum();
  els.legendMin.textContent = '0 lx';
  els.legendMax.textContent = `${maximum.toFixed(maximum >= 100 ? 0 : 2)} lx${state.lockedMax !== null ? '（锁定）' : ''}`;
  const steps = 8;
  const parts = [];
  for (let i = 0; i < steps; i += 1) {
    parts.push(`${css(colorForRatio(i / (steps - 1)))} ${(i / steps) * 100}%`);
    parts.push(`${css(colorForRatio((i + 1) / (steps - 1)))} ${((i + 1) / steps) * 100}%`);
  }
  els.legendBar.style.background = `linear-gradient(90deg, ${parts.join(', ')})`;
}

function updateViewHint() {
  if (!state.field) {
    els.viewHint.textContent = '';
    return;
  }
  const messages = [];
  const surface = activeSurface();
  const orientation = surface.horizontal ? '水平台面' : '倾斜台面';
  if (state.view === 'total') {
    messages.push(`${orientation}叠加结果（${state.field.enabledLampCount} 盏启用灯），最大 ${state.field.maximum.toFixed(1)} lx。`);
    if (state.field.hasUnsupported) {
      messages.push(`有 ${state.field.unsupportedComponents} 个灯-采样点组合的竖直角超出配光表支持范围，图上的小白点表示该格并非真实暗区。`);
    }
  } else {
    const entry = state.field.lampFields.get(state.view);
    if (entry) {
      const unsupported = Array.from(entry.supported).filter((flag) => flag === 0).length;
      messages.push(`单灯视图：${entry.lamp.label}，最大 ${entry.maximum.toFixed(1)} lx。`);
      if (unsupported > 0) {
        messages.push(`该灯在 ${unsupported} 个采样格上的竖直角超出配光表有限支持范围，已标出而不计为 0。`);
      }
    }
  }
  if (state.schemeB?.field) {
    messages.push(`方案 B：${state.schemeB.scene.name}，最大 ${state.schemeB.field.maximum.toFixed(1)} lx。两方案共用同一色标。`);
  }
  els.viewHint.textContent = messages.join(' ');
}

/* ---------- 面板 ---------- */

function format(value, digits = 3) {
  if (!Number.isFinite(value)) return '—';
  if (value === 0) return '0';
  if (Math.abs(value) >= 1000) return value.toFixed(0);
  return value.toFixed(digits);
}

function renderMessages() {
  els.messages.replaceChildren();
  const append = (text, cls = 'message') => {
    const node = document.createElement('div');
    node.className = cls;
    node.textContent = text;
    els.messages.append(node);
  };
  if (state.sceneError) {
    append(state.sceneError, 'message error');
    return;
  }
  if (!state.scene) return;
  for (const warning of state.scene.warnings) append(warning.message);
  if (state.scene.warnings.length === 0) append('配光表与灯具位姿已通过校验。');
}

function renderTables() {
  els.tables.replaceChildren();
  if (!state.scene) return;
  for (const name of state.scene.tableNames) {
    const table = state.scene.tables[name];
    const row = document.createElement('div');
    const strong = document.createElement('strong');
    strong.textContent = name;
    row.append(strong);
    const vertical = table.verticalAngles;
    const horizontal = table.horizontalAngles;
    const span = document.createElement('span');
    span.textContent = `竖向 ${table.verticalCount} 行 ${vertical[0]}°–${vertical.at(-1)}°｜`
      + `水平 ${table.horizontalNodeCount} 列 ${horizontal[0]}°–${horizontal.at(-1)}°`
      + `（${table.horizontalWrapMode === 'closed' ? '含 360° 闭合列' : '周期回绕'}）`;
    row.append(span);
    els.tables.append(row);
    if (table.downConsistency && table.downConsistency.consistent === false) {
      const warn = document.createElement('div');
      warn.className = 'message';
      warn.textContent = `该表 0°（正下方向）行不一致：${table.downConsistency.min}–${table.downConsistency.max} cd，导入时已给出提示。`;
      els.tables.append(warn);
    }
  }
}

function lampIdsInScene() {
  return state.scene.lamps.filter((lamp) => lamp.enabled).map((lamp) => lamp.id);
}

function renderCellPanel(index) {
  els.cellPanel.replaceChildren();
  if (!state.field || index === null) {
    const empty = document.createElement('div');
    empty.className = 'empty';
    empty.textContent = '在平面图上点选一个采样格。';
    els.cellPanel.append(empty);
    return;
  }
  const cell = state.field.cells[index];
  const summary = document.createElement('div');
  summary.className = 'kv';
  const add = (label, value) => {
    const key = document.createElement('span');
    key.textContent = label;
    const val = document.createElement('strong');
    val.textContent = value;
    summary.append(key, val);
  };
  add('采样行列', `${cell.column}, ${cell.row}`);
  add('台面 u / v (m)', `${format(cell.u)} / ${format(cell.v)}`);
  add('世界 x / y / z (m)', `${format(cell.point[0])} / ${format(cell.point[1])} / ${format(cell.point[2])}`);
  add('合计 (lx)', format(cell.total));
  els.cellPanel.append(summary);
  if (cell.unsupported.length > 0) {
    const warn = document.createElement('div');
    warn.className = 'message error';
    warn.textContent = `${cell.unsupported.length} 盏灯的竖直角超出配光表支持范围，合计只含支持的灯。`;
    els.cellPanel.append(warn);
  }

  const components = document.createElement('div');
  components.className = 'components';
  const explanation = cellExplanation(cell, state.scene);
  const byId = new Map(explanation.map((entry) => [entry.lampId, entry]));
  lampIdsInScene().forEach((id, lampIndex) => {
    const entry = byId.get(id);
    if (!entry) return;
    const box = document.createElement('div');
    box.className = 'component';
    const title = document.createElement('div');
    title.className = 'title';
    const label = document.createElement('strong');
    const swatch = document.createElement('span');
    swatch.className = 'swatch';
    swatch.style.background = LAMP_COLORS[lampIndex % LAMP_COLORS.length];
    label.append(swatch, document.createTextNode(entry.lampId));
    const value = document.createElement('span');
    value.textContent = `${format(entry.lux)} lx`;
    title.append(label, value);
    box.append(title);
    const kv = document.createElement('div');
    kv.className = 'kv';
    const row = (name, text) => {
      const key = document.createElement('span');
      key.textContent = name;
      const val = document.createElement('strong');
      val.textContent = text;
      kv.append(key, val);
    };
    row('配光表', entry.tableName);
    row('距离 d (m)', format(entry.distance));
    row('竖直角 θ (°)', format(entry.verticalDeg, 2));
    row('水平角 φ (°)', format(entry.horizontalDeg, 2));
    row('光强 I (cd)', entry.intensity === null ? '超出支持范围' : format(entry.intensity, 2));
    row('入射角 ε (°)', format(entry.incidenceDeg, 2));
    row('cos ε', format(entry.cosine, 4));
    row('倍率 k', format(entry.multiplier, 3));
    row('E = I·k·cosε / d² (lx)', format(entry.lux));
    box.append(kv);
    if (entry.message) {
      const msg = document.createElement('div');
      msg.className = 'message error';
      msg.textContent = entry.message;
      box.append(msg);
    }
    components.append(box);
  });
  els.cellPanel.append(components);
}

/* ---------- 载入 ---------- */

function fillSurfaceSelect() {
  els.surface.replaceChildren();
  if (!state.scene) return;
  for (const surface of state.scene.surfaces) {
    const option = document.createElement('option');
    option.value = surface.id;
    option.textContent = surface.label;
    els.surface.append(option);
  }
  const surface = activeSurface();
  if (surface) els.surface.value = surface.id;
}

function fillViewSelect() {
  els.view.replaceChildren();
  if (!state.scene) return;
  const total = document.createElement('option');
  total.value = 'total';
  total.textContent = '叠加（全部启用灯）';
  els.view.append(total);
  state.scene.lamps.filter((lamp) => lamp.enabled).forEach((lamp, index) => {
    const option = document.createElement('option');
    option.value = lamp.id;
    option.textContent = `单灯 ${index + 1}：${lamp.label}`;
    els.view.append(option);
  });
  if (![...els.view.options].some((option) => option.value === state.view)) state.view = 'total';
  els.view.value = state.view;
}

function renderAll() {
  renderMessages();
  renderTables();
  fillSurfaceSelect();
  fillViewSelect();
  recompute();
  renderCellPanel(state.selectedIndex);
  updateViewHint();
  renderPlanA();
  renderPlanB();
  updateLegend();
  els.plotATitle.textContent = state.scene ? `方案 A · ${state.scene.name}` : '方案 A';
  els.plotBTitle.textContent = state.schemeB ? `方案 B · ${state.schemeB.scene.name}（同一色标）` : '方案 B（同一色标）';
}

function resetInteraction() {
  state.selectedIndex = null;
  state.hoverIndex = null;
  state.lockedMax = null;
  els.lockMax.checked = false;
  els.lockMaxValue.value = '';
}

function setScene(scene, title) {
  state.scene = scene;
  state.sceneError = null;
  state.surfaceId = scene.defaultSurfaceId;
  state.view = 'total';
  resetInteraction();
  if (title) document.title = `展柜配光校样 · ${title}`;
  renderAll();
}

function setSceneError(message) {
  state.sceneError = message;
  state.scene = null;
  state.field = null;
  renderAll();
}

async function loadSampleData(url) {
  const response = await fetch(url, { cache: 'no-store' });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
}

async function loadSample() {
  try {
    const data = await loadSampleData(SAMPLE_URL);
    setScene(parseScene(data), '内置小样');
  } catch (error) {
    setSceneError(`无法读取内置小样：${error.message}。请用 npm run demo 打开本页，或手动载入 JSON。`);
  }
}

async function loadComparisonSample() {
  try {
    const data = await loadSampleData(new URL('./data/sample-cabinet-compare.json', import.meta.url));
    const scene = parseScene(data);
    state.schemeB = {
      scene,
      field: computeField(scene, scene.surfaces.find((surface) => surface.id === scene.defaultSurfaceId) ?? scene.surfaces[0]),
    };
    renderAll();
  } catch (error) {
    setSceneError(`无法读取内置对比灯位：${error.message}`);
  }
}

async function loadFile(file, key) {
  const text = await file.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch (error) {
    throw new Error(`${file.name} 不是有效 JSON：${error.message}`);
  }
  const scene = parseScene(data);
  if (key === 'B') {
    state.schemeB = {
      scene,
      field: computeField(scene, scene.surfaces.find((surface) => surface.id === scene.defaultSurfaceId) ?? scene.surfaces[0]),
    };
    renderAll();
  } else {
    setScene(scene, file.name);
  }
}

/* ---------- 事件 ---------- */

els.surface.addEventListener('change', () => {
  state.surfaceId = els.surface.value;
  recompute();
  state.selectedIndex = null;
  renderCellPanel(null);
  updateViewHint();
  renderPlanA();
  updateLegend();
});

els.view.addEventListener('change', () => {
  state.view = els.view.value;
  state.selectedIndex = null;
  renderCellPanel(null);
  updateViewHint();
  renderPlanA();
  updateLegend();
});

els.lockMax.addEventListener('change', () => {
  if (!els.lockMax.checked) {
    state.lockedMax = null;
    els.lockMaxValue.value = '';
  } else {
    const value = Number(els.lockMaxValue.value);
    if (Number.isFinite(value) && value > 0) {
      state.lockedMax = value;
    } else {
      state.lockedMax = state.field ? Math.ceil(state.field.maximum) : null;
      els.lockMaxValue.value = String(state.lockedMax ?? 0);
    }
  }
  renderPlanA();
  renderPlanB();
  updateLegend();
});

els.lockMaxValue.addEventListener('input', () => {
  if (!els.lockMax.checked) return;
  const value = Number(els.lockMaxValue.value);
  state.lockedMax = Number.isFinite(value) && value > 0 ? value : null;
  renderPlanA();
  renderPlanB();
  updateLegend();
});

els.exportCsv.addEventListener('click', () => {
  if (!state.field) return;
  const csv = exportFieldCsv(state.field, state.scene);
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  const surface = activeSurface();
  anchor.download = `${state.scene.name.replace(/[^\w一-龥-]+/g, '_')}-${surface.id}.csv`;
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 0);
});

els.sceneFile.addEventListener('change', async () => {
  const file = els.sceneFile.files?.[0];
  if (!file) return;
  try {
    await loadFile(file, 'A');
  } catch (error) {
    setSceneError(`${file.name}：${error.message}`);
  } finally {
    els.sceneFile.value = '';
  }
});

els.sceneBFile.addEventListener('change', async () => {
  const file = els.sceneBFile.files?.[0];
  if (!file) return;
  try {
    await loadFile(file, 'B');
  } catch (error) {
    state.sceneError = `${file.name}（方案 B）：${error.message}`;
    renderMessages();
  } finally {
    els.sceneBFile.value = '';
  }
});

els.clearB.addEventListener('click', () => {
  state.schemeB = null;
  renderAll();
});

els.loadSample.addEventListener('click', loadSample);
els.loadSampleB.addEventListener('click', loadComparisonSample);

els.plotA.addEventListener('click', (event) => {
  const cell = cellAtEvent(event);
  if (!cell) return;
  state.selectedIndex = cell.index;
  renderCellPanel(cell.index);
  renderPlanA();
});

els.plotA.addEventListener('mousemove', (event) => {
  const cell = cellAtEvent(event);
  const bounds = els.plotA.getBoundingClientRect();
  const anchor = cell
    ? {
      x: (event.clientX - bounds.left) * (els.plotA.width / bounds.width),
      y: (event.clientY - bounds.top) * (els.plotA.height / bounds.height),
    }
    : null;
  const next = cell ? cell.index : null;
  // 悬停与点选走同一套 field 数值，面板、提示条与导出不会出现三套口径。
  renderHoverPanel(next, anchor);
  if (next !== state.hoverIndex) {
    state.hoverIndex = next;
    state.hoverAnchor = anchor;
    renderPlanA();
  } else if (anchor) {
    state.hoverAnchor = anchor;
  }
});

els.plotA.addEventListener('mouseleave', () => {
  renderHoverPanel(null, null);
  if (state.hoverIndex !== null) {
    state.hoverIndex = null;
    state.hoverAnchor = null;
    renderPlanA();
  }
});

await loadSample();
