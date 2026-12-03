// Particle studio browser controller.
//
// The UI never simulates particles itself: every frame it asks the deterministic
// engine for collectStates(compiled, time) and hands the snapshot to
// renderScene(). All editing mutates one normalized config and recompiles via a
// signature-keyed cache, so a config change always replaces the ledger instead
// of mixing old and new particles.

import {
  compileScene,
  createCompileCache,
  collectStates,
} from '../src/particle/engine.js';
import { normalizeConfig, PRESETS } from '../src/particle/config.js';
import { renderScene } from '../src/particle/render.js';
import { statesToCSV } from '../src/particle/table.js';

const canvas = document.querySelector('#stage');
const ctx = canvas.getContext('2d');

const els = {
  presetSelect: document.querySelector('#presetSelect'),
  importBtn: document.querySelector('#importBtn'),
  exportConfigBtn: document.querySelector('#exportConfigBtn'),
  configFile: document.querySelector('#configFile'),
  playBtn: document.querySelector('#playBtn'),
  restartBtn: document.querySelector('#restartBtn'),
  stepBackBtn: document.querySelector('#stepBackBtn'),
  stepFwdBtn: document.querySelector('#stepFwdBtn'),
  timeSlider: document.querySelector('#timeSlider'),
  timeInput: document.querySelector('#timeInput'),
  speedSelect: document.querySelector('#speedSelect'),
  loopChk: document.querySelector('#loopChk'),
  hudChk: document.querySelector('#hudChk'),
  editPathChk: document.querySelector('#editPathChk'),
  timeMarks: document.querySelector('#timeMarks'),
  exportTime: document.querySelector('#exportTime'),
  exportPngBtn: document.querySelector('#exportPngBtn'),
  exportCsvBtn: document.querySelector('#exportCsvBtn'),
  exportInfo: document.querySelector('#exportInfo'),
  tableCount: document.querySelector('#tableCount'),
  stateTableBody: document.querySelector('#stateTableBody'),
  sceneSeed: document.querySelector('#sceneSeed'),
  sceneDuration: document.querySelector('#sceneDuration'),
  sceneGrid: document.querySelector('#sceneGrid'),
  randomSeedBtn: document.querySelector('#randomSeedBtn'),
  resetPresetBtn: document.querySelector('#resetPresetBtn'),
  pathEditor: document.querySelector('#pathEditor'),
  addPathBtn: document.querySelector('#addPathBtn'),
  emitterList: document.querySelector('#emitterList'),
  addEmitterBtn: document.querySelector('#addEmitterBtn'),
  hudBadge: document.querySelector('#hudBadge'),
  errorBanner: document.querySelector('#errorBanner'),
};

const STORAGE_KEY = 'particle-studio-config-v1';
const query = new URLSearchParams(window.location.search);

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

let config = loadInitialConfig();
config = normalizeConfig(config);

const cache = createCompileCache(6);
let compiled = cache.get(config);

let time = initialTime();
let playing = query.get('pause') !== '1';
let speed = Number(els.speedSelect.value) || 1;
let loop = els.loopChk.checked;
let hudEnabled = els.hudChk.checked;
let editMode = els.editPathChk.checked;

let dragHandle = null;
let lastFrameTs = null;
let lastTableUpdate = 0;
let saveTimer = null;

function loadInitialConfig() {
  const presetKey = query.get('preset');
  if (presetKey && PRESETS[presetKey]) {
    return PRESETS[presetKey]();
  }
  try {
    const saved = window.localStorage.getItem(STORAGE_KEY);
    if (saved) return JSON.parse(saved);
  } catch {
    /* storage unavailable or corrupt — fall through to preset */
  }
  return PRESETS.sharp()();
}

function initialTime() {
  const t = Number(query.get('t'));
  if (Number.isFinite(t)) return Math.min(Math.max(t, 0), config.scene.duration);
  return 0;
}

// ---------------------------------------------------------------------------
// Utilities
// ---------------------------------------------------------------------------

function esc(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function uniqueId(base, existing) {
  let id = base;
  let n = 2;
  while (existing.has(id)) {
    id = `${base}-${n}`;
    n += 1;
  }
  existing.add(id);
  return id;
}

function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 4000);
}

function showError(message) {
  els.errorBanner.textContent = message;
  els.errorBanner.hidden = false;
}

function clearError() {
  els.errorBanner.hidden = true;
}

function scheduleSave() {
  window.clearTimeout(saveTimer);
  saveTimer = window.setTimeout(() => {
    try {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(config));
    } catch {
      /* private mode / quota — config export still works */
    }
  }, 250);
}

function recompile() {
  try {
    compiled = cache.get(config);
    clearError();
  } catch (error) {
    showError(`配置编译失败：${error.message}`);
  }
}

function paintRange(range) {
  const min = Number(range.min) || 0;
  const max = Number(range.max) || 1;
  const value = Number(range.value) || 0;
  const percent = max > min ? ((value - min) / (max - min)) * 100 : 0;
  range.style.setProperty('--fill', `${percent}%`);
}

