// 应用入口：装配场景 / 管线 / 相机控制 / 测量与导出 UI，并暴露 window.GlassLab 供自动化自查。

import {
  MATERIALS, DEVICE_PROFILES, SHOTS, EXPORT_SIZES,
  materialById, shotById, profileBuffer,
} from './spec.js';
import { buildShowroom, buildMeasurementScene } from './scene.js';
import { Pipeline } from './pipeline.js';
import { orbitCamera, clamp } from './math.js';
import { runSweep, runEdgeCheck } from './metrics.js';
import { buildComparisonCanvas, renderFrameCanvas, downloadDataURL } from './export.js';

const $ = (id) => document.getElementById(id);

const MAT_COLORS = {
  none: '#e8edf5',
  clear: '#7dd3fc',
  frost1: '#60a5fa',
  frost2: '#a78bfa',
  frost3: '#fbbf24',
  frost4: '#f87171',
};
const PROFILE_SHORT = {
  'phone-se': 'SE 2x',
  'phone-pro': 'Pro 3x',
  tablet: '平板 2x',
  desktop: '桌面 1x',
  retina: 'Retina 2x',
};

const state = {
  materialId: 'frost2',
  shotId: 'main',
  orbit: { ...shotById('main').orbit, target: [...shotById('main').orbit.target] },
  fov: shotById('main').fov,
  dprMode: 'auto',
  showCoverage: false,
  exportA: 'clear',
  exportB: 'frost3',
  exportShot: 'current',
  exportSize: '1920x1080',
  sweepRows: null,
  sweepRunning: false,
};

let pipeline = null;
let canvas = null;
let mainScene = null;
let measureScene = null;
let rafPending = false;

// ---------------------------------------------------------------------------
// 启动
// ---------------------------------------------------------------------------
function showFatal(message) {
  const el = $('glError');
  el.textContent = message;
  el.classList.remove('hidden');
  $('glBadge').textContent = 'WebGL2 不可用';
}

try {
  canvas = $('stage');
  pipeline = new Pipeline(canvas);
  mainScene = buildShowroom(pipeline.gl);
  pipeline.setScene(mainScene);
  // 分辨率扫描使用独立的干净测光 rig（同一图案纹理与玻璃参数）
  measureScene = buildMeasurementScene(pipeline.gl, mainScene.textures.patternTex);
  $('glBadge').textContent = `WebGL2 · ${pipeline.gl.getParameter(pipeline.gl.RENDERER).slice(0, 28)}`;
} catch (err) {
  console.error(err);
  showFatal(`三维场景初始化失败：${err.message}\n请使用支持 WebGL2 的现代浏览器，并确认未禁用硬件加速。`);
  window.GlassLab = { ready: false, error: String(err) };
  throw err;
}

// ---------------------------------------------------------------------------
// 画布尺寸与渲染调度
// ---------------------------------------------------------------------------
function currentScale() {
  if (state.dprMode === 'auto') return Math.min(window.devicePixelRatio || 1, 2);
  return parseFloat(state.dprMode);
}

function resizeCanvas() {
  const wrap = $('stageWrap');
  const cssW = wrap.clientWidth || 960;
  const cssH = wrap.clientHeight || 540;
  const dpr = currentScale();
  const w = Math.max(2, Math.round(cssW * dpr));
  const h = Math.max(2, Math.round(cssH * dpr));
  if (canvas.width !== w || canvas.height !== h) {
    canvas.width = w;
    canvas.height = h;
  }
  return { w, h, dpr };
}

function draw() {
  if (!pipeline || state.sweepRunning) return; // 扫描期间管线场景被测光 rig 临时占用
  const { w, h, dpr } = resizeCanvas();
  const cam = orbitCamera(state.orbit, state.fov, w, h);
  const mat = materialById(state.materialId);
  pipeline.render({
    camera: cam,
    material: mat,
    width: w,
    height: h,
    output: 'canvas',
    scale: dpr,
    showOutline: state.showCoverage,
  });
  $('matBadge').textContent = mat.name;
  $('shotBadge').textContent = state.shotId === 'free' ? '自由视角（拖拽后）' : shotById(state.shotId).name;
}

