// Route Lab 浏览器控制器：加载样例/导入 JSON → 分析 → SVG 预览（相机/对照）
// → 方案编辑 → 冲突清单与导出。核心逻辑全部来自 ../src 的纯模块。

import { SAMPLE_INDEX, fetchSample, validateDataset, normalizeDataset } from '../src/dataset.js';
import { analyze } from '../src/analysis.js';
import { recommendStyles, COMBO_CATALOG, COMBO_BY_ID, allowedComboIds } from '../src/styles.js';
import { SIM_MODES } from '../src/cvd.js';
import {
  buildSheetModel, createSheetElement, serializeSheet,
  serializeComparisonSheet, COMPARISON_VIEWS, COMPARISON_LAYOUT,
} from '../src/sheet.js';
import { buildConflictReport, buildMarkdown } from '../src/report.js';

const $ = (id) => document.getElementById(id);
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

const state = {
  dataset: null,
  fileStem: 'route-sample',
  styles: {},
  background: 'day',
  sim: 'normal',
  lanes: true,
  halos: true,
  overlays: true,
  legend: true,
  labels: true,
  compare: false,
  highlight: null,
  camera: { x: 0, y: 0, w: 1200, h: 800 },
};
let lastReport = null;
let toastTimer = null;

function toast(message) {
  const el = $('toast');
  el.textContent = message;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 2600);
}