function paintAllRanges(root = document) {
  root.querySelectorAll('input[type="range"]').forEach(paintRange);
}

function readControlValue(element) {
  if (element.type === 'checkbox') return element.checked;
  if (element.dataset.degrees !== undefined) {
    if (element.value.trim() === '') return null;
    const degrees = Number(element.value);
    return Number.isFinite(degrees) ? (degrees * Math.PI) / 180 : null;
  }
  if (element.type === 'number' || element.type === 'range' || element.dataset.type === 'number') {
    if (element.value.trim() === '') {
      return element.dataset.empty === 'null' ? null : 0;
    }
    const value = Number(element.value);
    if (!Number.isFinite(value)) return 0;
    return element.dataset.int !== undefined ? Math.trunc(value) : value;
  }
  return element.value;
}

function setDeep(target, path, value) {
  const keys = path.split('.');
  let node = target;
  for (let i = 0; i < keys.length - 1; i += 1) {
    node = node[keys[i]];
    if (node === null || node === undefined) return;
  }
  node[keys[keys.length - 1]] = value;
}

function resolveBinding(element) {
  const stopRow = element.closest('[data-stop-index]');
  if (stopRow) {
    const card = element.closest('[data-emitter-id]');
    const emitter = config.emitters.find((e) => e.id === card?.dataset.emitterId);
    if (!emitter) return null;
    return { obj: emitter[stopRow.dataset.curve][Number(stopRow.dataset.stopIndex)] };
  }

  const pointRow = element.closest('[data-point-index]');
  if (pointRow) {
    const block = element.closest('[data-path-id]');
    const path = config.paths.find((p) => p.id === block?.dataset.pathId);
    if (!path) return null;
    return { obj: path.points[Number(pointRow.dataset.pointIndex)] };
  }

  const card = element.closest('[data-emitter-id]');
  if (card) {
    const emitter = config.emitters.find((e) => e.id === card.dataset.emitterId);
    return emitter ? { obj: emitter } : null;
  }

  const pathBlock = element.closest('[data-path-id]');
  if (pathBlock) {
    const path = config.paths.find((p) => p.id === pathBlock.dataset.pathId);
    return path ? { obj: path } : null;
  }

  return { obj: config };
}

// ---------------------------------------------------------------------------
// Panel rendering
// ---------------------------------------------------------------------------

function selected(current, option) {
  return current === option ? 'selected' : '';
}

function colorStopHTML(stop, index) {
  return `
    <div class="stop-row" data-stop-index="${index}">
      <input type="range" min="0" max="1" step="0.01" data-bind="at" data-type="number"
             value="${stop.at}" aria-label="颜色停靠点位置">
      <input type="color" data-bind="color" value="${esc(stop.color)}" aria-label="停靠颜色">
      <input class="number-input" type="number" min="0" max="1" step="0.05" data-bind="alpha"
             value="${stop.alpha}" aria-label="停靠透明度">
      <button class="mini-btn" type="button" data-action="remove-stop" data-curve="colorCurve"
              title="删除颜色停靠点" aria-label="删除颜色停靠点">✕</button>
    </div>`;
}

function sizeStopHTML(stop, index) {
  return `
    <div class="stop-row size-stop" data-stop-index="${index}">
      <input type="range" min="0" max="1" step="0.01" data-bind="at" data-type="number"
             value="${stop.at}" aria-label="大小停靠点位置">
      <input class="number-input" type="number" min="0" max="400" step="0.5" data-bind="radius"
             data-type="number" value="${stop.radius}" aria-label="半径 px">
      <button class="mini-btn" type="button" data-action="remove-stop" data-curve="sizeCurve"
              title="删除大小停靠点" aria-label="删除大小停靠点">✕</button>
    </div>`;
}