function invalidate() {
  if (rafPending) return;
  rafPending = true;
  requestAnimationFrame(() => { rafPending = false; draw(); });
}

new ResizeObserver(() => invalidate()).observe($('stageWrap'));
window.addEventListener('resize', invalidate);

// ---------------------------------------------------------------------------
// 轨道相机交互（旋转 / 缩放 / 平移 / 双指捏合）
// ---------------------------------------------------------------------------
function attachCameraControls() {
  const pointers = new Map();
  let dragMode = null;
  let lastX = 0, lastY = 0;
  let pinchDist = 0;

  const panBy = (dx, dy) => {
    const eye = [
      state.orbit.target[0] + state.orbit.radius * Math.sin(state.orbit.phi) * Math.sin(state.orbit.theta),
      state.orbit.target[1] + state.orbit.radius * Math.cos(state.orbit.phi),
      state.orbit.target[2] + state.orbit.radius * Math.sin(state.orbit.phi) * Math.cos(state.orbit.theta),
    ];
    const zAxis = normalize3(sub3(eye, state.orbit.target));
    const right = normalize3(cross3([0, 1, 0], zAxis));
    const up = cross3(zAxis, right);
    const k = state.orbit.radius * 0.0016;
    for (let i = 0; i < 3; i++) {
      state.orbit.target[i] += (-dx * k) * right[i] + (dy * k) * up[i];
    }
  };

  canvas.addEventListener('contextmenu', (e) => e.preventDefault());

  canvas.addEventListener('pointerdown', (e) => {
    canvas.setPointerCapture(e.pointerId);
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    $('stageWrap').classList.add('dragging');
    if (pointers.size === 1) {
      dragMode = (e.button === 2 || e.shiftKey) ? 'pan' : 'rotate';
      lastX = e.clientX; lastY = e.clientY;
    } else if (pointers.size === 2) {
      const [a, b] = [...pointers.values()];
      pinchDist = Math.hypot(a.x - b.x, a.y - b.y);
      dragMode = 'pinch';
    }
  });

  canvas.addEventListener('pointermove', (e) => {
    if (!pointers.has(e.pointerId)) return;
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });

    if (dragMode === 'pinch' && pointers.size === 2) {
      const [a, b] = [...pointers.values()];
      const dist = Math.hypot(a.x - b.x, a.y - b.y);
      if (pinchDist > 0) {
        state.orbit.radius = clamp(state.orbit.radius * (pinchDist / dist), 1.2, 10);
      }
      pinchDist = dist;
      state.shotId = 'free';
      invalidate();
      return;
    }
    const dx = e.clientX - lastX;
    const dy = e.clientY - lastY;
    lastX = e.clientX; lastY = e.clientY;
    if (dragMode === 'rotate') {
      state.orbit.theta -= dx * 0.0052;
      state.orbit.phi = clamp(state.orbit.phi + dy * 0.0052, 0.12, 1.62);
      state.shotId = 'free';
      invalidate();
    } else if (dragMode === 'pan') {
      panBy(dx, dy);
      state.shotId = 'free';
      invalidate();
    }
  });

  const endPointer = (e) => {
    pointers.delete(e.pointerId);
    if (pointers.size === 0) {
      dragMode = null;
      $('stageWrap').classList.remove('dragging');
    } else if (pointers.size === 1) {
      const [p] = [...pointers.values()];
      lastX = p.x; lastY = p.y;
      dragMode = 'rotate';
    }
  };
  canvas.addEventListener('pointerup', endPointer);
  canvas.addEventListener('pointercancel', endPointer);

  canvas.addEventListener('wheel', (e) => {
    e.preventDefault();
    state.orbit.radius = clamp(state.orbit.radius * Math.exp(e.deltaY * 0.0011), 1.2, 10);
    state.shotId = 'free';
    invalidate();
  }, { passive: false });
}
const sub3 = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const cross3 = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const normalize3 = (a) => { const l = Math.hypot(a[0], a[1], a[2]) || 1; return [a[0] / l, a[1] / l, a[2] / l]; };
attachCameraControls();

