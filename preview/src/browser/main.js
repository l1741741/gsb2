// 浏览器应用入口：状态管理、播放时钟、DOM 接线、加载/导出与每帧渲染。
// 所有画面都由 core 的纯函数 evaluate(t) 驱动，因此拖动 / 暂停 / 继续 / 导出完全一致。

import { parseProjectInput } from '../core/schema.js';
import { buildProjectModels, findModel } from '../core/model.js';
import { exportPoseAt, poseToJsonText } from '../core/export.js';
import { PreviewView } from './view3d.js';
import { TimelineChart } from './chart.js';
import { BUILTIN_SCENES } from './builtin-scenes.js';

const $ = (id) => document.getElementById(id);
const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));
const escapeHtml = (s) => String(s).replace(/[&<>"']/g, (c) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
}[c]));

const state = {
  project: null,
  models: [],
  activeId: null,
  overlayIds: new Set(),
  time: 0,
  playing: false,
  rate: 1,
  loopEnabled: true,
  wrapOverride: null,
  viewMode: 'external',
  compareClock: 'progress',
  lastTs: 0,
  fitPoints: null,
  fitTargetY: 1.6,
  extent: 20,
};

const view = new PreviewView($('view'));
const chart = new TimelineChart($('chart'));
view.onReset = () => {
  if (state.fitPoints) view.fitTo(state.fitPoints, state.fitTargetY);
};
chart.onSeek = (t) => {
  state.playing = false;
  syncPlayButton();
  setTime(t);
};

// ---------- 通用 UI ----------

let toastTimer = 0;
function toast(msg) {
  const el = $('toast');
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 2600);
}

function showFatal(msg) {
  const el = $('fatal');
  el.textContent = msg;
  el.classList.remove('hidden');
}
function hideFatal() {
  $('fatal').classList.add('hidden');
  $('fatal').textContent = '';
}
window.addEventListener('error', (e) => {
  showFatal(`页面运行错误：${e.message}\n（如为加载的 JSON 问题，请检查格式；内置场景应可直接运行。）`);
});
window.addEventListener('unhandledrejection', (e) => {
  showFatal(`异步错误：${String(e.reason?.message ?? e.reason)}`);
});

// ---------- 场景选择 / 文件加载 ----------

const sceneSelect = $('scene-select');
for (const s of BUILTIN_SCENES) {
  const o = document.createElement('option');
  o.value = s.id;
  o.textContent = s.label;
  sceneSelect.appendChild(o);
}
sceneSelect.addEventListener('change', () => {
  const s = BUILTIN_SCENES.find((x) => x.id === sceneSelect.value);
  if (s) loadProjectObject(s.data, s.label);
  sceneSelect.value = '';
});

$('btn-open').addEventListener('click', () => $('file-input').click());
$('file-input').addEventListener('change', async (e) => {
  const file = e.target.files?.[0];
  if (!file) return;
  try {
    const text = await file.text();
    loadProjectText(text, file.name);
  } catch (err) {
    showFatal(`读取文件失败：${err.message}`);
  }
  e.target.value = '';
});

const canvasWrap = $('canvas-wrap');
window.addEventListener('dragover', (e) => {
  e.preventDefault();
  canvasWrap.classList.add('dragover');
});
window.addEventListener('dragleave', (e) => {
  if (!e.relatedTarget) canvasWrap.classList.remove('dragover');
});
window.addEventListener('drop', async (e) => {
  e.preventDefault();
  canvasWrap.classList.remove('dragover');
  const file = [...(e.dataTransfer?.files ?? [])].find((f) => f.name.toLowerCase().endsWith('.json'));
  if (!file) {
    toast('请拖入 .json 路线文件');
    return;
  }
  loadProjectText(await file.text(), file.name);
});

function loadProjectText(text, name) {
  try {
    const project = parseProjectInput(text, name);
    loadProjectProject(project);
  } catch (err) {
    showFatal(`${err.message}\n\n文件：${name}`);
  }
}

function loadProjectObject(raw, name) {
  try {
    const project = parseProjectInput(raw, name);
    loadProjectProject(project);
  } catch (err) {
    showFatal(`${err.message}\n\n场景：${name}`);
  }
}