function emitterCardHTML(emitter) {
  const pathOptions = config.paths
    .map((p) => `<option value="${esc(p.id)}" ${selected(emitter.pathId, p.id)}>${esc(p.name)}</option>`)
    .join('');
  return `
    <article class="emitter-card ${emitter.enabled ? '' : 'is-disabled'}" data-emitter-id="${esc(emitter.id)}">
      <div class="emitter-head">
        <label class="emitter-en">
          <input type="checkbox" data-bind="enabled" ${emitter.enabled ? 'checked' : ''} title="启用 / 禁用该发射器" aria-label="启用发射器">
          <input class="emitter-name" type="text" data-bind="name" value="${esc(emitter.name)}" aria-label="发射器名称">
        </label>
        <span class="live-count" data-live-count="${esc(emitter.id)}">● 0</span>
        <span class="card-actions">
          <button class="mini-btn" type="button" data-action="duplicate-emitter" title="复制该发射器" aria-label="复制发射器">⧉</button>
          <button class="mini-btn" type="button" data-action="remove-emitter" title="删除发射器" aria-label="删除发射器">✕</button>
        </span>
      </div>

      <div class="emitter-grid">
        <label class="field">空间模式
          <select class="select" data-bind="space">
            <option value="world" ${selected(emitter.space, 'world')}>世界坐标 · 出生后留下</option>
            <option value="local" ${selected(emitter.space, 'local')}>局部跟随 · 随发射器变换</option>
          </select>
        </label>
        <label class="field">路径
          <select class="select" data-bind="pathId">${pathOptions}</select>
        </label>
        <label class="field">原始图形
          <select class="select" data-bind="shape">
            <option value="circle" ${selected(emitter.shape, 'circle')}>圆形</option>
            <option value="square" ${selected(emitter.shape, 'square')}>方形</option>
            <option value="ring" ${selected(emitter.shape, 'ring')}>圆环</option>
          </select>
        </label>
        <label class="field">混合方式
          <select class="select" data-bind="blend">
            <option value="source-over" ${selected(emitter.blend, 'source-over')}>普通透明</option>
            <option value="lighter" ${selected(emitter.blend, 'lighter')}>叠加发光</option>
          </select>
        </label>

        <div class="sub-block emission-cont" ${emitter.emission.kind === 'continuous' ? '' : 'hidden'}>
          <div class="sub-title">持续发射</div>
          <label class="field">速率（个/秒）
            <input class="number-input" type="number" min="0.01" max="2000" step="1" data-bind="emission.rate" value="${emitter.emission.rate}">
          </label>
          <label class="field">开始 t (s)
            <input class="number-input" type="number" min="0" step="0.05" data-bind="emission.start" value="${emitter.emission.start}">
          </label>
          <label class="field">结束 t (s)
            <input class="number-input" type="number" min="0" step="0.05" data-bind="emission.stop" value="${emitter.emission.stop}">
          </label>
        </div>

        <div class="sub-block emission-burst" ${emitter.emission.kind === 'burst' ? '' : 'hidden'}>
          <div class="sub-title">固定时间发一束</div>
          <label class="field">发射时刻 t (s)
            <input class="number-input" type="number" min="0" step="0.01" data-bind="emission.time" value="${emitter.emission.time ?? 1}">
          </label>
          <label class="field">束内粒子数
            <input class="number-input" type="number" min="0" max="20000" step="1" data-int="1" data-bind="emission.count" value="${emitter.emission.count ?? 120}">
          </label>
        </div>

        <div class="sub-block">
          <div class="sub-title">初速度范围 / 方向 / 寿命（区间内由种子采样）</div>
          <label class="field">速度下限
            <input class="number-input" type="number" min="0" step="1" data-bind="speed.min" value="${emitter.speed.min}">
          </label>
          <label class="field">速度上限
            <input class="number-input" type="number" min="0" step="1" data-bind="speed.max" value="${emitter.speed.max}">
          </label>
          <label class="field">寿命下限 (s)
            <input class="number-input" type="number" min="0.01" step="0.05" data-bind="life.min" value="${emitter.life.min}">
          </label>
          <label class="field">寿命上限 (s)
            <input class="number-input" type="number" min="0.01" step="0.05" data-bind="life.max" value="${emitter.life.max}">
          </label>
          <label class="field">喷射方向（弧度，相对发射器朝向）
            <input class="number-input" type="number" step="0.05" data-bind="direction" value="${emitter.direction}">
          </label>
          <label class="field">角度展开全宽（弧度）
            <input class="number-input" type="number" min="0" max="6.283" step="0.05" data-bind="spread" value="${emitter.spread}">
          </label>
          <label class="chk full"><input type="checkbox" data-bind="inheritEmitterVelocity" ${emitter.inheritEmitterVelocity ? 'checked' : ''}>
            出生时继承路径速度（世界空间可看到急转前后的速度变化）</label>
          <label class="field">运动拖尾时长 (s，0 关闭)
            <input class="number-input" type="number" min="0" max="2" step="0.01" data-bind="trail" value="${emitter.trail}">
          </label>
        </div>

        <div class="sub-block">
          <div class="sub-title">同屏粒子上限与固定溢出规则</div>
          <label class="field">上限（留空 = 不限）
            <input class="number-input" type="number" min="0" max="100000" step="1" data-int="1" data-empty="null"
                   data-bind="cap" value="${emitter.cap === null ? '' : emitter.cap}">
          </label>
          <label class="field">达到上限时
            <select class="select" data-bind="capPolicy">
              <option value="drop" ${selected(emitter.capPolicy, 'drop')}>丢弃新粒子</option>
              <option value="oldest" ${selected(emitter.capPolicy, 'oldest')}>替换最老粒子</option>
              <option value="random" ${selected(emitter.capPolicy, 'random')}>种子随机淘汰</option>
            </select>
          </label>
          <label class="field">发射器种子（留空 = 场景种子 + ID 派生）
            <input class="number-input" type="number" step="1" data-empty="null" data-bind="seed"
                   value="${emitter.seed === null ? '' : emitter.seed}">
          </label>
          <label class="field">尺寸随机倍率范围
            <span style="display:flex;gap:6px">
              <input class="number-input" type="number" min="0.01" step="0.05" data-bind="sizeJitter.min" value="${emitter.sizeJitter.min}">
              <input class="number-input" type="number" min="0.01" step="0.05" data-bind="sizeJitter.max" value="${emitter.sizeJitter.max}">
            </span>
          </label>
        </div>

        <div class="curve-block">
          <div class="curve-title">
            <span>大小变化曲线（半径 px / 归一化年龄）</span>
            <button class="add-stop-btn" type="button" data-action="add-stop" data-curve="sizeCurve"
                    data-emitter-id="${esc(emitter.id)}" style="width:auto;padding:2px 10px">＋ 停靠点</button>
          </div>
          ${emitter.sizeCurve.map(sizeStopHTML).join('')}
        </div>

        <div class="curve-block">
          <div class="curve-title">
            <span>颜色与透明度变化曲线</span>
            <button class="add-stop-btn" type="button" data-action="add-stop" data-curve="colorCurve"
                    data-emitter-id="${esc(emitter.id)}" style="width:auto;padding:2px 10px">＋ 停靠点</button>
          </div>
          ${emitter.colorCurve.map(colorStopHTML).join('')}
        </div>
      </div>
    </article>`;
}