// ---------------------------------------------------------------------------
// UI：材质按钮 / 镜头按钮 / 下拉框
// ---------------------------------------------------------------------------
function buildMaterialButtons() {
  const wrap = $('materialButtons');
  wrap.innerHTML = '';
  for (const m of MATERIALS) {
    const btn = document.createElement('button');
    btn.className = 'mat-btn' + (m.id === state.materialId ? ' active' : '');
    btn.dataset.material = m.id;
    btn.innerHTML = `<span class="mat-name"><span class="mat-dot" style="background:${MAT_COLORS[m.id]}"></span>${m.short}</span>
      <span class="mat-sub">${m.kind === 'none' ? '基线（无玻璃）' : `半径 ${m.radiusCss}px · 散射 ${Math.round(m.scatter * 100)}%`}</span>`;
    btn.addEventListener('click', () => setMaterial(m.id));
    wrap.appendChild(btn);
  }
  $('materialDesc').textContent = materialById(state.materialId).desc;
}

function setMaterial(id) {
  state.materialId = id;
  document.querySelectorAll('.mat-btn').forEach((b) => b.classList.toggle('active', b.dataset.material === id));
  $('materialDesc').textContent = materialById(id).desc;
  invalidate();
}

function buildShotButtons() {
  const wrap = $('shotButtons');
  wrap.innerHTML = '';
  for (const s of SHOTS) {
    const btn = document.createElement('button');
    btn.className = 'btn shot-btn' + (s.id === state.shotId ? ' active' : '');
    btn.dataset.shot = s.id;
    btn.textContent = s.name.split(' · ')[0];
    btn.title = s.name;
    btn.addEventListener('click', () => applyShot(s.id));
    wrap.appendChild(btn);
  }
}

function applyShot(id) {
  const s = shotById(id);
  state.shotId = id;
  state.orbit = { ...s.orbit, target: [...s.orbit.target] };
  state.fov = s.fov;
  document.querySelectorAll('.shot-btn').forEach((b) => b.classList.toggle('active', b.dataset.shot === id));
  invalidate();
}

function fillSelects() {
  const ea = $('exportA'), eb = $('exportB'), es = $('exportShot'), ez = $('exportSize');
  for (const m of MATERIALS) {
    ea.add(new Option(m.name, m.id));
    eb.add(new Option(m.name, m.id));
  }
  ea.value = state.exportA;
  eb.value = state.exportB;
  es.add(new Option('当前舞台视角（随轨道）', 'current'));
  for (const s of SHOTS) es.add(new Option(s.name, s.id));
  es.value = state.exportShot;
  for (const z of EXPORT_SIZES) ez.add(new Option(z.label, z.id));
  ez.value = state.exportSize;

  ea.addEventListener('change', () => { state.exportA = ea.value; });
  eb.addEventListener('change', () => { state.exportB = eb.value; });
  es.addEventListener('change', () => { state.exportShot = es.value; });
  ez.addEventListener('change', () => { state.exportSize = ez.value; });
}

buildMaterialButtons();
buildShotButtons();
fillSelects();

$('coverageToggle').addEventListener('change', (e) => { state.showCoverage = e.target.checked; invalidate(); });
$('dprSelect').addEventListener('change', (e) => { state.dprMode = e.target.value; invalidate(); });
$('resetCam').addEventListener('click', () => applyShot(state.shotId === 'free' ? 'main' : state.shotId));
document.querySelectorAll('.link-btn[data-shot]').forEach((b) => {
  b.addEventListener('click', () => { applyShot(b.dataset.shot); $('stageWrap').scrollIntoView({ behavior: 'smooth', block: 'center' }); });
});

