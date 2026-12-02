// Browser slice viewer.
//
// Everything is local: the file picker reads a File with FileReader, the
// bundled fixture is generated in-memory from tools/generate-fixtures.mjs's
// seed (not fetched), and exports are Blob downloads. No network calls.

import { parsePointFile, normalizePoints } from '../src/points.js';
import { planeFromAngles, planeBasis, planeCoordinates } from '../src/geometry.js';
import { slicePoints, boundaryPoints } from '../src/slice.js';
import { buildRaster } from '../src/raster.js';
import { encodePng } from '../src/exporters.js';
import { buildReport, reportCsv, stableStringify, datasetDigest } from '../src/report.js';

const els = {};
for (const id of [
  'file', 'load-fixture', 'shuffle', 'export-png', 'export-report', 'export-csv',
  'cloud', 'slice', 'slice-tip', 'slice-size', 'axis-u', 'axis-v', 'axis-d', 'readout',
  'origin-x', 'origin-y', 'origin-z', 'origin-x-num', 'origin-y-num', 'origin-z-num',
  'az', 'az-num', 'el', 'el-num', 'thickness', 'thickness-num', 'cell', 'cell-num',
  'scale', 'empty', 'run-checks', 'checks',
]) {
  els[id] = document.getElementById(id);
}

const state = {
  dataset: null,           // { name, units, points, idSource }
  originalPoints: null,    // points in the order they were loaded
  inputName: null,
  shuffled: false,
  notice: null,            // one-shot line shown above the readout
  view: { yaw: -0.6, pitch: 0.55, zoom: 1 },
  selection: null,         // { id, cellU, cellV } for reverse-lookup highlight
  slice: null,
  raster: null,
};

function readControls() {
  const value = (key) => Number(document.getElementById(key).value);
  return {
    origin: { x: value('origin-x'), y: value('origin-y'), z: value('origin-z') },
    az: value('az'),
    el: value('el'),
    thickness: value('thickness'),
    cellSize: value('cell'),
    scale: Math.trunc(value('scale')),
    display: document.querySelector('input[name="display"]:checked').value,
    boundary: document.querySelector('input[name="boundary"]:checked').value,
    withEmpty: document.getElementById('empty').value,
  };
}

function planeFromControls(controls) {
  return planeFromAngles(controls.origin, controls.az, controls.el);
}

// ---------------------------------------------------------------------------
// Bundled fixture (mirrors tools/generate-fixtures.mjs; kept in sync by the
// cross-check in tests/viewer.test.js).
function splitmix64(seed) {
  let bits = BigInt(seed) & 0xffffffffffffffffn;
  return function next() {
    bits = (bits + 0x9e3779b97f4a7c15n) & 0xffffffffffffffffn;
    let z = bits;
    z = ((z ^ (z >> 30n)) * 0xbf58476d1ce4e5b9n) & 0xffffffffffffffffn;
    z = ((z ^ (z >> 27n)) * 0x94d049bb133111ebn) & 0xffffffffffffffffn;
    z ^= z >> 31n;
    return Number(z & 0xffffffffffffffffn) / 2 ** 64;
  };
}

const LAYER_COLORS = [[201, 169, 110], [184, 92, 72], [96, 128, 150]];
const LAYER_COUNT = 3;
const POINTS_PER_LAYER = 160;
const LAYER_STEP_MM = 60;
const LAYER_SLOPE = 0.12;
const LAYER_SPREAD_MM = 5;
const RADIUS_MM = 210;
const COLUMN_COUNT = 12;

function round2(value) {
  return Math.round(value * 100) / 100;
}