function pathBlockHTML(path) {
  const rows = path.points.map((point, index) => `
    <div class="point-row" data-point-index="${index}">
      <span class="point-index">${index + 1}</span>
      <input class="number-input" type="number" step="0.05" data-bind="t" data-type="number" value="${point.t}" aria-label="关键点时间">
      <input class="number-input" type="number" step="1" data-bind="x" data-type="number" value="${point.x}" aria-label="关键点 x">
      <input class="number-input" type="number" step="1" data-bind="y" data-type="number" value="${point.y}" aria-label="关键点 y">
      <button class="mini-btn" type="button" data-action="remove-point" title="删除关键点" aria-label="删除关键点"
              ${path.points.length <= 1 ? 'disabled style="opacity:.3;cursor:default"' : ''}>✕</button>
    </div>
    <div class="point-row angle-row" data-point-index="${index}" style="grid-template-columns: 24px 1fr 150px;">
      <span></span>
      <span class="col-label" style="text-align:left">朝向角（度；留空 = 沿本段路径方向，急转由折线自然产生）</span>
      <input class="number-input" type="number" step="1" data-bind="angle" data-degrees="1" data-empty="null"
             value="${point.angle === null ? '' : (point.angle * 180 / Math.PI).toFixed(1)}" placeholder="自动" aria-label="关键点朝向角">
    </div>`).join('');

  return `
    <div class="path-block" data-path-id="${esc(path.id)}">
      <div class="path-head">
        <input class="number-input" type="text" data-bind="name" value="${esc(path.name)}" aria-label="路径名称">
        <button class="btn" type="button" data-action="add-point" data-path-id="${esc(path.id)}">＋ 关键点</button>
        <button class="btn danger-ghost" type="button" data-action="remove-path"
                ${config.paths.length <= 1 ? 'disabled' : ''}>删除路径</button>
      </div>
      <div class="point-row" style="grid-template-columns: 24px 1fr 1fr 1fr 30px;">
        <span></span><span class="col-label">t (s)</span><span class="col-label">x</span><span class="col-label">y</span><span></span>
      </div>
      ${rows}
    </div>`;
}

function renderEmitterList() {
  els.emitterList.innerHTML = config.emitters.map(emitterCardHTML).join('');
  paintAllRanges(els.emitterList);
}

function renderPathEditor() {
  els.pathEditor.innerHTML = config.paths.map(pathBlockHTML).join('');
  paintAllRanges(els.pathEditor);
}

function renderMarks() {
  const times = new Set([0, config.scene.duration]);
  for (const path of config.paths) {
    for (const point of path.points) times.add(point.t);
  }
  const sorted = [...times].filter((t) => Number.isFinite(t)).sort((a, b) => a - b);
  els.timeMarks.innerHTML = sorted.map((t) => {
    const label = t === 0 ? '起点 0'
      : Math.abs(t - config.scene.duration) < 1e-9 ? `结尾 ${t.toFixed(2)}s`
        : `关键点 ${t.toFixed(2)}s`;
    return `<button class="mark-chip" type="button" data-t="${t}">${label}</button>`;
  }).join('');
  els.timeSlider.max = String(config.scene.duration);
}

function syncSceneControls() {
  els.sceneSeed.value = String(config.scene.seed);
  els.sceneDuration.value = String(config.scene.duration);
  els.sceneGrid.checked = config.scene.grid;
  els.timeSlider.max = String(config.scene.duration);
}

function renderAllPanels() {
  renderPathEditor();
  renderEmitterList();
  renderMarks();
  syncSceneControls();
}

// ---------------------------------------------------------------------------
// Panel events (delegated)
// ---------------------------------------------------------------------------