function loadProjectProject(project) {
  hideFatal();
  const models = buildProjectModels(project);
  state.project = project;
  state.models = models;
  state.activeId = models[0].plan.id;
  state.overlayIds = new Set(models.length > 1 ? models.slice(1).map((m) => m.plan.id) : []);
  state.time = 0;
  state.playing = false;
  state.wrapOverride = null;

  const points = [];
  const pathYs = [];
  let extent = 12;
  for (const m of models) {
    for (const p of m.track.samples) points.push(p);
    for (const t of m.plan.targets) points.push(t.position);
    for (const p of m.track.points) pathYs.push(p[1]);
    extent = Math.max(extent, m.track.bounds.radius * 1.1);
    for (const t of m.plan.targets) {
      extent = Math.max(extent, Math.hypot(t.position[0], t.position[2]) + 3);
    }
  }
  state.fitPoints = points;
  state.fitTargetY = pathYs.length ? pathYs.reduce((a, b) => a + b, 0) / pathYs.length : 1.6;
  state.extent = extent;
  view.fitTo(points, state.fitTargetY);

  const active = activeModel();
  $('loop-enable').checked = active.plan.loop.enabled !== false;
  state.loopEnabled = $('loop-enable').checked;
  syncWrapButtons();
  $('export-time').value = '0';
  clearExportResult();
  renderPlanList();
  renderWarnings();
  syncPlayButton();
  $('drop-hint').classList.add('hidden');
  toast(`已加载「${project.name}」· ${models.length} 个方案`);
}

function activeModel() {
  return findModel(state.models, state.activeId) ?? state.models[0];
}

function effectiveWrap() {
  return state.wrapOverride ?? activeModel().plan.loop.wrap;
}

// ---------- 方案列表 ----------

function renderPlanList() {
  const el = $('plan-list');
  el.innerHTML = '';
  for (const m of state.models) {
    const card = document.createElement('div');
    card.className = 'plan-card' + (m.plan.id === state.activeId ? ' active' : '');
    const timing = m.plan.timingMode === 'arc' ? '弧长计时' : '控制点计时';
    const wrap = m.plan.loop.wrap === 'join' ? '接合循环' : '跳回循环';
    card.innerHTML = `
      <span class="plan-dot" style="background:${m.plan.color}"></span>
      <div class="plan-body">
        <div class="plan-name">${escapeHtml(m.plan.name)}</div>
        <div class="plan-meta">时长 ${m.plan.duration}s · 路程 ${m.track.length.toFixed(1)}m · ${timing} · ${wrap}</div>
        <label class="plan-toggle"><input type="checkbox" data-overlay="${escapeHtml(m.plan.id)}"
          ${state.overlayIds.has(m.plan.id) ? 'checked' : ''}> 叠加到主视图对比</label>
      </div>`;
    card.addEventListener('click', (e) => {
      if (e.target.closest('label')) return;
      selectPlan(m.plan.id);
    });
    const cb = card.querySelector('input[type="checkbox"]');
    cb.addEventListener('click', (e) => e.stopPropagation());
    cb.addEventListener('change', () => {
      if (cb.checked) state.overlayIds.add(m.plan.id);
      else state.overlayIds.delete(m.plan.id);
    });
    el.appendChild(card);
  }
}

function selectPlan(id) {
  if (id === state.activeId) return;
  state.activeId = id;
  state.time = 0;
  state.playing = false;
  state.wrapOverride = null;
  const m = activeModel();
  $('loop-enable').checked = m.plan.loop.enabled !== false;
  state.loopEnabled = $('loop-enable').checked;
  syncWrapButtons();
  syncPlayButton();
  renderPlanList();
  renderWarnings();
}

// ---------- 警告 / 不可靠区段 ----------