function download(filename, text, mime) {
  const blob = new Blob([text], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

function baseView() {
  const vb = state.dataset.meta.viewBox;
  return { x: vb[0] ?? 0, y: vb[1] ?? 0, w: vb[2], h: vb[3] };
}

function zoomFactor() {
  return state.dataset.meta.viewBox[2] / state.camera.w;
}

function focusRegion(center, zoom) {
  const vb = state.dataset.meta.viewBox;
  const w = vb[2] / zoom;
  const h = vb[3] / zoom;
  state.camera = { w, h, x: center[0] - w / 2, y: center[1] - h / 2 };
}

function clientToUser(svg, clientX, clientY) {
  const ctm = svg.getScreenCTM();
  if (!ctm) return { x: state.camera.x + state.camera.w / 2, y: state.camera.y + state.camera.h / 2 };
  const point = new DOMPoint(clientX, clientY).matrixTransform(ctm.inverse());
  return { x: point.x, y: point.y };
}

function zoomAround(anchor, scale) {
  const c = state.camera;
  const vb = state.dataset.meta.viewBox;
  const kx = (anchor.x - c.x) / c.w;
  const ky = (anchor.y - c.y) / c.h;
  const nw = clamp(c.w * scale, vb[2] / 14, vb[2] / 0.35);
  c.w = nw;
  c.h = (nw * vb[3]) / vb[2];
  c.x = anchor.x - kx * c.w;
  c.y = anchor.y - ky * c.h;
}

function allSheetSvgs() {
  return [...document.querySelectorAll('#stage svg.route-sheet')];
}

function applyCamera() {
  const c = state.camera;
  for (const svg of allSheetSvgs()) {
    svg.setAttribute('viewBox', `${c.x.toFixed(2)} ${c.y.toFixed(2)} ${c.w.toFixed(2)} ${c.h.toFixed(2)}`);
  }
  $('zoom-readout').textContent =
    `缩放 ×${zoomFactor().toFixed(2)}｜视口 ${Math.round(c.w)}×${Math.round(c.h)} 设计单位`
    + '（滚轮以光标为中心缩放，拖拽平移）';
}

function attachCameraInteractions(svg) {
  svg.addEventListener('wheel', (event) => {
    event.preventDefault();
    const anchor = clientToUser(svg, event.clientX, event.clientY);
    zoomAround(anchor, event.deltaY < 0 ? 1 / 1.18 : 1.18);
    applyCamera();
  }, { passive: false });

  let didDrag = false;
  svg.addEventListener('pointerdown', (event) => {
    if (event.button !== 0) return;
    didDrag = false;
    const startX = event.clientX;
    const startY = event.clientY;
    const startCam = { ...state.camera };
    svg.classList.add('dragging');

    const onMove = (moveEvent) => {
      const dx = moveEvent.clientX - startX;
      const dy = moveEvent.clientY - startY;
      if (Math.abs(dx) + Math.abs(dy) > 4) didDrag = true;
      const ctm = svg.getScreenCTM();
      const sx = ctm?.a || 1;
      const sy = ctm?.d || 1;
      state.camera.x = startCam.x - dx / sx;
      state.camera.y = startCam.y - dy / sy;
      applyCamera();
    };
    const onUp = () => {
      svg.classList.remove('dragging');
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  });

  svg.addEventListener('click', (event) => {
    if (didDrag) { didDrag = false; return; }
    const hit = event.target.closest?.('[data-finding-id]');
    if (hit) locateFinding(hit.getAttribute('data-finding-id'));
  });
}

function renderStage() {
  const stage = $('stage');
  stage.innerHTML = '';
  if (!state.dataset) {
    stage.classList.remove('compare');
    stage.innerHTML = '<div class="loading">正在加载路线样例…</div>';
    return;
  }
  lastReport = analyze(state.dataset, state);

  if (state.compare) {
    stage.classList.add('compare');
    COMPARISON_VIEWS.forEach((view, i) => {
      const viewState = {
        ...state,
        background: view.background,
        sim: view.sim,
        compare: false,
      };
      const rep = analyze(state.dataset, viewState);
      const model = buildSheetModel(state.dataset, viewState, rep, { uid: `live-cmp-${i}` });
      const panel = document.createElement('div');
      panel.className = 'view-panel';
      const caption = document.createElement('div');
      caption.className = 'caption';
      caption.textContent = view.caption;
      const svg = createSheetElement(model);
      panel.appendChild(caption);
      panel.appendChild(svg);
      stage.appendChild(panel);
      attachCameraInteractions(svg);
    });
  } else {
    stage.classList.remove('compare');
    const model = buildSheetModel(state.dataset, state, lastReport, { uid: 'live-main' });
    const svg = createSheetElement(model);
    stage.appendChild(svg);
    attachCameraInteractions(svg);
  }
  applyCamera();
}

function findingCard(f) {
  const card = document.createElement('div');
  card.className = `finding-card sev-${f.severity}${activeFindingId === f.id ? ' active' : ''}`;
  card.tabIndex = 0;
  card.setAttribute('role', 'button');
  card.addEventListener('click', () => locateFinding(f.id));
  card.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); locateFinding(f.id); }
  });

  const top = document.createElement('div');
  top.className = 'finding-top';
  const sev = document.createElement('span');
  sev.className = `sev-tag sev-${f.severity}`;
  sev.textContent = { blocker: '阻断', major: '重要', minor: '轻微', info: '记录' }[f.severity] ?? f.severity;
  const status = document.createElement('span');
  status.className = `status-tag ${f.status}`;
  status.textContent = { open: '未解决', mitigated: '已缓解', accepted: '已接受' }[f.status] ?? f.status;
  top.append(sev, status);

  const title = document.createElement('div');
  title.className = 'finding-title';
  title.textContent = f.title;
  const detail = document.createElement('div');
  detail.className = 'finding-detail';
  detail.textContent = f.detail ?? '';
  const rec = document.createElement('div');
  rec.className = 'finding-rec';
  rec.textContent = '建议：' + (f.recommendation ?? '');

  card.append(top, title, detail, rec);

  if (f.autoFixable && f.fixAction) {
    const actions = document.createElement('div');
    actions.className = 'finding-actions';
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.textContent = f.fixAction === 'recommend-styles'
      ? '应用推荐线形'
      : f.fixAction === 'enable-lanes' ? '开启车道分离' : '开启光晕';
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      if (f.fixAction === 'recommend-styles') applyRecommend();
      if (f.fixAction === 'enable-lanes') {
        state.lanes = true; $('chk-lanes').checked = true; refresh();
      }
      if (f.fixAction === 'enable-halos') {
        state.halos = true; $('chk-halos').checked = true; refresh();
      }
    });
    actions.appendChild(btn);
    card.appendChild(actions);
  }
  return card;
}