function handlePanelEdit(event) {
  const element = event.target.closest?.('[data-bind]');
  if (!element) return;
  const resolved = resolveBinding(element);
  if (!resolved) return;
  setDeep(resolved.obj, element.dataset.bind, readControlValue(element));

  if (element.type === 'range') paintRange(element);

  if (element.dataset.bind === 'emission.kind') {
    const card = element.closest('.emitter-card');
    card?.querySelector('.emission-cont')?.toggleAttribute('hidden', element.value !== 'continuous');
    card?.querySelector('.emission-burst')?.toggleAttribute('hidden', element.value !== 'burst');
  }
  if (element.dataset.bind === 'enabled') {
    element.closest('.emitter-card')?.classList.toggle('is-disabled', !element.checked);
  }
  if (element.dataset.bind === 'name' && element.closest('.emitter-card')) {
    // Live legend/table names refresh on next compile/render.
  }

  recompile();
  scheduleSave();
}

for (const container of [els.emitterList, els.pathEditor]) {
  container.addEventListener('input', handlePanelEdit);
  container.addEventListener('change', handlePanelEdit);
}

document.addEventListener('click', (event) => {
  const button = event.target.closest?.('[data-action]');
  if (!button) return;
  const action = button.dataset.action;

  if (action === 'remove-emitter') {
    const card = button.closest('[data-emitter-id]');
    const id = card?.dataset.emitterId;
    config.emitters = config.emitters.filter((e) => e.id !== id);
    renderEmitterList();
    recompile();
    scheduleSave();
  } else if (action === 'duplicate-emitter') {
    const card = button.closest('[data-emitter-id]');
    const source = config.emitters.find((e) => e.id === card?.dataset.emitterId);
    if (!source) return;
    const used = new Set(config.emitters.map((e) => e.id));
    const clone = JSON.parse(JSON.stringify(source));
    clone.id = uniqueId(`${source.id}-copy`, used);
    clone.name = `${source.name} 副本`;
    clone.seed = null;
    config.emitters.push(clone);
    renderEmitterList();
    recompile();
    scheduleSave();
  } else if (action === 'remove-stop') {
    const row = button.closest('[data-stop-index]');
    const card = button.closest('[data-emitter-id]');
    const emitter = config.emitters.find((e) => e.id === card?.dataset.emitterId);
    if (!emitter || !row) return;
    const curve = emitter[button.dataset.curve];
    curve.splice(Number(row.dataset.stopIndex), 1);
    renderEmitterList();
    recompile();
    scheduleSave();
  } else if (action === 'add-stop') {
    const emitter = config.emitters.find((e) => e.id === button.dataset.emitterId);
    if (!emitter) return;
    if (button.dataset.curve === 'colorCurve') {
      emitter.colorCurve.push({ at: 0.5, color: '#ffffff', alpha: 1 });
    } else {
      emitter.sizeCurve.push({ at: 0.5, radius: 10 });
    }
    renderEmitterList();
    recompile();
    scheduleSave();
  } else if (action === 'remove-point') {
    const row = button.closest('[data-point-index]');
    const block = button.closest('[data-path-id]');
    const path = config.paths.find((p) => p.id === block?.dataset.pathId);
    if (!path || path.points.length <= 1) return;
    path.points.splice(Number(row.dataset.pointIndex), 1);
    renderPathEditor();
    renderMarks();
    recompile();
    scheduleSave();
  } else if (action === 'add-point') {
    const id = button.dataset.pathId || button.closest('[data-path-id]')?.dataset.pathId;
    const path = config.paths.find((p) => p.id === id);
    if (!path) return;
    const lastPoint = path.points[path.points.length - 1];
    path.points.push({
      t: Number((lastPoint.t + 0.8).toFixed(3)),
      x: Math.min(1240, lastPoint.x + 120),
      y: lastPoint.y,
      angle: null,
    });
    renderPathEditor();
    renderMarks();
    recompile();
    scheduleSave();
  } else if (action === 'remove-path') {
    const block = button.closest('[data-path-id]');
    const id = block?.dataset.pathId;
    if (!id || config.paths.length <= 1) return;
    config.paths = config.paths.filter((p) => p.id !== id);
    for (const emitter of config.emitters) {
      if (!config.paths.some((p) => p.id === emitter.pathId)) {
        emitter.pathId = config.paths[0].id;
      }
    }
    renderAllPanels();
    recompile();
    scheduleSave();
  }
});

els.addEmitterBtn.addEventListener('click', () => {
  const used = new Set(config.emitters.map((e) => e.id));
  const id = uniqueId('emitter', used);
  config.emitters.push({
    id,
    name: `发射器 ${config.emitters.length + 1}`,
    enabled: true,
    pathId: config.paths[0].id,
    space: 'world',
    seed: null,
    emission: { kind: 'continuous', rate: 40, start: 0, stop: Math.min(4, config.scene.duration) },
    spawnOffset: { x: 0, y: 0 },
    direction: 0,
    spread: 0.6,
    speed: { min: 80, max: 180 },
    inheritEmitterVelocity: true,
    life: { min: 0.9, max: 1.6 },
    sizeJitter: { min: 0.85, max: 1.15 },
    sizeCurve: [
      { at: 0, radius: 6 },
      { at: 0.5, radius: 4 },
      { at: 1, radius: 0.5 },
    ],
    colorCurve: [
      { at: 0, color: '#a5f3fc', alpha: 0.95 },
      { at: 0.5, color: '#38bdf8', alpha: 0.8 },
      { at: 1, color: '#1d4ed8', alpha: 0 },
    ],
    shape: 'circle',
    blend: 'lighter',
    cap: null,
    capPolicy: 'drop',
    trail: 0.05,
  });
  renderEmitterList();
  recompile();
  scheduleSave();
  const card = els.emitterList.querySelector(`[data-emitter-id="${CSS.escape(id)}"] .emitter-name`);
  card?.focus();
});