function renderWarnings() {
  const ul = $('warn-list');
  ul.innerHTML = '';
  const add = (text, kind = 'info', seek = null) => {
    const li = document.createElement('li');
    li.className = kind;
    li.textContent = text;
    if (seek) {
      const btn = document.createElement('button');
      btn.className = 'seek primary';
      btn.textContent = `跳转到 ${seek.t.toFixed(2)}s`;
      btn.addEventListener('click', () => seekTo(seek.t, seek.planId));
      li.appendChild(document.createElement('br'));
      li.appendChild(btn);
    }
    ul.appendChild(li);
  };

  if (state.project) {
    for (const w of state.project.warnings) add(w, 'info');
  }
  for (const m of state.models) {
    const isActive = m.plan.id === state.activeId;
    for (const iv of m.orientation.intervals) {
      const reasons = iv.reasons.map((r) =>
        r === 'coincident' ? '机位与关注点重合' : r === 'up-parallel' ? '视线接近上方向' : r,
      ).join('、');
      add(
        `「${m.plan.name}」不可靠区段 ${iv.t0.toFixed(2)}–${iv.t1.toFixed(2)}s：${reasons}。已用连续朝向框架保持，未翻转。`,
        'danger',
        { t: (iv.t0 + iv.t1) / 2, planId: m.plan.id },
      );
    }
    for (const w of m.warnings) {
      if (w.includes('不可靠区段')) continue; // 上面已结构化展示
      add(isActive ? w : `「${m.plan.name}」${w}`, w.includes('相差') || w.includes('不连续') ? 'danger' : 'info');
    }
  }
  if (ul.children.length === 0) {
    const li = document.createElement('li');
    li.className = 'info';
    li.textContent = '未发现校验问题：计时、停顿连续性与朝向退化检查均通过。';
    ul.appendChild(li);
  }
}

function seekTo(t, planId) {
  if (planId && planId !== state.activeId) selectPlan(planId);
  state.playing = false;
  syncPlayButton();
  setTime(clamp(t, 0, activeModel().plan.duration));
  toast(`已跳转到 ${state.time.toFixed(2)}s`);
}

// ---------- 时间控制 ----------

const slider = $('time-slider');
function setTime(t) {
  const dur = activeModel()?.plan.duration ?? 1;
  state.time = clamp(t, 0, dur);
  slider.value = String(Math.round((state.time / dur) * 1000));
}

function syncPlayButton() {
  $('btn-play').textContent = state.playing ? '⏸' : '▶';
}

$('btn-play').addEventListener('click', () => {
  const m = activeModel();
  if (!state.playing && state.time >= m.plan.duration - 1e-6) state.time = 0;
  state.playing = !state.playing;
  state.lastTs = 0;
  syncPlayButton();
});
$('btn-step-back').addEventListener('click', () => {
  state.playing = false;
  syncPlayButton();
  setTime(state.time - 0.1);
});
$('btn-step-fwd').addEventListener('click', () => {
  state.playing = false;
  syncPlayButton();
  setTime(state.time + 0.1);
});
slider.addEventListener('input', () => {
  const dur = activeModel().plan.duration;
  setTime(Number(slider.value) / 1000 * dur);
});
$('rate').addEventListener('change', (e) => { state.rate = Number(e.target.value); });
$('loop-enable').addEventListener('change', (e) => { state.loopEnabled = e.target.checked; });
$('compare-clock').addEventListener('change', (e) => { state.compareClock = e.target.value; });

function syncWrapButtons() {
  const wrap = state.wrapOverride ?? activeModel().plan.loop.wrap;
  document.querySelectorAll('#wrap-mode button').forEach((b) => {
    b.classList.toggle('active', b.dataset.wrap === wrap);
  });
}
document.querySelectorAll('#wrap-mode button').forEach((b) => {
  b.addEventListener('click', () => {
    state.wrapOverride = b.dataset.wrap;
    syncWrapButtons();
    toast(`循环首尾预览：${b.dataset.wrap === 'join' ? '接合（首尾无缝）' : '跳回（硬切回起点）'}；导出仍按 JSON 声明`);
  });
});

document.querySelectorAll('#view-mode button').forEach((b) => {
  b.addEventListener('click', () => {
    state.viewMode = b.dataset.mode;
    view.setMode(state.viewMode);
    document.querySelectorAll('#view-mode button').forEach((x) => x.classList.toggle('active', x === b));
  });
});
$('btn-reset-view').addEventListener('click', () => {
  if (state.fitPoints) view.fitTo(state.fitPoints, state.fitTargetY);
});