function builtinFixture() {
  const random = splitmix64(0x0b11e5);
  const points = [];
  let id = 0;
  function push(x, y, z, [r, g, b]) {
    points.push({
      id: `p${String(id).padStart(5, '0')}`,
      position: { x: round2(x), y: round2(y), z: round2(z) },
      color: { r, g, b },
    });
    id += 1;
  }
  for (let layer = 0; layer < LAYER_COUNT; layer += 1) {
    const color = LAYER_COLORS[layer % LAYER_COLORS.length];
    const zBase = layer * LAYER_STEP_MM;
    const phase = layer * 1.37;
    for (let i = 0; i < POINTS_PER_LAYER; i += 1) {
      let x; let y; let angle;
      if (i < COLUMN_COUNT) {
        const radius = 40 + i * 15.4;
        angle = i * 1.03 + 0.6;
        x = radius * Math.cos(angle);
        y = radius * Math.sin(angle);
      } else {
        const radius = RADIUS_MM * Math.sqrt(random());
        angle = random() * Math.PI * 2;
        x = radius * Math.cos(angle);
        y = radius * Math.sin(angle);
      }
      const z = zBase + LAYER_SLOPE * x
        + (random() * 2 - 1) * LAYER_SPREAD_MM
        + Math.sin(angle * 5 + phase) * 1.8;
      push(x, y, z, color);
      if (i < 9) {
        const repeats = 1 + (i % 4);
        for (let r = 0; r < repeats; r += 1) {
          const dr = Math.round((random() * 2 - 1) * 12);
          const dg = Math.round((random() * 2 - 1) * 12);
          const db = Math.round((random() * 2 - 1) * 12);
          push(x, y, z, [
            Math.max(0, Math.min(255, color[0] + dr)),
            Math.max(0, Math.min(255, color[1] + dg)),
            Math.max(0, Math.min(255, color[2] + db)),
          ]);
        }
      }
    }
  }
  for (let i = 0; i < 12; i += 1) {
    push(330 + random() * 40, -180 + random() * 40, random() * 40, [120, 120, 120]);
  }
  return normalizePoints({
    name: 'oblique-layers (built-in)',
    units: 'mm',
    points,
  });
}

// ---------------------------------------------------------------------------
// 3D point cloud view.

function project(point, view, width, height) {
  // Simple orthographic orbit camera. Yaw about world Z, then pitch about the
  // horizontal axis; the model is normalised to the unit cube first.
  const cy = Math.cos(view.yaw);
  const sy = Math.sin(view.yaw);
  const cp = Math.cos(view.pitch);
  const sp = Math.sin(view.pitch);
  const x1 = point.x * cy - point.y * sy;
  const y1 = point.x * sy + point.y * cy;
  const y2 = y1 * cp - point.z * sp;
  const z2 = y1 * sp + point.z * cp;
  const scale = Math.min(width, height) * 0.42 * view.zoom;
  return {
    px: width / 2 + x1 * scale,
    py: height / 2 - y2 * scale,
    depth: z2,
  };
}

function normaliseWorld(points) {
  let maxRadius = 1;
  let minZ = Infinity;
  let maxZ = -Infinity;
  for (const point of points) {
    maxRadius = Math.max(maxRadius, Math.abs(point.x), Math.abs(point.y));
    minZ = Math.min(minZ, point.z);
    maxZ = Math.max(maxZ, point.z);
  }
  const zMid = (minZ + maxZ) / 2;
  const zSpan = Math.max(1, maxZ - minZ);
  return (point) => ({
    x: point.x / maxRadius,
    y: point.y / maxRadius,
    z: ((point.z - zMid) / zSpan) * 0.9,
  });
}