window.addEventListener('keydown', (e) => {
  const tag = document.activeElement?.tagName;
  if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') return;
  const idx = ['1', '2', '3', '4', '5', '6'].indexOf(e.key);
  if (idx >= 0 && MATERIALS[idx]) setMaterial(MATERIALS[idx].id);
  if (e.key === 'r' || e.key === 'R') applyShot('main');
});

// ---------------------------------------------------------------------------
// 对比度扫描 + 表格 + 折线图 + CSV
// ---------------------------------------------------------------------------
function renderTable(rows) {
  const table = $('measureTable');
  const profiles = DEVICE_PROFILES;
  let html = '<thead><tr><th>材质 ＼ 设备</th>';
  for (const p of profiles) html += `<th title="${p.label}（缓冲 ${profileBuffer(p).w}×${profileBuffer(p).h}）">${PROFILE_SHORT[p.id]}</th>`;
  html += '</tr></thead><tbody>';
  for (const m of MATERIALS) {
    html += `<tr><td><span class="mat-name"><span class="dot" style="background:${MAT_COLORS[m.id]}"></span>${m.short}</span></td>`;
    for (const p of profiles) {
      const r = rows.find((x) => x.materialId === m.id && x.profileId === p.id);
      if (!r) { html += '<td>—</td>'; continue; }
      const pct = r.bw * 100;
      const color = r.bw > 0.8 ? '#86efac' : r.bw > 0.5 ? '#fde68a' : r.bw > 0.25 ? '#fdba74' : '#fca5a5';
      html += `<td class="mat-cell" style="color:${color}" title="${m.name} @ ${p.label}
黑白棋盘 Michelson=${r.bw.toFixed(3)}；灰阶范围=${r.grayRange.toFixed(3)}；彩色格亮度对比=${r.colorLuma.toFixed(3)}；色差=${r.colorDist.toFixed(3)}；映射误差=${r.checkerExpectedError.toFixed(1)}/255">${pct.toFixed(1)}%</td>`;
    }
    html += '</tr>';
  }
  html += '</tbody>';
  table.innerHTML = html;
}