window.addEventListener('keydown', (e) => {
  const tag = e.target.tagName;
  if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') return;
  if (e.code === 'Space') {
    e.preventDefault();
    $('btn-play').click();
  } else if (e.key === 'ArrowLeft') {
    e.preventDefault();
    $('btn-step-back').click();
    if (e.shiftKey) setTime(state.time - 1);
  } else if (e.key === 'ArrowRight') {
    e.preventDefault();
    $('btn-step-fwd').click();
    if (e.shiftKey) setTime(state.time + 1);
  } else if (e.key === 'Home') {
    setTime(0);
  } else if (e.key === 'End') {
    setTime(activeModel().plan.duration);
  }
});

// ---------- 导出 ----------

function clearExportResult() {
  $('export-error').classList.add('hidden');
  $('export-json').classList.add('hidden');
  $('export-actions').classList.add('hidden');
}
function showExportError(msg) {
  clearExportResult();
  const el = $('export-error');
  el.textContent = msg;
  el.classList.remove('hidden');
}
$('btn-export').addEventListener('click', doExport);
$('btn-export-now').addEventListener('click', () => {
  $('export-time').value = state.time.toFixed(2);
  doExport();
});
$('btn-copy').addEventListener('click', async () => {
  const text = $('export-json').textContent;
  try {
    await navigator.clipboard.writeText(text);
    toast('姿态 JSON 已复制到剪贴板');
  } catch {
    const ta = document.createElement('textarea');
    ta.value = text;
    document.body.appendChild(ta);
    ta.select();
    try { document.execCommand('copy'); toast('姿态 JSON 已复制'); }
    catch { toast('复制失败，请手动选择文本'); }
    ta.remove();
  }
});
$('btn-download').addEventListener('click', () => {
  const text = $('export-json').textContent;
  const pose = state._lastPose;
  const t = pose ? pose.time : $('export-time').value;
  const id = pose ? pose.planId : 'pose';
  const blob = new Blob([text], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `${id}-pose-t${t}s.json`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
  toast('已下载姿态 JSON');
});

function doExport() {
  const t = Number($('export-time').value);
  const wrap = $('export-wrap').checked;
  if (!Number.isFinite(t)) {
    showExportError('请输入有效的时刻数字（单位秒），例如 12.5。');
    return;
  }
  try {
    const pose = exportPoseAt(state.models, state.activeId, t, { wrap });
    const text = poseToJsonText(pose);
    state._lastPose = pose;
    $('export-error').classList.add('hidden');
    const pre = $('export-json');
    pre.textContent = text;
    pre.classList.remove('hidden');
    $('export-actions').classList.remove('hidden');
    toast(`已导出「${pose.planName}」@ ${pose.time}s`);
  } catch (err) {
    state._lastPose = null;
    if (err.code === 'OUT_OF_RANGE') {
      showExportError(`${err.message}\n\n如果希望越界时间按循环周期取模，请勾选“越界时循环取模”后重新导出。`);
    } else {
      showExportError(err.message || String(err));
    }
  }
}

// ---------- 每帧渲染与 HUD ----------

function buildPaints(activePose) {
  const active = activeModel();
  const external = [{ model: active, pose: activePose, role: 'active', drawRig: true }];
  const pov = [{ model: active, pose: activePose, role: 'active', drawRig: false }];
  const chartOverlays = [];
  for (const id of state.overlayIds) {
    const om = findModel(state.models, id);
    if (!om || om.plan.id === active.plan.id) continue;
    let t2;
    if (state.compareClock === 'same') {
      t2 = Math.min(state.time, om.plan.duration);
    } else {
      t2 = (state.time / active.plan.duration) * om.plan.duration;
    }
    let pose;
    try {
      pose = om.evaluate(t2);
    } catch {
      pose = om.evaluate(om.plan.duration);
    }
    external.push({ model: om, pose, role: 'overlay', drawRig: true });
    pov.push({ model: om, pose, role: 'overlay', drawRig: true });
    chartOverlays.push({ model: om, clock: state.compareClock });
  }
  return { external, pov, chartOverlays };
}

function updateHud(pose) {
  const active = activeModel();
  const dur = active.plan.duration;
  $('time-cur').textContent = state.time.toFixed(2);
  $('time-dur').textContent = dur.toFixed(2);
  if (document.activeElement !== slider) {
    slider.value = String(Math.round((state.time / dur) * 1000));
  }
  const planBadge = $('badge-plan');
  planBadge.textContent = `● ${active.plan.name}`;
  planBadge.style.color = active.plan.color;

  const phaseBadge = $('badge-phase');
  if (pose.timeline.phase === 'hold') {
    phaseBadge.textContent = `⏸ 停顿保持：${pose.timeline.pauseLabel ?? ''}（位置不变）`;
    phaseBadge.className = 'badge warn';
  } else {
    phaseBadge.textContent = `移动中 · ${pose.timeline.speedUnitsPerSecond.toFixed(2)} ${pose.timeline.coordinateMode === 'arc' ? 'm/s（弧长匀速）' : '坐标单位/s（控制点计时）'}`;
    phaseBadge.className = 'badge';
  }

  const relBadge = $('badge-reli');
  const relLine = $('rel-line');
  if (pose.reliability.reliable) {
    relBadge.textContent = '朝向可靠';
    relBadge.className = 'badge ok';
    relLine.classList.remove('hidden');
    relLine.className = 'rel-line ok';
    relLine.textContent = '该时刻视线方向与上方向无退化、机位与关注点不重合；连续框架朝向稳定。';
  } else {
    relBadge.textContent = `不可靠：${pose.reliability.reasonText.join('；')}`;
    relBadge.className = 'badge bad';
    relLine.classList.remove('hidden');
    relLine.className = 'rel-line bad';
    relLine.textContent = `该时刻存在退化：${pose.reliability.reasonText.join('；')}。预览已用连续朝向保持，未翻转；红色区段见时间图与轨道。`;
  }

  const o = pose.orientation;
  $('pose-readout').innerHTML = `
    <span class="k">时间</span><span class="v">${pose.time}s${pose.wrapped ? '（循环取模）' : ''} · 进度 ${(pose.timeline.progress * 100).toFixed(1)}%</span>
    <span class="k">位置</span><span class="v">[${pose.position.join(', ')}]</span>
    <span class="k">视线</span><span class="v">[${o.forward.join(', ')}]</span>
    <span class="k">右 / 上</span><span class="v">[${o.right.join(', ')}] / [${o.up.join(', ')}]</span>
    <span class="k">四元数</span><span class="v">[${o.quaternion.join(', ')}]</span>
    <span class="k">欧拉角°</span><span class="v">yaw ${o.eulerDeg.yawDeg} · pitch ${o.eulerDeg.pitchDeg} · roll ${o.eulerDeg.rollDeg}</span>
    <span class="k">关注点</span><span class="v">${pose.target ? `[${pose.target.join(', ')}]（距离 ${pose.reliability.targetDistance ?? '—'}）` : '沿轨道切向'}</span>`;
}

function frame(ts) {
  requestAnimationFrame(frame);
  const dt = state.lastTs ? Math.min(0.05, (ts - state.lastTs) / 1000) : 0;
  state.lastTs = ts;
  if (state.playing) {
    const dur = activeModel().plan.duration;
    let nt = state.time + dt * state.rate;
    if (nt >= dur) {
      if (state.loopEnabled) {
        nt = nt % dur;
      } else {
        nt = dur;
        state.playing = false;
        syncPlayButton();
      }
    }
    state.time = nt;
  }
  if (!state.models.length) return;
  const active = activeModel();
  const activePose = active.evaluate(state.time);
  const { external, pov, chartOverlays } = buildPaints(activePose);
  const rigLength = clamp(state.extent * 0.16, 1.4, 4.2);
  view.render({
    mode: state.viewMode,
    groundY: state.project?.ground?.y ?? 0,
    extent: state.extent,
    rigLength,
    externalPaints: external,
    povPaints: pov,
  });
  chart.draw({ active, overlays: chartOverlays, time: state.time });
  updateHud(activePose);
}

// ---------- 启动：自动载入场景一 ----------

if (BUILTIN_SCENES.length > 0) {
  loadProjectObject(BUILTIN_SCENES[0].data, BUILTIN_SCENES[0].label);
}
requestAnimationFrame(frame);