els.addPathBtn.addEventListener('click', () => {
  const used = new Set(config.paths.map((p) => p.id));
  const id = uniqueId('path', used);
  config.paths.push({
    id,
    name: `路径 ${config.paths.length + 1}`,
    points: [
      { t: 0, x: 200, y: 360, angle: null },
      { t: Math.max(1, config.scene.duration), x: 1080, y: 360, angle: null },
    ],
  });
  renderPathEditor();
  renderMarks();
  recompile();
  scheduleSave();
});

// ---------------------------------------------------------------------------
// Scene-level controls
// ---------------------------------------------------------------------------

els.sceneSeed.addEventListener('input', () => {
  const value = Number(els.sceneSeed.value);
  config.scene.seed = Number.isFinite(value) ? value >>> 0 : 0;
  recompile();
  scheduleSave();
});

els.sceneDuration.addEventListener('input', () => {
  const value = Number(els.sceneDuration.value);
  config.scene.duration = Number.isFinite(value) ? Math.min(120, Math.max(0.1, value)) : 6;
  els.timeSlider.max = String(config.scene.duration);
  time = Math.min(time, config.scene.duration);
  renderMarks();
  recompile();
  scheduleSave();
});

els.sceneGrid.addEventListener('change', () => {
  config.scene.grid = els.sceneGrid.checked;
  scheduleSave();
});

els.randomSeedBtn.addEventListener('click', () => {
  config.scene.seed = (Math.floor(Math.random() * 0xffffffff) >>> 0);
  els.sceneSeed.value = String(config.scene.seed);
  recompile();
  scheduleSave();
});

function loadPreset(key) {
  if (!PRESETS[key]) return;
  config = normalizeConfig(PRESETS[key]());
  compiled = cache.get(config);
  time = 0;
  setPlaying(true);
  els.presetSelect.value = key;
  els.exportTime.value = '1.9';
  renderAllPanels();
  recompile();
  scheduleSave();
}

els.presetSelect.addEventListener('change', () => {
  if (els.presetSelect.value === 'custom') return;
  loadPreset(els.presetSelect.value);
});

els.resetPresetBtn.addEventListener('click', () => loadPreset('sharp'));

// ---------------------------------------------------------------------------
// Config import / export
// ---------------------------------------------------------------------------

els.importBtn.addEventListener('click', () => els.configFile.click());

els.configFile.addEventListener('change', async () => {
  const file = els.configFile.files?.[0];
  if (!file) return;
  try {
    const text = await file.text();
    const parsed = JSON.parse(text);
    config = normalizeConfig(parsed);
    compiled = cache.get(config);
    time = Math.min(time, config.scene.duration);
    if (!els.presetSelect.querySelector('option[value="custom"]')) {
      const option = document.createElement('option');
      option.value = 'custom';
      option.textContent = '已导入 / 本地保存的配置';
      els.presetSelect.prepend(option);
    }
    els.presetSelect.value = 'custom';
    renderAllPanels();
    recompile();
    scheduleSave();
    els.exportInfo.textContent = `已导入配置：${file.name}`;
  } catch (error) {
    showError(`配置导入失败：${error.message}`);
  } finally {
    els.configFile.value = '';
  }
});

els.exportConfigBtn.addEventListener('click', () => {
  downloadBlob(
    new Blob([JSON.stringify(config, null, 2)], { type: 'application/json;charset=utf-8' }),
    `particle-config-seed${config.scene.seed}.json`,
  );
});

// ---------------------------------------------------------------------------
// Transport
// ---------------------------------------------------------------------------

function setPlaying(value) {
  playing = value;
  els.playBtn.textContent = playing ? '⏸ 暂停' : '▶ 播放';
}

function seek(nextTime, pause = false) {
  time = Math.min(Math.max(nextTime, 0), config.scene.duration);
  if (pause) setPlaying(false);
  els.timeSlider.value = String(time);
  paintRange(els.timeSlider);
  els.timeInput.value = time.toFixed(3);
  if (document.activeElement !== els.exportTime) {
    els.exportTime.value = time.toFixed(3);
  }
}

els.playBtn.addEventListener('click', () => setPlaying(!playing));
els.restartBtn.addEventListener('click', () => seek(0, true));
els.stepBackBtn.addEventListener('click', () => seek(time - 0.05, true));
els.stepFwdBtn.addEventListener('click', () => seek(time + 0.05, true));