function drawCloud() {
  const canvas = els.cloud;
  const width = canvas.width;
  const height = canvas.height;
  const context = canvas.getContext('2d');
  context.clearRect(0, 0, width, height);
  if (!state.dataset) {
    context.fillStyle = '#5d7488';
    context.font = '13px ui-sans-serif, system-ui, sans-serif';
    context.fillText('载入点数据后显示三维点云', 16, 28);
    return;
  }

  const controls = readControls();
  const plane = planeFromControls(controls);
  const basis = planeBasis(plane.normal);
  const halfThickness = controls.thickness / 2;
  const toUnit = normaliseWorld(state.dataset.points);
  const projected = state.dataset.points.map((point) => {
    const screen = project(toUnit(point), state.view, width, height);
    const { d } = planeCoordinates(point, plane, basis);
    const inside = Math.abs(Math.round(d * 1e9) / 1e9) <= halfThickness;
    return { point, screen, inside, d };
  });

  // Plane as a translucent quad across the data bounds.
  const bounds = state.dataset.points.reduce((acc, point) => {
    const { u, v } = planeCoordinates(point, plane, basis);
    acc.minU = Math.min(acc.minU, u);
    acc.maxU = Math.max(acc.maxU, u);
    acc.minV = Math.min(acc.minV, v);
    acc.maxV = Math.max(acc.maxV, v);
    return acc;
  }, { minU: Infinity, maxU: -Infinity, minV: Infinity, maxV: -Infinity });
  const origin = plane.origin;
  const corners = [
    [-1, -1], [1, -1], [1, 1], [-1, 1],
  ].map(([du, dv]) => {
    const span = Math.max(bounds.maxU - bounds.minU, bounds.maxV - bounds.minV) / 2;
    const local = {
      x: origin.x + basis.u.x * du * span + basis.v.x * dv * span,
      y: origin.y + basis.u.y * du * span + basis.v.y * dv * span,
      z: origin.z + basis.u.z * du * span + basis.v.z * dv * span,
    };
    return project(toUnit(local), state.view, width, height);
  });

  context.save();
  context.beginPath();
  context.moveTo(corners[0].px, corners[0].py);
  for (const corner of corners.slice(1)) context.lineTo(corner.px, corner.py);
  context.closePath();
  context.fillStyle = 'rgba(217, 185, 106, 0.10)';
  context.fill();
  context.strokeStyle = 'rgba(217, 185, 106, 0.55)';
  context.lineWidth = 1.5;
  context.stroke();
  context.restore();

  // Draw outside first (dim), then inside, so the slab contents read on top.
  const ordered = [...projected].sort((a, b) => a.screen.depth - b.screen.depth);
  for (const entry of ordered) {
    const isSelected = state.selection !== null && state.selection.id === entry.point.id;
    context.beginPath();
    context.arc(entry.screen.px, entry.screen.py, entry.inside ? 2.4 : 1.5, 0, Math.PI * 2);
    if (isSelected) {
      context.fillStyle = '#ff5d7a';
      context.arc(entry.screen.px, entry.screen.py, 4.5, 0, Math.PI * 2);
    } else if (entry.inside) {
      context.fillStyle = `rgb(${entry.point.r},${entry.point.g},${entry.point.b})`;
    } else {
      context.fillStyle = 'rgba(110, 132, 150, 0.35)';
    }
    context.fill();
  }

  context.fillStyle = '#9db0c1';
  context.font = '12px ui-sans-serif, system-ui, sans-serif';
  context.fillText(`切片内 ${projected.filter((entry) => entry.inside).length} / ${projected.length}`, 12, 20);
  context.fillText(`厚度 ${controls.thickness} mm`, 12, 38);
}

// ---------------------------------------------------------------------------
// Slice image.

function rebuildSlice() {
  if (!state.dataset) return;
  const controls = readControls();
  const plane = planeFromControls(controls);
  const options = {
    thickness: controls.thickness,
    cellSize: controls.cellSize,
    display: controls.display,
    boundary: controls.boundary,
    withEmpty: controls.withEmpty,
  };
  try {
    const slice = slicePoints(state.dataset.points, plane, options);
    const raster = buildRaster(slice, {
      withEmpty: controls.withEmpty,
      scale: controls.scale,
      selection: state.selection,
    });
    state.slice = slice;
    state.raster = raster;
    els['slice'].width = raster.width;
    els['slice'].height = raster.height;
    const context = els['slice'].getContext('2d');
    const image = context.createImageData(raster.width, raster.height);
    image.data.set(raster.data);
    context.putImageData(image, 0, 0);
    els['slice-size'].textContent = `${raster.width} × ${raster.height} 像素（${slice.gridWidth} × ${slice.gridHeight} 单元）`;
    els['axis-u'].textContent = `u: ${slice.extent.minU.toFixed(2)} … ${slice.extent.maxU.toFixed(2)} mm`;
    els['axis-v'].textContent = `v: ${slice.extent.minV.toFixed(2)} … ${slice.extent.maxV.toFixed(2)} mm`;
    els['axis-d'].textContent = `d: ±${slice.halfThickness.toFixed(2)} mm`;
    updateReadout();
    for (const button of [els['export-png'], els['export-report'], els['export-csv']]) {
      button.disabled = false;
    }
  } catch (error) {
    els['readout'].textContent = `切片参数无效：${error.message}`;
  }
  drawCloud();
}