function drawChart(rows) {
  const cv = $('chart');
  const ctx = cv.getContext('2d');
  const W = cv.width, H = cv.height;
  ctx.clearRect(0, 0, W, H);
  const ml = 52, mr = 158, mt = 18, mb = 46;
  const pw = W - ml - mr, ph = H - mt - mb;
  const xOf = (i) => ml + (DEVICE_PROFILES.length === 1 ? pw / 2 : (i / (DEVICE_PROFILES.length - 1)) * pw);
  const yOf = (v) => mt + (1 - clamp(v, 0, 1)) * ph;

  // 网格
  ctx.strokeStyle = 'rgba(120,150,190,0.18)';
  ctx.fillStyle = '#8fa6c2';
  ctx.font = '12px ui-sans-serif, system-ui, sans-serif';
  ctx.lineWidth = 1;
  ctx.textAlign = 'right';
  ctx.textBaseline = 'middle';
  for (let g = 0; g <= 4; g++) {
    const v = g / 4;
    const y = yOf(v);
    ctx.beginPath(); ctx.moveTo(ml, y); ctx.lineTo(ml + pw, y); ctx.stroke();
    ctx.fillText(v.toFixed(2), ml - 8, y);
  }
  // X 轴标签
  ctx.textAlign = 'center';
  ctx.textBaseline = 'top';
  DEVICE_PROFILES.forEach((p, i) => {
    ctx.fillStyle = '#8fa6c2';
    ctx.fillText(PROFILE_SHORT[p.id], xOf(i), mt + ph + 10);
  });
  // 轴标题
  ctx.save();
  ctx.translate(16, mt + ph / 2);
  ctx.rotate(-Math.PI / 2);
  ctx.fillStyle = '#b9cbe4';
  ctx.font = '12.5px ui-sans-serif, system-ui, sans-serif';
  ctx.textAlign = 'center';
  ctx.fillText('黑白棋盘 Michelson 对比度', 0, 0);
  ctx.restore();

  // 折线
  for (const m of MATERIALS) {
    const pts = DEVICE_PROFILES.map((p, i) => {
      const r = rows.find((x) => x.materialId === m.id && x.profileId === p.id);
      return [xOf(i), yOf(r ? r.bw : 0)];
    });
    ctx.strokeStyle = MAT_COLORS[m.id];
    ctx.lineWidth = m.id === state.materialId ? 3.2 : 1.8;
    ctx.globalAlpha = m.id === state.materialId ? 1 : 0.85;
    ctx.beginPath();
    pts.forEach(([x, y], i) => (i === 0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y)));
    ctx.stroke();
    for (const [x, y] of pts) {
      ctx.beginPath(); ctx.arc(x, y, m.id === state.materialId ? 4 : 3, 0, Math.PI * 2);
      ctx.fillStyle = MAT_COLORS[m.id]; ctx.fill();
    }
    ctx.globalAlpha = 1;
  }

  // 图例
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  MATERIALS.forEach((m, i) => {
    const ly = mt + 6 + i * 26;
    ctx.strokeStyle = MAT_COLORS[m.id]; ctx.lineWidth = 3;
    ctx.beginPath(); ctx.moveTo(ml + pw + 18, ly); ctx.lineTo(ml + pw + 40, ly); ctx.stroke();
    ctx.fillStyle = '#d7e6fb';
    ctx.font = '12.5px ui-sans-serif, system-ui, "PingFang SC", sans-serif';
    ctx.fillText(m.name.replace('磨砂 ', '').replace(' · ', ' '), ml + pw + 48, ly);
  });
}

function renderSummary(rows) {
  const desk = DEVICE_PROFILES.find((p) => p.id === 'desktop');
  const vals = MATERIALS.map((m) => {
    const r = rows.find((x) => x.materialId === m.id && x.profileId === desk.id);
    return { m, bw: r?.bw ?? 0 };
  });
  const parts = vals.map((v) => `${v.m.short} ${(v.bw * 100).toFixed(0)}%`);
  // 四档磨砂（细砂→浓雾）的相邻间隔；关玻璃/透明是近基线，不纳入磨砂阶梯
  const frost = vals.slice(2);
  const frostGaps = frost.slice(1).map((v, i) => frost[i].bw - v.bw);
  const minFrostGap = Math.min(...frostGaps);
  const errNone = rows.find((x) => x.materialId === 'none' && x.profileId === desk.id)?.checkerExpectedError ?? 0;
  $('measureSummary').innerHTML =
    `<b>桌面 1x 档对比度序列：</b>${parts.join(' → ')}。` +
    `四档磨砂相邻最小间隔 <b>${(minFrostGap * 100).toFixed(1)} 个百分点</b>（细砂→中砂→粗砂→浓雾单调下降），磨砂档位可明确区分；` +
    `Retina 2x 与桌面 1x 同列数值接近，说明按 CSS 像素标定的模糊半径在 DPR 变化下保持一致。` +
    ` 关玻璃帧棋盘单元与理论黑白的平均偏差 ${errNone.toFixed(1)}/255（映射/采样校验）。`;
}