// Dragging the scrubber pauses so the released frame stays inspectable.
els.timeSlider.addEventListener('pointerdown', () => setPlaying(false));
els.timeSlider.addEventListener('input', () => seek(Number(els.timeSlider.value), false));
els.timeInput.addEventListener('change', () => seek(Number(els.timeInput.value), true));

els.speedSelect.addEventListener('change', () => {
  speed = Number(els.speedSelect.value) || 1;
});
els.loopChk.addEventListener('change', () => { loop = els.loopChk.checked; });
els.hudChk.addEventListener('change', () => { hudEnabled = els.hudChk.checked; });
els.editPathChk.addEventListener('change', () => {
  editMode = els.editPathChk.checked;
  canvas.style.cursor = editMode ? 'crosshair' : 'default';
});

els.timeMarks.addEventListener('click', (event) => {
  const chip = event.target.closest?.('.mark-chip');
  if (!chip) return;
  seek(Number(chip.dataset.t), true);
});

window.addEventListener('keydown', (event) => {
  const tag = event.target?.tagName;
  if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') return;
  if (event.code === 'Space') {
    event.preventDefault();
    setPlaying(!playing);
  } else if (event.code === 'ArrowLeft') {
    event.preventDefault();
    seek(time - 0.05, true);
  } else if (event.code === 'ArrowRight') {
    event.preventDefault();
    seek(time + 0.05, true);
  }
});

// ---------------------------------------------------------------------------
// Canvas path handle dragging
// ---------------------------------------------------------------------------

function toLogical(event) {
  const rect = canvas.getBoundingClientRect();
  return {
    x: ((event.clientX - rect.left) / rect.width) * canvas.width,
    y: ((event.clientY - rect.top) / rect.height) * canvas.height,
  };
}

function hitTestHandle(x, y) {
  for (let pi = 0; pi < config.paths.length; pi += 1) {
    const path = config.paths[pi];
    for (let qi = 0; qi < path.points.length; qi += 1) {
      const point = path.points[qi];
      if (Math.hypot(point.x - x, point.y - y) <= 13) {
        return { pi, qi };
      }
    }
  }
  return null;
}

function syncPointInputs(hit) {
  const path = config.paths[hit.pi];
  const point = path.points[hit.qi];
  const block = els.pathEditor.querySelector(`[data-path-id="${CSS.escape(path.id)}"]`);
  if (!block) return;
  const row = block.querySelector(`.point-row[data-point-index="${hit.qi}"]:not(.angle-row)`);
  if (row) {
    const xInput = row.querySelector('[data-bind="x"]');
    const yInput = row.querySelector('[data-bind="y"]');
    if (xInput && document.activeElement !== xInput) xInput.value = String(Math.round(point.x));
    if (yInput && document.activeElement !== yInput) yInput.value = String(Math.round(point.y));
  }
}

canvas.addEventListener('pointerdown', (event) => {
  if (!editMode) return;
  const logical = toLogical(event);
  const hit = hitTestHandle(logical.x, logical.y);
  if (!hit) return;
  dragHandle = hit;
  canvas.setPointerCapture(event.pointerId);
  canvas.style.cursor = 'grabbing';
  event.preventDefault();
});

canvas.addEventListener('pointermove', (event) => {
  const logical = toLogical(event);
  if (dragHandle) {
    const point = config.paths[dragHandle.pi].points[dragHandle.qi];
    point.x = Math.min(canvas.width, Math.max(0, logical.x));
    point.y = Math.min(canvas.height, Math.max(0, logical.y));
    syncPointInputs(dragHandle);
    recompile();
    scheduleSave();
  } else if (editMode) {
    canvas.style.cursor = hitTestHandle(logical.x, logical.y) ? 'grab' : 'crosshair';
  }
});

function endDrag(event) {
  if (!dragHandle) return;
  dragHandle = null;
  canvas.style.cursor = editMode ? 'crosshair' : 'default';
  try { canvas.releasePointerCapture(event.pointerId); } catch { /* noop */ }
  renderPathEditor(); // refresh angle row / values after drag
  renderMarks();
}
canvas.addEventListener('pointerup', endDrag);
canvas.addEventListener('pointercancel', endDrag);

// ---------------------------------------------------------------------------
// Export
// ---------------------------------------------------------------------------

function readExportTime() {
  const value = Number(els.exportTime.value);
  const t = Number.isFinite(value) ? value : time;
  return Math.min(Math.max(t, 0), config.scene.duration);
}

function exportPNG() {
  const exportTime = readExportTime();
  const collection = collectStates(compiled, exportTime);
  const offscreen = document.createElement('canvas');
  offscreen.width = compiled.config.scene.width;
  offscreen.height = compiled.config.scene.height;
  const offCtx = offscreen.getContext('2d');
  renderScene(offCtx, {
    config: compiled.config,
    collection,
    time: exportTime,
    editPath: false,
    hud: hudEnabled,
    legend: true,
  });
  offscreen.toBlob((blob) => {
    if (!blob) {
      showError('PNG 生成失败（浏览器不支持 canvas.toBlob）');
      return;
    }
    downloadBlob(blob, `particle-preview-t${exportTime.toFixed(3)}.png`);
    els.exportInfo.textContent = `PNG 已导出 t=${exportTime.toFixed(3)}s：${collection.count} 个粒子`;
  }, 'image/png');
}