function updateReadout() {
  if (!state.slice) {
    els['readout'].textContent = '尚未载入数据。';
    return;
  }
  if (state.selection === null) {
    const lines = [];
    if (state.notice !== null) lines.push(state.notice);
    lines.push(
      `已载入 ${state.dataset.points.length} 点 · ${state.dataset.name ?? state.inputName ?? '未命名'} · 单位 ${state.dataset.units ?? '未声明'}`,
      `切片内 ${state.slice.counts.inside} 点，落在 ${state.slice.counts.cells} 个单元；空白单元 ${state.raster.emptyPixels} 个。`,
      '在样张上移动鼠标可反查像素；点击某点可锁定并高亮。',
    );
    els['readout'].textContent = lines.join('\n');
    return;
  }
  const point = state.dataset.points.find((candidate) => candidate.id === state.selection.id);
  const entry = state.slice.inside.find((candidate) => candidate.point.id === state.selection.id);
  const cell = state.raster.cellFromPointId(state.selection.id);
  if (!point || !entry || !cell) {
    els['readout'].textContent = `源点 ${state.selection.id} 不在当前切片内。`;
    return;
  }
  const cellInfo = state.raster.pixelToCell(cell.col * state.raster.scale, cell.row * state.raster.scale);
  const tied = cellInfo.kind === 'data' ? cellInfo.nearestCount : 0;
  els['readout'].textContent = [
    `源点 ${state.selection.id}`,
    `世界坐标 (${point.x.toFixed(2)}, ${point.y.toFixed(2)}, ${point.z.toFixed(2)}) mm`,
    `平面坐标 u=${entry.u.toFixed(2)} v=${entry.v.toFixed(2)}，有符号深度 d=${entry.d.toFixed(3)} mm`,
    `像素 (${cell.col}, ${cell.row})，单元 (${cell.cellU}, ${cell.cellV})，${cellInfo.kind === 'data' ? `单元内 ${cellInfo.count} 点` : '单元为空'}`,
    `${state.raster.display === 'nearest' ? `最近点同深度并列 ${tied} 点` : '数量积累模式下，该像素为单元内颜色通道之和'}`,
  ].join('\n');
}

function showTooltip(event) {
  if (!state.raster) return;
  const rect = els['slice'].getBoundingClientRect();
  const scaleX = els['slice'].width / rect.width;
  const scaleY = els['slice'].height / rect.height;
  const px = Math.floor((event.clientX - rect.left) * scaleX);
  const py = Math.floor((event.clientY - rect.top) * scaleY);
  const hit = state.raster.pixelToCell(px, py);
  if (hit.kind === 'outside') {
    els['slice-tip'].hidden = true;
    return;
  }
  const lines = [];
  if (hit.kind === 'empty') {
    lines.push(`像素 (${px}, ${py})`, '此处无数据（空白单元，非黑色）');
  } else {
    lines.push(
      `像素 (${px}, ${py}) · 单元 (${hit.cellU}, ${hit.cellV})`,
      `点数 ${hit.count}｜最近点 ${hit.nearestId}`,
      `最近深度 ${hit.nearestDepth.toFixed(3)} mm（并列 ${hit.nearestCount}）`,
      `u ${hit.uMin.toFixed(2)}…${hit.uMax.toFixed(2)} / v ${hit.vMin.toFixed(2)}…${hit.vMax.toFixed(2)} mm`,
      hit.count > 1 ? '点击可锁定并列出源点' : '点击可锁定该源点',
    );
  }
  els['slice-tip'].hidden = false;
  els['slice-tip'].textContent = lines.join('\n');
  const frame = els['slice'].parentElement.getBoundingClientRect();
  const tipWidth = 260;
  const left = Math.min(event.clientX - frame.left + 14, frame.width - tipWidth);
  els['slice-tip'].style.left = `${Math.max(0, left)}px`;
  els['slice-tip'].style.top = `${Math.max(0, event.clientY - frame.top + 14)}px`;
}

function pickAt(event) {
  if (!state.raster) return;
  const rect = els['slice'].getBoundingClientRect();
  const px = Math.floor((event.clientX - rect.left) * (els['slice'].width / rect.width));
  const py = Math.floor((event.clientY - rect.top) * (els['slice'].height / rect.height));
  const hit = state.raster.pixelToCell(px, py);
  if (hit.kind !== 'data') {
    state.selection = null;
  } else {
    const id = state.raster.display === 'nearest' ? hit.nearestId : hit.points[0];
    state.selection = { id, cellU: hit.cellU, cellV: hit.cellV };
  }
  rebuildSlice();
}