function renderFindings() {
  const rep = lastReport;
  if (!rep) return;
  $('summary-badge').textContent = `未解决 ${rep.summary.open} / 共 ${rep.summary.total}`;

  const chips = $('summary-chips');
  chips.innerHTML = '';
  const addChip = (text, cls = '') => {
    const span = document.createElement('span');
    span.className = `chip ${cls}`;
    span.textContent = text;
    chips.appendChild(span);
  };
  addChip(`共享走廊 ${rep.summary.corridors}`);
  addChip(`交点簇 ${rep.summary.crossings}`);
  addChip(`极近线对 ${rep.summary.closePairs}`);
  addChip(`开放问题 ${rep.summary.open}`, 'open');
  addChip(`已缓解 ${rep.summary.mitigated}`, 'mit');

  const zoomBox = $('zoom-cards');
  zoomBox.innerHTML = '';
  for (const zc of rep.zoomChecks) {
    const card = document.createElement('div');
    card.className = 'zoom-card';
    card.style.cursor = 'pointer';
    card.title = '点击定位到该近线对';
    card.addEventListener('click', () => {
      const f = rep.findings.find((x) => x.kind === 'close-lines' && x.closeId === zc.closeId);
      if (f) locateFinding(f.id);
    });
    const t = document.createElement('div');
    t.className = 'zc-title';
    t.textContent = `缩放核验 · ${zc.pair.join(' / ')}（净距 ${zc.distanceUnits} 单位）`;
    const levels = document.createElement('div');
    levels.className = 'zoom-levels';
    for (const lvl of zc.levels) {
      const span = document.createElement('span');
      span.className = `zoom-level ${lvl.pass ? 'pass' : 'fail'}`;
      span.textContent = `${lvl.zoom}× → ${lvl.gapPx}px${lvl.pass ? ' ✓' : ''}`;
      levels.appendChild(span);
    }
    card.append(t, levels);
    zoomBox.appendChild(card);
  }

  const list = $('finding-list');
  list.innerHTML = '';
  for (const f of rep.findings) list.appendChild(findingCard(f));
}

function renderStyleEditor() {
  const wrap = $('style-list');
  wrap.innerHTML = '';
  for (const route of state.dataset.routes) {
    const row = document.createElement('div');
    row.className = 'style-row';

    const swatch = document.createElement('span');
    swatch.className = 'swatch' + (route.protectedColor !== false ? ' locked' : '');
    swatch.style.background = route.color;
    swatch.title = route.protectedColor !== false
      ? `受保护既定颜色 ${route.color}：不会被自动修改`
      : `路线颜色 ${route.color}`;

    const col = document.createElement('div');
    const nameLine = document.createElement('div');
    nameLine.className = 'name';
    const name = document.createElement('span');
    name.textContent = route.name;
    const prot = document.createElement('span');
    prot.className = 'prot';
    prot.textContent = route.protectedColor !== false ? '保护色 · 锁定' : '';
    nameLine.append(name, prot);

    const select = document.createElement('select');
    select.setAttribute('aria-label', `${route.name} 的线形与标记组合`);
    const allowed = allowedComboIds(route);
    for (const id of allowed) {
      const opt = document.createElement('option');
      opt.value = id;
      opt.textContent = COMBO_BY_ID[id]?.label ?? id;
      select.appendChild(opt);
    }
    const current = state.styles[route.id] ?? route.style?.combo ?? 'solid-circle';
    if (!allowed.includes(current)) {
      const opt = document.createElement('option');
      opt.value = current;
      opt.textContent = `当前：${current}（不在允许清单）`;
      select.appendChild(opt);
    }
    select.value = current;
    select.addEventListener('change', () => {
      state.styles[route.id] = select.value;
      refresh();
    });

    col.append(nameLine, select);
    row.append(swatch, col);
    wrap.appendChild(row);
  }
}

function renderScenarios() {
  const box = $('scenario-buttons');
  box.innerHTML = '';
  for (const sc of state.dataset.scenarios) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.textContent = sc.title;
    btn.dataset.scenario = sc.id;
    btn.addEventListener('click', () => {
      state.highlight = null;
      focusRegion(sc.center, sc.zoom);
      box.querySelectorAll('button').forEach((b) => b.classList.toggle('active', b === btn));
      renderStage();
    });
    box.appendChild(btn);
  }
}