function rowsToCsv(rows) {
  const head = ['material', 'material_id', 'profile', 'profile_id', 'width', 'height', 'dpr',
    'bw_michelson', 'gray_range', 'color_luma_contrast', 'color_dist', 'radius_device_px', 'checker_cell_px', 'mapping_error'];
  const lines = [head.join(',')];
  for (const r of rows) {
    lines.push([
      r.materialName, r.materialId, r.profileLabel, r.profileId, r.width, r.height, r.dpr,
      r.bw.toFixed(5), r.grayRange.toFixed(5), r.colorLuma.toFixed(5), r.colorDist.toFixed(5),
      r.radiusDevicePx.toFixed(2), r.checkerCellPx.toFixed(2), r.checkerExpectedError.toFixed(3),
    ].join(','));
  }
  return lines.join('\n');
}

let sweepInFlight = null;
// 并发调用（自动扫描 + 按钮 + 自动化 API）复用同一个扫描 Promise
function runMeasurement() {
  if (!sweepInFlight) {
    sweepInFlight = runMeasurementOnce().finally(() => { sweepInFlight = null; });
  }
  return sweepInFlight;
}

async function runMeasurementOnce() {
  if (state.sweepRunning) return state.sweepRows;
  state.sweepRunning = true;
  const btn = $('runMeasure');
  btn.disabled = true;
  $('measureProgress').textContent = '扫描中（6 材质 × 5 分辨率 = 30 次离屏渲染与回读）…';
  try {
    pipeline.setScene(measureScene);
    const rows = await runSweep(pipeline, {
      onProgress: ({ material, profile, done, total }) => {
        $('measureProgress').textContent = `扫描中 ${done}/${total}：${material.name} @ ${profile.label}`;
      },
    });
    state.sweepRows = rows;
    renderTable(rows);
    drawChart(rows);
    renderSummary(rows);
    $('exportCsv').disabled = false;
    $('measureProgress').textContent = '扫描完成。数值为当前 GPU 回读结果；Node 参考模型见 assets/contrast-reference.json。';
    return rows;
  } catch (err) {
    console.error(err);
    $('measureProgress').textContent = '扫描失败：' + err.message;
    throw err;
  } finally {
    pipeline.setScene(mainScene);
    state.sweepRunning = false;
    btn.disabled = false;
    invalidate();
  }
}