// ---------------------------------------------------------------------------
// Consistency self-checks, run in the browser.

function runChecks() {
  if (!state.dataset) return;
  const lines = [];
  const controls = readControls();
  const plane = planeFromControls(controls);
  const options = {
    thickness: controls.thickness,
    cellSize: controls.cellSize,
    display: controls.display,
    boundary: controls.boundary,
    withEmpty: controls.withEmpty,
  };
  const pass = (label) => lines.push({ status: 'pass', label });
  const fail = (label) => lines.push({ status: 'fail', label });

  // 1. Permutation invariance: reorder the dataset deterministically and
  // compare the report, PNG and CSV byte for byte.
  const random = splitmix64(0x5eed5eed);
  const shuffled = [...state.dataset.points];
  for (let i = shuffled.length - 1; i > 0; i -= 1) {
    const j = Math.floor(random() * (i + 1));
    [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
  }
  const first = buildReport(state.dataset.points, plane, options, state.dataset);
  const second = buildReport(shuffled, plane, options, state.dataset);
  const firstPng = encodePng(first.raster.width, first.raster.height, first.raster.data);
  const secondPng = encodePng(second.raster.width, second.raster.height, second.raster.data);
  if (datasetDigest(state.dataset.points) === datasetDigest(shuffled)) pass('数据集内容摘要在乱序后不变');
  else fail('数据集内容摘要随输入排列改变');
  if (stableStringify(first.report) === stableStringify(second.report)) pass('报告逐字节一致');
  else fail('报告随输入排列改变');
  if (reportCsv(first.report) === reportCsv(second.report)) pass('反查表 CSV 逐字节一致');
  else fail('反查表 CSV 随输入排列改变');
  if (firstPng.length === secondPng.length && firstPng.every((byte, index) => byte === secondPng[index])) {
    pass('PNG 逐字节一致');
  } else {
    fail('PNG 随输入排列改变');
  }

  // 2. Boundary audit: inclusive - exclusive must equal the count of points
  // exactly on the boundary, and every such point must be listed.
  const audit = first.report.boundaryAudit;
  const inclusive = first.report.statistics.insidePoints;
  const exclusive = buildReport(state.dataset.points, plane, { ...options, boundary: 'exclusive' }, state.dataset).report.statistics.insidePoints;
  const onBoundary = boundaryPoints(state.dataset.points, plane, options);
  if (inclusive - exclusive === onBoundary.length && audit.pointsOnBoundary.length === onBoundary.length) {
    pass(`边界复核：纳入 ${inclusive}，排除 ${exclusive}，边界点 ${onBoundary.length}（逐点列出）`);
  } else {
    fail(`边界复核不一致：纳入 ${inclusive}，排除 ${exclusive}，边界点 ${onBoundary.length}`);
  }

  // 3. Empty cells are never black and are distinguishable from data.
  let emptyBlack = 0;
  let emptyCount = 0;
  if (controls.withEmpty === 'gap') {
    for (let py = 0; py < first.raster.height; py += 1) {
      for (let px = 0; px < first.raster.width; px += 1) {
        const hit = first.raster.pixelToCell(px, py);
        if (hit.kind !== 'empty') continue;
        emptyCount += 1;
        if (hit.pixel.a === 255 && hit.pixel.r === 0 && hit.pixel.g === 0 && hit.pixel.b === 0) emptyBlack += 1;
      }
    }
  } else {
    emptyCount = first.raster.emptyPixels;
    emptyBlack = 0;
  }
  if (emptyBlack === 0) pass(`空白单元 ${emptyCount} 个，均未被画成不透明黑色`);
  else fail(`有 ${emptyBlack} 个空白单元被画成黑色`);

  // 4. Reverse lookup round-trip for every point in the slice.
  let mismatched = 0;
  for (const entry of first.slice.inside) {
    const cell = first.raster.cellFromPointId(entry.point.id);
    if (!cell) {
      mismatched += 1;
      continue;
    }
    const hit = first.raster.pixelToCell(cell.col * first.raster.scale, cell.row * first.raster.scale);
    if (hit.kind !== 'data' || !hit.points.includes(entry.point.id)) mismatched += 1;
  }
  if (mismatched === 0) pass(`反查往返：${first.slice.inside.length} 个切片内点均可由像素找回`);
  else fail(`反查往返失败 ${mismatched} 个点`);

  // 5. Moving the plane and changing thickness must change the selection.
  const movedPlane = planeFromAngles({ ...controls.origin, z: controls.origin.z + controls.thickness }, controls.az, controls.el);
  const moved = buildReport(state.dataset.points, movedPlane, options, state.dataset);
  if (moved.report.statistics.insidePoints !== inclusive) pass(`平移一个厚度后切片内点数变化：${inclusive} → ${moved.report.statistics.insidePoints}`);
  else lines.push({ status: 'warn', label: '平移一个厚度后点数未变（数据可能过于均匀或厚度过大）' });
  for (const factor of [0.5, 2]) {
    const thicker = buildReport(state.dataset.points, plane, { ...options, thickness: controls.thickness * factor }, state.dataset);
    if (thicker.report.statistics.insidePoints !== inclusive) {
      pass(`厚度 ×${factor}：切片内 ${inclusive} → ${thicker.report.statistics.insidePoints}`);
    } else {
      lines.push({ status: 'warn', label: `厚度 ×${factor} 时切片内点数未变` });
    }
  }

  // 6. Repeated samples: stacked points in one cell must be counted, and the
  // count-mode image must reflect the accumulation.
  const repeatedCell = first.slice.cells.reduce((best, cell) => (best === null || cell.count > best.count ? cell : best), null);
  if (repeatedCell && repeatedCell.count > 1) {
    pass(`重复样本：单元 (${repeatedCell.cellU}, ${repeatedCell.cellV}) 含 ${repeatedCell.count} 点，最近点并列 ${repeatedCell.nearestCount}`);
  } else {
    lines.push({ status: 'warn', label: '当前切片没有重合样本，可移动平面到斜层柱状位置再试' });
  }

  els['checks'].replaceChildren(...lines.map((entry) => {
    const div = document.createElement('div');
    div.className = entry.status;
    div.textContent = `[${entry.status === 'pass' ? '通过' : entry.status === 'warn' ? '提示' : '失败'}] ${entry.label}`;
    return div;
  }));
}

// ---------------------------------------------------------------------------
// Exports.

function download(filename, content, type) {
  const blob = new Blob([content], { type });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(url), 0);
}