function syncControlState() {
  document.querySelectorAll('#bg-seg button').forEach((b) => {
    b.classList.toggle('active', b.dataset.bg === state.background);
  });
  $('sim-select').value = state.sim;
  $('chk-lanes').checked = state.lanes;
  $('chk-halos').checked = state.halos;
  $('chk-overlays').checked = state.overlays;
  $('chk-legend').checked = state.legend;
  $('chk-labels').checked = state.labels;
  $('chk-compare').checked = state.compare;
}

function refresh() {
  renderStage();
  renderFindings();
}

function locateFinding(id) {
  const f = lastReport?.findings.find((x) => x.id === id);
  if (!f) return;
  activeFindingId = id;
  if (f.location && Number.isFinite(f.location.x)) {
    state.highlight = { x: f.location.x, y: f.location.y };
    focusRegion([f.location.x, f.location.y], f.kind === 'close-lines' ? 3.2 : 2.4);
  }
  renderStage();
  renderFindings();
  const card = [...$('finding-list').children].find((c) => c.classList.contains('active'));
  card?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
}

function applyRecommend() {
  const rec = recommendStyles(state.dataset);
  if (!rec) {
    toast('无法在各路线允许组合内分配互不相同的搭配，请手动选择');
    return;
  }
  state.styles = rec;
  renderStyleEditor();
  refresh();
  toast('已应用推荐线形/标记：只改样式，未触碰任何受保护颜色');
}

function loadDataset(dataset, fileStem) {
  state.dataset = dataset;
  state.fileStem = fileStem || 'route-sample';
  state.styles = Object.fromEntries(dataset.routes.map((r) => [r.id, r.style?.combo ?? null]));
  state.background = 'day';
  state.sim = 'normal';
  state.compare = false;
  state.highlight = null;
  state.camera = baseView();
  activeFindingId = null;
  syncControlState();
  renderScenarios();
  renderStyleEditor();
  refresh();
}

async function loadSampleEntry(entry) {
  $('stage').innerHTML = '<div class="loading">正在加载样例…</div>';
  try {
    const dataset = await fetchSample(entry);
    loadDataset(dataset, entry.file.replace(/\.json$/, ''));
    toast(`已加载样例：${dataset.meta.title}`);
  } catch (err) {
    toast(`样例加载失败：${err.message}`);
  }
}

function exportSvg(stateSnapshot, filename) {
  const rep = analyze(state.dataset, stateSnapshot);
  const model = buildSheetModel(state.dataset, stateSnapshot, rep, { uid: 'export' });
  download(filename, serializeSheet(model), 'image/svg+xml;charset=utf-8');
}