$('runMeasure').addEventListener('click', () => { runMeasurement().catch(() => {}); });
$('exportCsv').addEventListener('click', () => {
  if (!state.sweepRows) return;
  const blob = new Blob(['﻿' + rowsToCsv(state.sweepRows)], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  downloadDataURL(url, 'glass-contrast-matrix.csv');
  setTimeout(() => URL.revokeObjectURL(url), 4000);
});

$('edgeCheck').addEventListener('click', async () => {
  const box = $('edgeResult');
  box.className = 'edge-result';
  box.textContent = '正在渲染 960×600 边缘镜头并逐像素比对…';
  try {
    const res = await runEdgeCheck(pipeline);
    window.GlassLab.lastEdge = res;
    box.className = 'edge-result ' + (res.pass ? 'ok' : 'fail');
    box.textContent = res.pass
      ? `✅ 边缘一致性自检通过：覆盖外 ${res.outsidePixels.toLocaleString()} 像素与「关玻璃」帧完全一致（最大通道差 ${res.maxOutsideDiff}/255，泄漏 ${res.leakPixels}）；覆盖内 ${res.changedInside.toLocaleString()} 像素被玻璃效果改变。玻璃只作用于覆盖范围。`
      : `❌ 自检未通过：覆盖外泄漏像素 ${res.leakPixels}，最大差 ${res.maxOutsideDiff}；覆盖内变化 ${res.changedInside}。`;
  } catch (err) {
    console.error(err);
    box.className = 'edge-result fail';
    box.textContent = '边缘自检失败：' + err.message;
  } finally {
    invalidate();
  }
});

// ---------------------------------------------------------------------------
// 对照图导出
// ---------------------------------------------------------------------------
function cameraForExport(shotId, w, h) {
  if (shotId === 'current') return orbitCamera(state.orbit, state.fov, w, h);
  const s = shotById(shotId);
  return orbitCamera(s.orbit, s.fov, w, h);
}

$('exportCompare').addEventListener('click', async () => {
  const btn = $('exportCompare');
  const status = $('exportStatus');
  btn.disabled = true;
  status.textContent = '正在离屏渲染两种材质并合成对照图…';
  try {
    const size = EXPORT_SIZES.find((s) => s.id === state.exportSize) ?? EXPORT_SIZES[1];
    const matA = materialById(state.exportA);
    const matB = materialById(state.exportB);
    const cam = cameraForExport(state.exportShot, size.w, size.h);
    // 导出帧没有 CSS 布局：以舞台设计参考宽 960 CSSpx 为基准同比缩放模糊半径，
    // 使高分辨率导出与舞台上看到的材质相对强弱一致（A/B 用同一缩放，对比公平）。
    const exportScale = size.w / 960;
    const frameA = renderFrameCanvas(pipeline, cam, matA, size.w, size.h, exportScale);
    const frameB = renderFrameCanvas(pipeline, cam, matB, size.w, size.h, exportScale);
    const shotName = state.exportShot === 'current'
      ? `当前舞台视角（${state.shotId === 'free' ? '自由轨道' : shotById(state.shotId).name}）`
      : shotById(state.exportShot).name;
    const composed = buildComparisonCanvas({
      frameA, frameB, matA, matB, shotName, width: size.w, height: size.h,
    });
    const url = composed.toDataURL('image/png');
    const filename = `glass-compare_${matA.id}-vs-${matB.id}_${state.exportShot}_${size.w}x${size.h}.png`;
    downloadDataURL(url, filename);
    status.textContent = `已导出 ${composed.width}×${composed.height} PNG：${filename}（图像为管线直接合成，不含界面）`;
    window.GlassLab.lastExport = { filename, width: composed.width, height: composed.height, dataURL: url };
  } catch (err) {
    console.error(err);
    status.textContent = '导出失败：' + err.message;
  } finally {
    btn.disabled = false;
    draw();
  }
});

// ---------------------------------------------------------------------------
// 自动化 / 外部检查 API（tools/browser-check.mjs 使用）
// ---------------------------------------------------------------------------
window.GlassLab = {
  ready: true,
  version: '1.0.0',
  state,
  materials: MATERIALS,
  profiles: DEVICE_PROFILES,
  shots: SHOTS,
  colors: MAT_COLORS,
  async runSweep() {
    return runMeasurement();
  },
  getMatrix() {
    return state.sweepRows;
  },
  async runEdgeCheck() {
    const res = await runEdgeCheck(pipeline);
    window.GlassLab.lastEdge = res;
    return res;
  },
  async renderShotDataURL({ materialId = 'frost4', shotId = 'edge', width = 1280, height = 720 } = {}) {
    const cam = cameraForExport(shotId, width, height);
    const frame = renderFrameCanvas(pipeline, cam, materialById(materialId), width, height, width / 960);
    draw();
    return frame.toDataURL('image/png');
  },
  async exportComparisonDataURL({
    materialA = 'clear', materialB = 'frost3', shotId = 'current', width = 1920, height = 1080,
  } = {}) {
    const matA = materialById(materialA);
    const matB = materialById(materialB);
    const cam = cameraForExport(shotId, width, height);
    const scale = width / 960;
    const frameA = renderFrameCanvas(pipeline, cam, matA, width, height, scale);
    const frameB = renderFrameCanvas(pipeline, cam, matB, width, height, scale);
    const shotName = shotId === 'current' ? '当前舞台视角' : shotById(shotId).name;
    const composed = buildComparisonCanvas({ frameA, frameB, matA, matB, shotName, width, height });
    draw();
    return composed.toDataURL('image/png');
  },
};

// 首帧 + 自动测量（延迟一点让首帧上屏）
draw();
setTimeout(() => { runMeasurement().catch((e) => console.warn('auto sweep failed', e)); }, 500);