function exportSlicePng() {
  if (!state.raster) return;
  const png = encodePng(state.raster.width, state.raster.height, state.raster.data);
  download('slice.png', png, 'image/png');
}

function exportReport() {
  if (!state.dataset) return;
  const controls = readControls();
  const { report } = buildReport(
    state.dataset.points,
    planeFromControls(controls),
    {
      thickness: controls.thickness,
      cellSize: controls.cellSize,
      display: controls.display,
      boundary: controls.boundary,
      withEmpty: controls.withEmpty,
      scale: controls.scale,
    },
    state.dataset,
  );
  download('report.json', `${stableStringify(report)}\n`, 'application/json');
}

function exportCsv() {
  if (!state.dataset) return;
  const controls = readControls();
  const { report } = buildReport(
    state.dataset.points,
    planeFromControls(controls),
    {
      thickness: controls.thickness,
      cellSize: controls.cellSize,
      display: controls.display,
      boundary: controls.boundary,
      withEmpty: controls.withEmpty,
      scale: controls.scale,
    },
    state.dataset,
  );
  download('provenance.csv', reportCsv(report), 'text/csv');
}

// ---------------------------------------------------------------------------
// Input handling.

function setDataset(dataset, filename) {
  state.dataset = dataset;
  state.originalPoints = dataset.points;
  state.inputName = filename;
  state.selection = null;
  state.shuffled = false;
  state.notice = null;
  els['shuffle'].disabled = dataset.points.length < 2;
  els['run-checks'].disabled = false;
  els['export-report'].disabled = false;
  els['export-csv'].disabled = false;
  els['export-png'].disabled = false;
  rebuildSlice();
}

function shuffleDataset() {
  if (!state.dataset) return;
  state.shuffled = !state.shuffled;
  if (!state.shuffled) {
    state.dataset = { ...state.dataset, points: state.originalPoints };
  } else {
    const random = splitmix64(0x5eed5eed);
    const points = [...state.originalPoints];
    for (let i = points.length - 1; i > 0; i -= 1) {
      const j = Math.floor(random() * (i + 1));
      [points[i], points[j]] = [points[j], points[i]];
    }
    state.dataset = { ...state.dataset, points };
  }
  state.selection = null;
  state.notice = state.shuffled
    ? '输入排列已打乱（数据内容不变）；导出结果应与原排列逐字节一致。'
    : '已恢复原始输入排列。';
  rebuildSlice();
}