function bindControls() {
  const sampleSelect = $('sample-select');
  for (const item of SAMPLE_INDEX) {
    const opt = document.createElement('option');
    opt.value = item.file;
    opt.textContent = item.label;
    sampleSelect.appendChild(opt);
  }
  sampleSelect.addEventListener('change', () => {
    const entry = SAMPLE_INDEX.find((s) => s.file === sampleSelect.value);
    if (entry) loadSampleEntry(entry);
  });

  const simSelect = $('sim-select');
  for (const mode of SIM_MODES) {
    const opt = document.createElement('option');
    opt.value = mode.id;
    opt.textContent = mode.label;
    simSelect.appendChild(opt);
  }
  simSelect.addEventListener('change', () => { state.sim = simSelect.value; refresh(); });

  document.querySelectorAll('#bg-seg button').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.background = btn.dataset.bg;
      syncControlState();
      refresh();
    });
  });

  const toggleBindings = [
    ['chk-lanes', 'lanes'], ['chk-halos', 'halos'], ['chk-overlays', 'overlays'],
    ['chk-legend', 'legend'], ['chk-labels', 'labels'], ['chk-compare', 'compare'],
  ];
  for (const [id, key] of toggleBindings) {
    $(id).addEventListener('change', (e) => {
      state[key] = e.target.checked;
      refresh();
    });
  }

  $('btn-recommend').addEventListener('click', applyRecommend);

  $('zoom-in').addEventListener('click', () => {
    const c = state.camera;
    zoomAround({ x: c.x + c.w / 2, y: c.y + c.h / 2 }, 1 / 1.25);
    applyCamera();
  });
  $('zoom-out').addEventListener('click', () => {
    const c = state.camera;
    zoomAround({ x: c.x + c.w / 2, y: c.y + c.h / 2 }, 1.25);
    applyCamera();
  });
  $('zoom-reset').addEventListener('click', () => {
    state.highlight = null;
    state.camera = baseView();
    refresh();
  });

  $('btn-import').addEventListener('click', () => $('file-input').click());
  $('file-input').addEventListener('change', async (event) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    try {
      const raw = JSON.parse(await file.text());
      const check = validateDataset(raw);
      if (!check.ok) throw new Error(check.errors.join('；'));
      const dataset = normalizeDataset(raw);
      const select = $('sample-select');
      const value = `import:${file.name}`;
      let opt = [...select.options].find((o) => o.value === value);
      if (!opt) {
        opt = document.createElement('option');
        opt.value = value;
        opt.textContent = `导入：${file.name}`;
        select.appendChild(opt);
      }
      select.value = value;
      loadDataset(dataset, file.name.replace(/\.json$/i, ''));
      toast(`已导入本地路线数据：${file.name}`);
    } catch (err) {
      toast(`导入失败：${err.message}`);
    }
  });

  // 拖拽 JSON 到页面任意位置导入
  window.addEventListener('dragover', (e) => e.preventDefault());
  window.addEventListener('drop', async (e) => {
    e.preventDefault();
    const file = e.dataTransfer?.files?.[0];
    if (!file || !file.name.endsWith('.json')) return;
    try {
      const raw = JSON.parse(await file.text());
      const check = validateDataset(raw);
      if (!check.ok) throw new Error(check.errors.join('；'));
      loadDataset(normalizeDataset(raw), file.name.replace(/\.json$/i, ''));
      toast(`已拖入并导入：${file.name}`);
    } catch (err) {
      toast(`导入失败：${err.message}`);
    }
  });

  $('export-svg').addEventListener('click', () => {
    if (!state.dataset) return;
    exportSvg(state, `${state.fileStem}.${state.background}.${state.sim}.svg`);
    toast('已导出当前视图 SVG（含当前模拟滤镜与背景）');
  });
  $('export-svg-canonical').addEventListener('click', () => {
    if (!state.dataset) return;
    const snapshot = { ...state, sim: 'normal', highlight: null };
    exportSvg(snapshot, `${state.fileStem}.${state.background}.scheme.svg`);
    toast('已导出方案 SVG：受保护色为原色，背景为当前选择');
  });
  $('export-compare').addEventListener('click', () => {
    if (!state.dataset) return;
    const panels = COMPARISON_VIEWS.map((view, i) => {
      const snapshot = { ...state, background: view.background, sim: view.sim, highlight: null, compare: false };
      const rep = analyze(state.dataset, snapshot);
      const model = buildSheetModel(state.dataset, snapshot, rep, { uid: `export-cmp-${i}` });
      const slot = COMPARISON_LAYOUT.panels[i];
      return { model, caption: view.caption, x: slot.x, y: slot.y, w: slot.w, h: slot.h };
    });
    const svg = serializeComparisonSheet({
      title: `${state.dataset.meta.title} · 昼/夜 × 色觉模拟对照`,
      subtitle: state.dataset.meta.subtitle,
      panels,
      layout: COMPARISON_LAYOUT,
    });
    download(`${state.fileStem}.compare.svg`, svg, 'image/svg+xml;charset=utf-8');
    toast('已导出 2×2 对照 SVG（同一几何/线形/图例）');
  });
  $('export-json').addEventListener('click', () => {
    if (!state.dataset) return;
    const report = lastReport ?? analyze(state.dataset, state);
    const doc = buildConflictReport(state.dataset, state, report);
    download(`${state.fileStem}.conflicts.json`, JSON.stringify(doc, null, 2), 'application/json;charset=utf-8');
    toast('已导出冲突清单 JSON');
  });
  $('export-md').addEventListener('click', () => {
    if (!state.dataset) return;
    const report = lastReport ?? analyze(state.dataset, state);
    download(`${state.fileStem}.conflicts.md`, buildMarkdown(state.dataset, state, report), 'text/markdown;charset=utf-8');
    toast('已导出冲突清单 Markdown');
  });
}

bindControls();
loadSampleEntry(SAMPLE_INDEX[0]);