function exportCSV() {
  const exportTime = readExportTime();
  const collection = collectStates(compiled, exportTime);
  const csv = statesToCSV(collection);
  // U+FEFF BOM so Excel detects UTF-8 for Chinese emitter names.
  downloadBlob(
    new Blob(['\uFEFF', csv], { type: 'text/csv;charset=utf-8' }),
    `particle-states-t${exportTime.toFixed(3)}.csv`,
  );
  els.exportInfo.textContent = `CSV 已导出 t=${exportTime.toFixed(3)}s：${collection.states.length} 行（[出生, 寿命结束) 口径，与 PNG 同源）`;
}

els.exportPngBtn.addEventListener('click', exportPNG);
els.exportCsvBtn.addEventListener('click', exportCSV);

// ---------------------------------------------------------------------------
// In-page state table
// ---------------------------------------------------------------------------

function renderStateTable(collection) {
  const rows = collection.states.slice(0, 60);
  els.tableCount.textContent = `（当前共 ${collection.count} 个，下表显示前 ${rows.length} 行）`;
  els.stateTableBody.innerHTML = rows.map((s) => `
    <tr>
      <td title="${esc(s.id)}">${esc(s.id)}</td>
      <td>${esc(s.emitterName)}</td>
      <td><span class="space-tag ${s.space}">${s.space === 'world' ? '世界' : '局部'}</span></td>
      <td>${s.age.toFixed(3)}</td>
      <td>${s.x.toFixed(1)}</td>
      <td>${s.y.toFixed(1)}</td>
      <td>${s.radius.toFixed(1)}</td>
      <td><span class="swatch" style="background:${s.color}"></span>${s.color}</td>
      <td>${s.alpha.toFixed(2)}</td>
    </tr>`).join('');
}

function updateLiveCounts(collection) {
  for (const group of collection.groups) {
    const badge = els.emitterList.querySelector(`[data-live-count="${CSS.escape(group.emitterId)}"]`);
    if (badge) badge.textContent = `● ${group.states.length}`;
  }
}

function updateActiveMark(timeValue) {
  for (const chip of els.timeMarks.querySelectorAll('.mark-chip')) {
    chip.classList.toggle('active', Math.abs(Number(chip.dataset.t) - timeValue) < 0.011);
  }
}

// ---------------------------------------------------------------------------
// Main render loop (rAF only advances the clock; state is a pure time query)
// ---------------------------------------------------------------------------

function frame(timestamp) {
  if (playing) {
    if (lastFrameTs !== null) {
      const deltaSeconds = Math.min((timestamp - lastFrameTs) / 1000, 0.05);
      time += deltaSeconds * speed;
      if (time >= config.scene.duration) {
        if (loop) {
          time %= config.scene.duration;
        } else {
          time = config.scene.duration;
          setPlaying(false);
        }
      }
    }
    lastFrameTs = timestamp;
  } else {
    lastFrameTs = null;
  }

  const collection = collectStates(compiled, time);
  renderScene(ctx, {
    config: compiled.config,
    collection,
    time,
    editPath: editMode,
    hud: hudEnabled,
    legend: true,
  });

  els.hudBadge.textContent = `t ${time.toFixed(3)}s · ${collection.count} 粒子 · fp ${collection.fingerprint}`;
  if (document.activeElement !== els.timeSlider) {
    els.timeSlider.value = String(time);
    paintRange(els.timeSlider);
  }
  if (document.activeElement !== els.timeInput) {
    els.timeInput.value = time.toFixed(3);
  }
  updateLiveCounts(collection);
  updateActiveMark(time);

  if (timestamp - lastTableUpdate > 150) {
    renderStateTable(collection);
    lastTableUpdate = timestamp;
  }

  requestAnimationFrame(frame);
}

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------

function savedConfigExists() {
  try {
    return Boolean(window.localStorage.getItem(STORAGE_KEY));
  } catch {
    return false;
  }
}

// If the initial config came from localStorage (and no explicit preset query was
// given), expose a "custom" preset entry so the selector reflects the source.
if (savedConfigExists() && !query.get('preset')) {
  const option = document.createElement('option');
  option.value = 'custom';
  option.textContent = '已加载本地保存的配置';
  els.presetSelect.prepend(option);
  els.presetSelect.value = 'custom';
} else {
  const presetFromQuery = query.get('preset');
  els.presetSelect.value = presetFromQuery && PRESETS[presetFromQuery] ? presetFromQuery : 'sharp';
}

renderAllPanels();
setPlaying(playing);
seek(time, false);
paintAllRanges(document);
requestAnimationFrame(frame);