function bindControlSync() {
  const pairs = [
    ['origin-x', 'origin-x-num'], ['origin-y', 'origin-y-num'], ['origin-z', 'origin-z-num'],
    ['az', 'az-num'], ['el', 'el-num'], ['thickness', 'thickness-num'], ['cell', 'cell-num'],
  ];
  for (const [range, numeric] of pairs) {
    const rangeEl = document.getElementById(range);
    const numEl = document.getElementById(numeric);
    const key = range;
    rangeEl.addEventListener('input', () => {
      numEl.value = rangeEl.value;
      updateOutputs(key);
      rebuildSlice();
    });
    numEl.addEventListener('input', () => {
      if (!Number.isFinite(Number(numEl.value))) return;
      rangeEl.value = numEl.value;
      updateOutputs(key);
      rebuildSlice();
    });
    updateOutputs(key);
  }
  for (const element of document.querySelectorAll('input[name="display"], input[name="boundary"]')) {
    element.addEventListener('change', rebuildSlice);
  }
  els['empty'].addEventListener('change', rebuildSlice);
  els['scale'].addEventListener('change', rebuildSlice);

  function updateOutputs(key) {
    const output = document.querySelector(`output[data-for="${key}"]`);
    if (!output) return;
    output.textContent = document.getElementById(key).value;
  }
}

function bindViewer() {
  let dragging = false;
  let lastX = 0;
  let lastY = 0;
  els['cloud'].addEventListener('pointerdown', (event) => {
    dragging = true;
    lastX = event.clientX;
    lastY = event.clientY;
    els['cloud'].setPointerCapture(event.pointerId);
  });
  els['cloud'].addEventListener('pointermove', (event) => {
    if (!dragging) return;
    state.view.yaw += (event.clientX - lastX) * 0.008;
    state.view.pitch = Math.max(-1.4, Math.min(1.4, state.view.pitch + (event.clientY - lastY) * 0.008));
    lastX = event.clientX;
    lastY = event.clientY;
    drawCloud();
  });
  els['cloud'].addEventListener('pointerup', (event) => {
    dragging = false;
    els['cloud'].releasePointerCapture(event.pointerId);
  });
  els['cloud'].addEventListener('wheel', (event) => {
    event.preventDefault();
    state.view.zoom = Math.max(0.4, Math.min(3, state.view.zoom * (event.deltaY > 0 ? 0.92 : 1.08)));
    drawCloud();
  }, { passive: false });

  els['slice'].addEventListener('pointermove', showTooltip);
  els['slice'].addEventListener('pointerleave', () => {
    els['slice-tip'].hidden = true;
  });
  els['slice'].addEventListener('click', pickAt);
}

function bindDataset() {
  els['file'].addEventListener('change', async (event) => {
    const file = event.target.files[0];
    if (!file) return;
    try {
      const text = await file.text();
      const dataset = parsePointFile(text, file.name);
      if (!dataset.name) dataset.name = file.name;
      setDataset(dataset, file.name);
    } catch (error) {
      els['readout'].textContent = `无法读取点数据：${error.message}`;
    }
  });
  els['load-fixture'].addEventListener('click', () => {
    const dataset = builtinFixture();
    setDataset(dataset, '内置斜层样本');
  });
  els['shuffle'].addEventListener('click', shuffleDataset);
  els['run-checks'].addEventListener('click', runChecks);
  els['export-png'].addEventListener('click', exportSlicePng);
  els['export-report'].addEventListener('click', exportReport);
  els['export-csv'].addEventListener('click', exportCsv);
}

// Controls start disabled until a data set exists.
for (const id of ['shuffle', 'export-png', 'export-report', 'export-csv', 'run-checks']) {
  els[id].disabled = true;
}

bindControlSync();
bindViewer();
bindDataset();
drawCloud();

// Expose a tiny surface for the browser-side test harness. The module itself
// exports nothing, so importing it has no side effects in Node.
window.__sliceViewer = {
  builtinFixture,
  setDataset,
  readControls,
  runChecks,
  state,
};
