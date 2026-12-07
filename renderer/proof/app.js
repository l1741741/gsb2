// 视差校样台浏览器端逻辑。
// 只依赖 ../src/parallax 的同构核心；预览、路径检测、导出共用 renderFrame /
// findFirstGap，因此屏幕上看到的像素与下载的 PNG 来自同一缓冲、同一坐标映射。

import { validateProject, attachImages, normalizePath, clampView, formatView } from '../src/parallax/geometry.js';
import {
  renderFrame, renderLayerBuffer, inspectPixel, putBufferToCanvas, gapClassName, analyzeCoverage,
} from '../src/parallax/composite.js';
import { findFirstGap } from '../src/parallax/path.js';

const $ = (id) => document.getElementById(id);

const els = {
  projectMeta: $('projectMeta'),
  btnSample: $('btnSample'),
  btnFolder: $('btnFolder'),
  folderInput: $('folderInput'),
  btnExportComposite: $('btnExportComposite'),
  btnExportDiagnostic: $('btnExportDiagnostic'),
  modeSeg: document.querySelector('.seg'),
  zoomGroup: document.querySelector('.zoom-group'),
  showGuides: $('showGuides'),
  stageWrap: $('stageWrap'),
  stage: $('stage'),
  viewCanvas: $('viewCanvas'),
  guideCanvas: $('guideCanvas'),
  statView: $('statView'),
  statGap: $('statGap'),
  statOutside: $('statOutside'),
  statEmpty: $('statEmpty'),
  statBounds: $('statBounds'),
  inspectorEmpty: $('inspectorEmpty'),
  inspectorBody: $('inspectorBody'),
  vxRange: $('vxRange'),
  vyRange: $('vyRange'),
  vxNumber: $('vxNumber'),
  vyNumber: $('vyNumber'),
  vxMin: $('vxMin'),
  vxMax: $('vxMax'),
  vyMin: $('vyMin'),
  vyMax: $('vyMax'),
  btnResetView: $('btnResetView'),
  btnFreeze: $('btnFreeze'),
  freezePanel: $('freezePanel'),
  freezeView: $('freezeView'),
  restThumb: $('restThumb'),
  frozenThumb: $('frozenThumb'),
  restGap: $('restGap'),
  frozenGap: $('frozenGap'),
  btnClearFreeze: $('btnClearFreeze'),
  btnLocateFreeze: $('btnLocateFreeze'),
  layerList: $('layerList'),
  pathStep: $('pathStep'),
  pathJson: $('pathJson'),
  btnApplyPath: $('btnApplyPath'),
  btnRunPath: $('btnRunPath'),
  pathProgress: $('pathProgress'),
  pathProgressText: $('pathProgressText'),
  pathResult: $('pathResult'),
  prIndex: $('prIndex'),
  prView: $('prView'),
  prDistance: $('prDistance'),
  prCount: $('prCount'),
  prClass: $('prClass'),
  prBounds: $('prBounds'),
  pathCompositeThumb: $('pathCompositeThumb'),
  pathDiagnosticThumb: $('pathDiagnosticThumb'),
  trajectoryCanvas: $('trajectoryCanvas'),
  btnLocateFirst: $('btnLocateFirst'),
  btnExportPathDiag: $('btnExportPathDiag'),
  btnExportPathComposite: $('btnExportPathComposite'),
  btnExportTraceCsv: $('btnExportTraceCsv'),
  scanStep: $('scanStep'),
  btnScanRange: $('btnScanRange'),
  rangeCanvas: $('rangeCanvas'),
  scanStatus: $('scanStatus'),
  toast: $('toast'),
};

const state = {
  project: null,
  imageMap: new Map(),
  view: { x: 0, y: 0 },
  mode: 'composite',
  zoomMode: 'fit',
  hover: null,
  highlightLayer: null,
  lastFrame: null,
  frozen: null,
  pathResult: null,
  currentPath: null,
  rangeGrid: null,
  miniCanvases: new Map(),
  renderQueued: false,
  inspectQueued: false,
};

let toastTimer = 0;
function toast(message, isError = false) {
  els.toast.textContent = message;
  els.toast.classList.toggle('error', isError);
  els.toast.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => els.toast.classList.remove('show'), 3200);
}

function yieldToUI() {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

// ---------- 图片载入 ----------
function loadImageBufferFromUrl(url) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      try {
        const canvas = document.createElement('canvas');
        canvas.width = img.naturalWidth;
        canvas.height = img.naturalHeight;
        const ctx = canvas.getContext('2d', { willReadFrequently: true });
        ctx.drawImage(img, 0, 0);
        const imageData = ctx.getImageData(0, 0, canvas.width, canvas.height);
        resolve({ width: canvas.width, height: canvas.height, data: imageData.data });
      } catch (error) {
        reject(new Error(`读取图片像素失败（可能是跨域限制）：${url}；${error.message}`));
      }
    };
    img.onerror = () => reject(new Error(`图片加载失败：${url}`));
    img.src = url;
  });
}

async function loadImageBufferFromFile(file) {
  try {
    const bitmap = await createImageBitmap(file);
    const canvas = document.createElement('canvas');
    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(bitmap, 0, 0);
    const imageData = ctx.getImageData(0, 0, canvas.width, canvas.height);
    bitmap.close?.();
    return { width: canvas.width, height: canvas.height, data: imageData.data };
  } catch {
    // 退路：Image + objectURL（某些浏览器对 File 的 createImageBitmap 解码差异）
    const url = URL.createObjectURL(file);
    try {
      return await loadImageBufferFromUrl(url);
    } finally {
      URL.revokeObjectURL(url);
    }
  }
}

// ---------- 工程装载 ----------
async function loadSampleProject() {
  els.projectMeta.textContent = '正在加载内置样片…';
  const projectUrl = new URL('../samples/parallax/project.json', document.baseURI).href;
  const response = await fetch(projectUrl);
  if (!response.ok) throw new Error(`样片清单获取失败 HTTP ${response.status}（请用 npm run demo 启动后访问 /proof/，或改用「打开本地工程文件夹」）`);
  const raw = await response.json();
  const project = validateProject(raw);
  const imageMap = new Map();
  for (const layer of project.layers) {
    const url = new URL(layer.src, projectUrl).href;
    imageMap.set(layer.id, await loadImageBufferFromUrl(url));
  }
  attachImages(project, imageMap);
  installProject(project, imageMap, '内置样片 · samples/parallax（夜色海湾三层）');
  toast('内置三层样片已加载：试试拖动画面，或直接运行路径检测');
}

async function loadFolderProject(files) {
  const list = [...files];
  const manifest = list.find((f) => (f.webkitRelativePath || '').endsWith('/project.json'))
    ?? list.find((f) => f.name === 'project.json' && f.type.includes('json'))
    ?? list.find((f) => f.name.endsWith('.json'));
  if (!manifest) throw new Error('所选文件夹中没有 project.json 清单');
  const raw = JSON.parse(await manifest.text());
  const project = validateProject(raw);
  const imageMap = new Map();
  for (const layer of project.layers) {
    const base = layer.src.split('/').pop();
    const matched = list.find((f) => {
      const rel = f.webkitRelativePath || f.name;
      return rel.endsWith(`/${layer.src}`) || rel.endsWith(layer.src) || f.name === base;
    });
    if (!matched) throw new Error(`图层「${layer.name}」的图片找不到：${layer.src}`);
    imageMap.set(layer.id, await loadImageBufferFromFile(matched));
  }
  attachImages(project, imageMap);
  const folderName = (manifest.webkitRelativePath || '').split('/')[0] || '本地文件夹';
  installProject(project, imageMap, `本地工程 · ${folderName}`);
  toast(`工程「${project.name}」加载完成`);
}

function installProject(project, imageMap, sourceLabel) {
  state.project = project;
  state.imageMap = imageMap;
  state.view = { x: 0, y: 0 };
  state.frozen = null;
  state.pathResult = null;
  state.rangeGrid = null;
  state.highlightLayer = null;
  state.currentPath = project.path ? normalizePath({ ...project.path, step: project.path.step }) : null;

  if (!project.viewRange) {
    project.viewRange = {
      x: [-Math.round(project.frame.width / 4), Math.round(project.frame.width / 4)],
      y: [-Math.round(project.frame.height / 4), Math.round(project.frame.height / 4)],
    };
  }

  els.projectMeta.textContent = `${project.name} ｜ 取景框 ${project.frame.width}×${project.frame.height} ｜ ${sourceLabel}`;
  document.title = `${project.name} · 视差校样台`;

  const [xmin, xmax] = project.viewRange.x;
  const [ymin, ymax] = project.viewRange.y;
  for (const [range, number, minEl, maxEl, min, max] of [
    [els.vxRange, els.vxNumber, els.vxMin, els.vxMax, xmin, xmax],
    [els.vyRange, els.vyNumber, els.vyMin, els.vyMax, ymin, ymax],
  ]) {
    range.min = String(min); range.max = String(max); range.value = '0';
    number.min = String(min); number.max = String(max); number.value = '0';
    minEl.textContent = String(min); maxEl.textContent = String(max);
  }

  els.pathStep.value = String(project.path?.step ?? 4);
  els.pathJson.value = project.path ? JSON.stringify(project.path.points, null, 2) : '[]';
  els.pathResult.hidden = true;
  els.pathProgress.hidden = true;
  els.freezePanel.hidden = true;
  els.rangeCanvas.hidden = true;
  els.scanStatus.textContent = '';
  els.btnExportComposite.disabled = false;
  els.btnExportDiagnostic.disabled = false;

  buildLayerList();
  applyZoom('fit');
  renderMain();
}

// ---------- 图层列表 ----------
function buildLayerList() {
  els.layerList.innerHTML = '';
  state.miniCanvases.clear();
  for (const layer of state.project.layers) {
    const row = document.createElement('div');
    row.className = 'layer-row';
    row.dataset.id = layer.id;
    row.style.setProperty('--layer-color', layer.guideColor);

    const top = document.createElement('div');
    top.className = 'layer-top';
    const dot = document.createElement('span');
    dot.className = 'layer-dot';
    dot.style.background = layer.guideColor;
    const name = document.createElement('span');
    name.className = 'layer-name';
    name.textContent = `${layer.name}（${layer.id}）`;
    const eye = document.createElement('input');
    eye.type = 'checkbox';
    eye.className = 'layer-eye';
    eye.checked = layer.visible;
    eye.title = '显示 / 隐藏该层（影响合成与露空判定）';
    eye.addEventListener('click', (event) => event.stopPropagation());
    eye.addEventListener('change', () => {
      layer.visible = eye.checked;
      row.classList.toggle('dim', !eye.checked);
      scheduleRender();
    });
    top.append(dot, name, eye);

    const meta = document.createElement('div');
    meta.className = 'layer-meta';
    meta.innerHTML =
      `<span>视差 p (${layer.parallax.x}, ${layer.parallax.y})</span>` +
      `<span>画布 ${layer.canvas.width}×${layer.canvas.height} @ (${layer.position.x}, ${layer.position.y})</span>` +
      `<span class="layer-offset">框内偏移 Δ (0, 0)</span>` +
      `<span class="layer-rect">框内矩形 —</span>`;

    const miniWrap = document.createElement('div');
    miniWrap.className = 'layer-mini';
    const mini = document.createElement('canvas');
    mini.width = state.project.frame.width;
    mini.height = state.project.frame.height;
    mini.title = `「${layer.name}」在当前视点下的单独像素预览`;
    miniWrap.appendChild(mini);

    row.append(top, meta, miniWrap);
    row.addEventListener('click', () => {
      state.highlightLayer = state.highlightLayer === layer.id ? null : layer.id;
      for (const child of els.layerList.children) {
        child.classList.toggle('highlight', child.dataset.id === state.highlightLayer);
      }
      drawGuides();
    });
    els.layerList.appendChild(row);
    state.miniCanvases.set(layer.id, mini);
  }
}

function updateLayerRows(frame) {
  for (const rect of frame.layerRects) {
    const row = els.layerList.querySelector(`.layer-row[data-id="${CSS.escape(rect.id)}"]`);
    if (!row) continue;
    const layer = state.project.layers.find((l) => l.id === rect.id);
    const dx = -layer.parallax.x * state.view.x;
    const dy = -layer.parallax.y * state.view.y;
    row.querySelector('.layer-offset').textContent =
      `框内偏移 Δ (${round2(dx)}, ${round2(dy)})`;
    row.querySelector('.layer-rect').textContent =
      `框内矩形 (${round2(rect.x)}, ${round2(rect.y)}) ${rect.width}×${rect.height}`;
    const mini = state.miniCanvases.get(rect.id);
    if (mini) {
      const buffer = renderLayerBuffer(state.project, state.imageMap, state.view, rect.id);
      putBufferToCanvas(mini, buffer);
    }
  }
}

function round2(n) {
  const r = Math.round(n * 100) / 100;
  return Object.is(r, -0) ? '0' : String(r);
}

// ---------- 主渲染 ----------
function scheduleRender() {
  if (state.renderQueued) return;
  state.renderQueued = true;
  requestAnimationFrame(() => {
    state.renderQueued = false;
    renderMain();
  });
}

function renderMain() {
  if (!state.project) return;
  const frame = renderFrame(state.project, state.imageMap, state.view);
  state.lastFrame = frame;

  const buffer = state.mode === 'diagnostic' ? frame.diagnostic : frame.composite;
  putBufferToCanvas(els.viewCanvas, buffer);

  els.statView.textContent = formatView(frame.view);
  els.statGap.textContent = String(frame.gapCount);
  els.statGap.className = frame.gapCount > 0 ? 'gap-hot' : 'gap-zero';
  els.statOutside.textContent = String(frame.outsideCount);
  els.statEmpty.textContent = String(frame.bottomEmptyCount);
  els.statBounds.textContent = frame.gapBounds
    ? `x ${frame.gapBounds.minX}–${frame.gapBounds.maxX}, y ${frame.gapBounds.minY}–${frame.gapBounds.maxY}`
    : '无';

  updateLayerRows(frame);
  drawGuides();
  updateInspector();
}

// 标注层：各层有效画布映射框 + 静止原点到当前原点的偏移向量 + 悬停十字。
function drawGuides() {
  const canvas = els.guideCanvas;
  const W = state.project.frame.width;
  const H = state.project.frame.height;
  if (canvas.width !== W) canvas.width = W;
  if (canvas.height !== H) canvas.height = H;
  const ctx = canvas.getContext('2d');
  ctx.clearRect(0, 0, W, H);
  if (!state.project) return;

  const show = els.showGuides.checked && state.mode === 'composite';
  if (show) {
    for (const rect of state.lastFrame?.layerRects ?? []) {
      const highlighted = state.highlightLayer === rect.id;
      const dimmed = state.highlightLayer && !highlighted;
      ctx.save();
      ctx.globalAlpha = dimmed ? 0.25 : 0.95;
      ctx.strokeStyle = rect.color;
      ctx.lineWidth = highlighted ? 3 : 1.6;
      ctx.setLineDash(highlighted ? [8, 4] : []);
      ctx.strokeRect(rect.x + 0.5, rect.y + 0.5, rect.width - 1, rect.height - 1);
      ctx.setLineDash([]);

      // 偏移向量：静止时画布原点 -> 当前原点
      const rest = state.project.layers.find((l) => l.id === rect.id);
      const restX = rest.position.x - state.project.frame.x;
      const restY = rest.position.y - state.project.frame.y;
      ctx.strokeStyle = rect.color;
      ctx.globalAlpha = dimmed ? 0.18 : 0.5;
      ctx.lineWidth = 1;
      ctx.setLineDash([4, 5]);
      ctx.beginPath();
      ctx.moveTo(restX, restY);
      ctx.lineTo(rect.x, rect.y);
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.globalAlpha = dimmed ? 0.25 : 1;
      ctx.fillStyle = rect.color;
      ctx.fillRect(rect.x - 3, rect.y - 3, 6, 6);

      // 名称与偏移标签
      const label = `${rect.name}  Δ(${round2(-rest.parallax.x * state.view.x)}, ${round2(-rest.parallax.y * state.view.y)})`;
      ctx.font = '600 13px ui-sans-serif, "PingFang SC", sans-serif';
      const tw = ctx.measureText(label).width;
      let lx = rect.x + 6;
      let ly = rect.y + 18;
      lx = Math.max(4, Math.min(W - tw - 14, lx));
      ly = Math.max(16, Math.min(H - 6, ly));
      ctx.fillStyle = 'rgba(6, 14, 24, 0.82)';
      ctx.fillRect(lx - 5, ly - 13, tw + 10, 20);
      ctx.fillStyle = rect.color;
      ctx.fillText(label, lx, ly + 2);
      ctx.restore();
    }
  }

  // 悬停十字与坐标
  if (state.hover) {
    const { px, py } = state.hover;
    ctx.save();
    ctx.strokeStyle = 'rgba(255,255,255,0.9)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(px + 0.5, 0); ctx.lineTo(px + 0.5, H);
    ctx.moveTo(0, py + 0.5); ctx.lineTo(W, py + 0.5);
    ctx.stroke();
    ctx.strokeStyle = '#000';
    ctx.strokeRect(px - 4.5, py - 4.5, 9, 9);
    ctx.strokeStyle = '#fff';
    ctx.strokeRect(px - 3.5, py - 3.5, 7, 7);
    ctx.restore();
  }
}

// ---------- 像素检查器 ----------
function updateInspector() {
  if (!state.project || !state.hover) {
    els.inspectorEmpty.hidden = false;
    els.inspectorBody.hidden = true;
    return;
  }
  const { px, py } = state.hover;
  const info = inspectPixel(state.project, state.imageMap, state.view, px, py);
  if (!info) return;
  els.inspectorEmpty.hidden = true;
  els.inspectorBody.hidden = false;

  const badgeClass = info.isGap ? (info.gapClass === 1 ? 'red' : 'orange') : 'ok';
  const badgeText = info.isGap ? gapClassName(info.gapClass) : '有有效覆盖（非露空）';
  const chainHtml = info.layerChain.map((layer) => {
    const alpha = layer.rgba ? layer.rgba[3] : null;
    const aText = alpha === null ? '图外' : `α=${alpha}`;
    const color = layer.rgba ? `rgb(${layer.rgba[0]},${layer.rgba[1]},${layer.rgba[2]})` : 'transparent';
    return `<div class="chain-row ${layer.visible ? '' : 'dim'}">
      <span class="chain-dot" style="background:${layer.id === state.project.layers[0].id ? '#ffd23f' : '#7fa8c4'}"></span>
      <span class="chain-name" title="${layer.name}">${layer.name}</span>
      <span class="chain-src">源(${layer.source.x}, ${layer.source.y}) ${layer.insideCanvas ? '' : '· 画布外'}</span>
      <span class="chain-alpha" style="color:${color}">${aText}</span>
    </div>`;
  }).join('');

  els.inspectorBody.innerHTML = `
    <div class="insp-head">
      <span class="coord">框内像素 (${px}, ${py})</span>
      <span class="coord">设计坐标 (${info.designCoord.x}, ${info.designCoord.y})</span>
      <span class="coord">视点 ${formatView(info.view)}</span>
      <span class="badge ${badgeClass}">${badgeText}</span>
    </div>
    <div class="layer-chain">${chainHtml}</div>`;
}

// ---------- 视点控件 ----------
function setView(x, y, { syncControls = true } = {}) {
  if (!state.project) return;
  const clamped = clampView(state.project, { x: Number.isFinite(x) ? x : state.view.x, y: Number.isFinite(y) ? y : state.view.y });
  state.view = clamped;
  if (syncControls) {
    els.vxRange.value = String(clamped.x);
    els.vyRange.value = String(clamped.y);
    els.vxNumber.value = String(round2(clamped.x));
    els.vyNumber.value = String(round2(clamped.y));
  }
  scheduleRender();
}

function bindViewControls() {
  els.vxRange.addEventListener('input', () => setView(Number(els.vxRange.value), state.view.y));
  els.vyRange.addEventListener('input', () => setView(state.view.x, Number(els.vyRange.value)));
  els.vxNumber.addEventListener('change', () => setView(Number(els.vxNumber.value), state.view.y));
  els.vyNumber.addEventListener('change', () => setView(state.view.x, Number(els.vyNumber.value)));
  els.btnResetView.addEventListener('click', () => setView(0, 0));

  els.modeSeg.addEventListener('click', (event) => {
    const btn = event.target.closest('.seg-btn');
    if (!btn) return;
    state.mode = btn.dataset.mode;
    for (const b of els.modeSeg.querySelectorAll('.seg-btn')) {
      const active = b === btn;
      b.classList.toggle('active', active);
      b.setAttribute('aria-selected', String(active));
    }
    renderMain();
  });

  els.zoomGroup.addEventListener('click', (event) => {
    const btn = event.target.closest('.zoom-btn');
    if (!btn) return;
    for (const b of els.zoomGroup.querySelectorAll('.zoom-btn')) b.classList.toggle('active', b === btn);
    state.zoomMode = btn.dataset.zoom === 'fit' ? 'fit' : Number(btn.dataset.zoom);
    applyZoom(state.zoomMode);
  });
  els.showGuides.addEventListener('change', drawGuides);
  window.addEventListener('resize', () => { if (state.zoomMode === 'fit') applyZoom('fit'); });
}

function applyZoom(mode) {
  if (!state.project) return;
  const W = state.project.frame.width;
  const H = state.project.frame.height;
  let z;
  if (mode === 'fit') {
    const pad = 8;
    z = Math.min(
      (els.stageWrap.clientWidth - pad) / W,
      (els.stageWrap.clientHeight - pad) / H,
      1, // 适应模式不放大超过 1:1，避免小屏过度放大
    );
    z = Math.max(0.1, z);
  } else {
    z = mode;
  }
  els.stage.style.width = `${Math.round(W * z)}px`;
  els.stage.style.height = `${Math.round(H * z)}px`;
}

// ---------- 舞台指针 / 键盘 ----------
function bindStageInteraction() {
  const stage = els.stage;
  let drag = null;

  function toInternal(event) {
    const rect = stage.getBoundingClientRect();
    return {
      px: ((event.clientX - rect.left) / rect.width) * state.project.frame.width,
      py: ((event.clientY - rect.top) / rect.height) * state.project.frame.height,
    };
  }

  stage.addEventListener('pointerdown', (event) => {
    if (!state.project || event.button !== 0) return;
    stage.focus();
    const p = toInternal(event);
    drag = { startPx: p.px, startPy: p.py, startView: { ...state.view }, pointerId: event.pointerId };
    stage.setPointerCapture(event.pointerId);
    stage.classList.add('dragging');
  });

  stage.addEventListener('pointermove', (event) => {
    if (!state.project) return;
    const p = toInternal(event);
    if (drag) {
      const nx = Math.round(drag.startView.x + (p.px - drag.startPx));
      const ny = Math.round(drag.startView.y + (p.py - drag.startPy));
      setView(nx, ny);
    } else {
      const px = Math.max(0, Math.min(state.project.frame.width - 1, Math.floor(p.px)));
      const py = Math.max(0, Math.min(state.project.frame.height - 1, Math.floor(p.py)));
      if (!state.hover || state.hover.px !== px || state.hover.py !== py) {
        state.hover = { px, py };
        if (!state.inspectQueued) {
          state.inspectQueued = true;
          requestAnimationFrame(() => { state.inspectQueued = false; updateInspector(); drawGuides(); });
        }
      }
    }
  });

  function endDrag(event) {
    if (!drag) return;
    try { stage.releasePointerCapture(drag.pointerId); } catch { /* 已释放 */ }
    drag = null;
    stage.classList.remove('dragging');
  }
  stage.addEventListener('pointerup', endDrag);
  stage.addEventListener('pointercancel', endDrag);
  stage.addEventListener('pointerleave', () => {
    if (!drag) { state.hover = null; updateInspector(); drawGuides(); }
  });

  stage.addEventListener('keydown', (event) => {
    if (!state.project) return;
    const step = event.shiftKey ? 10 : 1;
    let dx = 0; let dy = 0;
    if (event.key === 'ArrowLeft') dx = -step;
    else if (event.key === 'ArrowRight') dx = step;
    else if (event.key === 'ArrowUp') dy = -step;
    else if (event.key === 'ArrowDown') dy = step;
    else return;
    event.preventDefault();
    setView(state.view.x + dx, state.view.y + dy);
  });
}

// ---------- 冻结对照 ----------
function bindFreeze() {
  els.btnFreeze.addEventListener('click', () => {
    if (!state.project) return;
    state.frozen = { view: { ...state.view } };
    const rest = renderFrame(state.project, state.imageMap, { x: 0, y: 0 });
    const frozen = renderFrame(state.project, state.imageMap, state.frozen.view);
    putBufferToCanvas(els.restThumb, rest.composite);
    putBufferToCanvas(els.frozenThumb, frozen.composite);
    els.restGap.textContent = `${rest.gapCount} px 露空`;
    els.frozenGap.textContent = `${frozen.gapCount} px 露空`;
    els.freezeView.textContent = `冻结视点 ${formatView(state.frozen.view)}（对照静止 (0,0)）`;
    els.freezePanel.hidden = false;
    toast('已冻结当前位置，下方与静止状态对照');
  });
  els.btnClearFreeze.addEventListener('click', () => {
    state.frozen = null;
    els.freezePanel.hidden = true;
  });
  els.btnLocateFreeze.addEventListener('click', () => {
    if (state.frozen) setView(state.frozen.view.x, state.frozen.view.y);
  });
}

// ---------- 下载 ----------
function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

function downloadPngBuffer(buffer, filename) {
  const canvas = document.createElement('canvas');
  putBufferToCanvas(canvas, buffer);
  canvas.toBlob((blob) => {
    if (!blob) { toast('PNG 编码失败', true); return; }
    downloadBlob(blob, filename);
    toast(`已导出 ${filename}`);
  }, 'image/png');
}

function timestampSlug() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

function bindExportButtons() {
  els.btnExportComposite.addEventListener('click', () => {
    if (state.lastFrame) downloadPngBuffer(state.lastFrame.composite, `composite-v${round2(state.view.x)}-${round2(state.view.y)}-${timestampSlug()}.png`);
  });
  els.btnExportDiagnostic.addEventListener('click', () => {
    if (state.lastFrame) downloadPngBuffer(state.lastFrame.diagnostic, `diagnostic-v${round2(state.view.x)}-${round2(state.view.y)}-${timestampSlug()}.png`);
  });
}

// ---------- 路径检测 ----------
function currentPathFromUi() {
  const step = Number(els.pathStep.value);
  if (!Number.isFinite(step) || step <= 0) throw new Error('采样步长必须是大于 0 的数字');
  let points;
  try {
    const parsed = JSON.parse(els.pathJson.value);
    points = Array.isArray(parsed) ? parsed : parsed.points;
  } catch (error) {
    throw new Error(`路径 JSON 解析失败：${error.message}`);
  }
  return normalizePath({ name: state.project.path?.name ?? '自定义路径', step, points });
}

function bindPathPanel() {
  els.btnApplyPath.addEventListener('click', () => {
    try {
      state.currentPath = currentPathFromUi();
      toast(`路径已应用：${state.currentPath.points.length} 个 waypoint，步长 ${state.currentPath.step}px`);
    } catch (error) {
      toast(error.message, true);
    }
  });

  els.btnRunPath.addEventListener('click', async () => {
    if (!state.project) return;
    let path;
    try {
      path = currentPathFromUi();
      state.currentPath = path;
    } catch (error) {
      toast(error.message, true);
      return;
    }
    els.btnRunPath.disabled = true;
    els.pathResult.hidden = true;
    els.pathProgress.hidden = false;
    els.pathProgressText.textContent = '准备采样…';
    await yieldToUI();

    try {
      let lastTick = 0;
      const result = findFirstGap(state.project, state.imageMap, {
        path,
        onSample: (point, index, total) => {
          const now = performance.now();
          if (now - lastTick > 120 || index === total) {
            lastTick = now;
            els.pathProgressText.textContent = `已采样 ${index}/${total}，当前 #${point.index} 露空 ${point.gapCount} px`;
          }
        },
      });
      state.pathResult = result;
      els.pathProgress.hidden = true;
      renderPathResult(result, path);
      if (result.found) {
        toast(`首个露空在采样 #${result.first.index}，视点 ${formatView(result.first)}，${result.first.gapCount} px`);
      } else {
        toast(`路径全程 ${result.sampleCount} 个采样点无露空`);
      }
    } catch (error) {
      console.error(error);
      els.pathProgress.hidden = true;
      toast(`路径检测失败：${error.message}`, true);
    } finally {
      els.btnRunPath.disabled = false;
    }
  });

  els.btnLocateFirst.addEventListener('click', () => {
    if (!state.pathResult?.found) return;
    const f = state.pathResult.first;
    setView(f.x, f.y);
    state.mode = 'diagnostic';
    for (const b of els.modeSeg.querySelectorAll('.seg-btn')) {
      const active = b.dataset.mode === 'diagnostic';
      b.classList.toggle('active', active);
      b.setAttribute('aria-selected', String(active));
    }
    renderMain();
    toast('主预览已定位到首漏采样点（诊断模式）；导出按钮使用的是同一缓冲');
  });

  els.btnExportPathComposite.addEventListener('click', () => {
    if (state.pathResult?.found) downloadPngBuffer(state.pathResult.render.composite, 'first-gap-composite.png');
  });
  els.btnExportPathDiag.addEventListener('click', () => {
    if (state.pathResult?.found) downloadPngBuffer(state.pathResult.render.diagnostic, 'first-gap-diagnostic.png');
  });
  els.btnExportTraceCsv.addEventListener('click', () => {
    if (!state.pathResult) return;
    downloadTraceCsv(state.pathResult.trace);
  });
}

function renderPathResult(result, path) {
  els.pathResult.hidden = false;
  if (!result.found) {
    els.prIndex.textContent = `无（${result.sampleCount} 点全程安全）`;
    els.prView.textContent = '—';
    els.prDistance.textContent = `总长 ${round2(result.totalLength)}`;
    els.prCount.textContent = '0';
    els.prClass.innerHTML = '<span class="badge ok">未发现露空</span>';
    els.prBounds.textContent = `步长 ${result.step}px；可增大移动范围或减小步长再查。`;
    for (const thumb of [els.pathCompositeThumb, els.pathDiagnosticThumb]) {
      const tctx = thumb.getContext('2d');
      tctx.clearRect(0, 0, thumb.width, thumb.height);
    }
    drawTrajectory(result, path);
    return;
  }
  const f = result.first;
  els.prIndex.textContent = `#${f.index} / ${result.sampleCount - 1}`;
  els.prView.textContent = `(${round2(f.x)}, ${round2(f.y)})`;
  els.prDistance.textContent = `${round2(f.distance)} px`;
  els.prCount.textContent = `${f.gapCount} px`;
  const parts = [];
  if (f.outsideCount > 0) parts.push(`<span class="cls-red">出底层画布 ${f.outsideCount} px（红）</span>`);
  if (f.bottomEmptyCount > 0) parts.push(`<span class="cls-orange">底层自身空像素 ${f.bottomEmptyCount} px（橙）</span>`);
  els.prClass.innerHTML = parts.join('　');
  els.prBounds.textContent = f.gapBounds
    ? `露空包围盒：x ${f.gapBounds.minX}–${f.gapBounds.maxX}，y ${f.gapBounds.minY}–${f.gapBounds.maxY}`
    : '';

  // 缩略图就是导出的同源缓冲（putImageData 1:1）。
  putBufferToCanvas(els.pathCompositeThumb, result.render.composite);
  putBufferToCanvas(els.pathDiagnosticThumb, result.render.diagnostic);
  drawTrajectory(result, path);
}

function downloadTraceCsv(trace) {
  const header = 'sampleIndex,x,y,distance,gapCount,outsideBottom,bottomEmpty,boundMinX,boundMinY,boundMaxX,boundMaxY';
  const rows = trace.map((p) => [
    p.index, p.x, p.y, p.distance, p.gapCount, p.outsideCount, p.bottomEmptyCount,
    p.gapBounds ? p.gapBounds.minX : '', p.gapBounds ? p.gapBounds.minY : '',
    p.gapBounds ? p.gapBounds.maxX : '', p.gapBounds ? p.gapBounds.maxY : '',
  ].join(','));
  const blob = new Blob([`${header}\n${rows.join('\n')}\n`], { type: 'text/csv;charset=utf-8' });
  downloadBlob(blob, 'path-trace.csv');
  toast('轨迹 CSV 已导出');
}

// 轨迹图：路径采样点按露空数着色，标出首个露空。
function drawTrajectory(result, path) {
  const canvas = els.trajectoryCanvas;
  const W = 840;
  const H = 400;
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#0a1521';
  ctx.fillRect(0, 0, W, H);

  const allPoints = [...path.points, ...result.trace.map((p) => ({ x: p.x, y: p.y }))];
  let xmin = Infinity; let xmax = -Infinity; let ymin = Infinity; let ymax = -Infinity;
  for (const p of allPoints) {
    xmin = Math.min(xmin, p.x); xmax = Math.max(xmax, p.x);
    ymin = Math.min(ymin, p.y); ymax = Math.max(ymax, p.y);
  }
  const padL = 58; const padR = 18; const padT = 22; const padB = 40;
  if (xmax - xmin < 1) { xmin -= 10; xmax += 10; }
  if (ymax - ymin < 1) { ymin -= 10; ymax += 10; }
  const sx = (x) => padL + ((x - xmin) / (xmax - xmin)) * (W - padL - padR);
  const sy = (y) => padT + ((y - ymin) / (ymax - ymin)) * (H - padT - padB);

  // 网格与坐标标注
  ctx.strokeStyle = '#1c3044';
  ctx.fillStyle = '#7d96ab';
  ctx.font = '12px ui-monospace, Menlo, monospace';
  ctx.lineWidth = 1;
  for (let i = 0; i <= 4; i += 1) {
    const gx = padL + (i / 4) * (W - padL - padR);
    const gv = xmin + (i / 4) * (xmax - xmin);
    ctx.beginPath(); ctx.moveTo(gx, padT); ctx.lineTo(gx, H - padB); ctx.stroke();
    ctx.fillText(String(Math.round(gv)), gx - 12, H - padB + 18);
  }
  for (let i = 0; i <= 3; i += 1) {
    const gy = padT + (i / 3) * (H - padT - padB);
    const gv = ymin + (i / 3) * (ymax - ymin);
    ctx.beginPath(); ctx.moveTo(padL, gy); ctx.lineTo(W - padR, gy); ctx.stroke();
    ctx.fillText(String(Math.round(gv)), 10, gy + 4);
  }

  // waypoint 连线（底）
  ctx.strokeStyle = 'rgba(56,225,255,0.55)';
  ctx.lineWidth = 2;
  ctx.beginPath();
  path.points.forEach((p, i) => { if (i === 0) ctx.moveTo(sx(p.x), sy(p.y)); else ctx.lineTo(sx(p.x), sy(p.y)); });
  ctx.stroke();
  for (const p of path.points) {
    ctx.fillStyle = '#38e1ff';
    ctx.beginPath(); ctx.arc(sx(p.x), sy(p.y), 5, 0, Math.PI * 2); ctx.fill();
    ctx.fillStyle = '#06121e';
    ctx.font = 'bold 11px sans-serif';
    ctx.fillText(`(${p.x},${p.y})`, sx(p.x) + 8, sy(p.y) - 8);
  }

  // 采样点
  const maxGap = Math.max(1, ...result.trace.map((p) => p.gapCount));
  for (const p of result.trace) {
    const x = sx(p.x); const y = sy(p.y);
    if (p.gapCount === 0) {
      ctx.fillStyle = 'rgba(84,224,138,0.5)';
      ctx.fillRect(x - 1.5, y - 1.5, 3, 3);
    } else {
      const t = Math.min(1, p.gapCount / maxGap);
      ctx.fillStyle = `rgba(255,59,48,${0.45 + 0.55 * t})`;
      const r = 3 + 5 * t;
      ctx.fillRect(x - r / 2, y - r / 2, r, r);
    }
  }

  // 首漏标记
  if (result.found) {
    const f = result.first;
    const x = sx(f.x); const y = sy(f.y);
    ctx.strokeStyle = '#ffffff';
    ctx.lineWidth = 2;
    ctx.beginPath(); ctx.arc(x, y, 11, 0, Math.PI * 2); ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(x - 16, y); ctx.lineTo(x + 16, y);
    ctx.moveTo(x, y - 16); ctx.lineTo(x, y + 16);
    ctx.stroke();
    ctx.fillStyle = '#fff';
    ctx.font = 'bold 14px ui-sans-serif, sans-serif';
    const label = `首漏 #${f.index} (${round2(f.x)}, ${round2(f.y)}) ${f.gapCount}px`;
    const tw = ctx.measureText(label).width;
    let lx = x + 14;
    if (lx + tw + 12 > W) lx = x - tw - 22;
    const ly = Math.max(20, y - 16);
    ctx.fillStyle = 'rgba(6,14,24,0.88)';
    ctx.fillRect(lx - 6, ly - 15, tw + 12, 22);
    ctx.fillStyle = '#ff8a82';
    ctx.fillText(label, lx, ly);
  }

  ctx.fillStyle = '#7d96ab';
  ctx.font = '12px ui-sans-serif, sans-serif';
  ctx.fillText('绿点=采样安全；红点=露空（大小随像素数）；青线=路径 waypoint', padL, H - 12);
}

// ---------- 范围安全图 ----------
function bindRangeScan() {
  els.btnScanRange.addEventListener('click', async () => {
    if (!state.project) return;
    const step = Number(els.scanStep.value);
    if (!(step > 0)) { toast('扫描步长必须大于 0', true); return; }
    els.btnScanRange.disabled = true;
    els.rangeCanvas.hidden = false;
    els.scanStatus.textContent = '扫描中…';
    await yieldToUI();
    try {
      // 逐行分块扫描，每几行让出一次主线程，避免上千个视点同步计算卡死界面。
      const [xmin, xmax] = state.project.viewRange.x;
      const [ymin, ymax] = state.project.viewRange.y;
      const xs = [];
      const ys = [];
      for (let x = xmin; x <= xmax + 1e-9; x += step) xs.push(Number(x.toFixed(4)));
      if (xs[xs.length - 1] < xmax - 1e-6) xs.push(xmax);
      for (let y = ymin; y <= ymax + 1e-9; y += step) ys.push(Number(y.toFixed(4)));
      if (ys[ys.length - 1] < ymax - 1e-6) ys.push(ymax);

      const total = xs.length * ys.length;
      const counts = new Int32Array(total);
      const outside = new Int32Array(total);
      const empty = new Int32Array(total);
      for (let j = 0; j < ys.length; j += 1) {
        for (let i = 0; i < xs.length; i += 1) {
          const r = analyzeCoverage(state.project, state.imageMap, { x: xs[i], y: ys[j] });
          const k = j * xs.length + i;
          counts[k] = r.gapCount;
          outside[k] = r.outsideCount;
          empty[k] = r.bottomEmptyCount;
        }
        els.scanStatus.textContent = `扫描中… ${j + 1}/${ys.length} 行（${Math.round(((j + 1) * xs.length) / total * 100)}%）`;
        if (j % 3 === 2) await yieldToUI();
      }

      const grid = { xs, ys, counts, outside, empty, step };
      state.rangeGrid = grid;
      drawRangeHeatmap(grid);
      let unsafe = 0;
      for (const c of counts) if (c > 0) unsafe += 1;
      els.scanStatus.textContent = `扫描 ${xs.length}×${ys.length} = ${total} 个视点；其中 ${unsafe} 个存在露空。点击图中格子可跳转。`;
    } catch (error) {
      console.error(error);
      els.scanStatus.textContent = `扫描失败：${error.message}`;
    } finally {
      els.btnScanRange.disabled = false;
    }
  });

  els.rangeCanvas.addEventListener('click', (event) => {
    const grid = state.rangeGrid;
    if (!grid) return;
    const rect = els.rangeCanvas.getBoundingClientRect();
    const W = els.rangeCanvas.width; const H = els.rangeCanvas.height;
    const padL = 58; const padR = 18; const padT = 18; const padB = 54;
    const px = ((event.clientX - rect.left) / rect.width) * W;
    const py = ((event.clientY - rect.top) / rect.height) * H;
    const i = Math.round(((px - padL) / (W - padL - padR)) * (grid.xs.length - 1));
    const j = Math.round(((py - padT) / (H - padT - padB)) * (grid.ys.length - 1));
    if (i < 0 || j < 0 || i >= grid.xs.length || j >= grid.ys.length) return;
    setView(grid.xs[i], grid.ys[j]);
    toast(`已跳转到网格视点 (${grid.xs[i]}, ${grid.ys[j]})，露空 ${grid.counts[j * grid.xs.length + i]} px`);
  });
}

function drawRangeHeatmap(grid) {
  const canvas = els.rangeCanvas;
  const W = 840; const H = 460;
  canvas.width = W; canvas.height = H;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#0a1521';
  ctx.fillRect(0, 0, W, H);
  const padL = 58; const padR = 18; const padT = 18; const padB = 54;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;
  const cellW = plotW / grid.xs.length;
  const cellH = plotH / grid.ys.length;
  const maxCount = Math.max(1, ...grid.counts);

  for (let j = 0; j < grid.ys.length; j += 1) {
    for (let i = 0; i < grid.xs.length; i += 1) {
      const c = grid.counts[j * grid.xs.length + i];
      const x = padL + i * cellW;
      const y = padT + j * cellH;
      if (c === 0) {
        ctx.fillStyle = 'rgba(84,224,138,0.55)';
      } else {
        const t = Math.min(1, c / maxCount);
        ctx.fillStyle = `rgba(255,59,48,${0.25 + 0.7 * t})`;
      }
      ctx.fillRect(x, y, Math.ceil(cellW), Math.ceil(cellH));
    }
  }

  // 叠加示例路径
  const path = state.currentPath ?? state.project.path;
  if (path) {
    const [xmin, xmax] = state.project.viewRange.x;
    const [ymin, ymax] = state.project.viewRange.y;
    const sx = (x) => padL + ((x - xmin) / (xmax - xmin)) * plotW;
    const sy = (y) => padT + ((y - ymin) / (ymax - ymin)) * plotH;
    ctx.strokeStyle = '#38e1ff';
    ctx.lineWidth = 2.5;
    ctx.beginPath();
    path.points.forEach((p, i) => { if (i === 0) ctx.moveTo(sx(p.x), sy(p.y)); else ctx.lineTo(sx(p.x), sy(p.y)); });
    ctx.stroke();
    for (const p of path.points) {
      ctx.fillStyle = '#38e1ff';
      ctx.beginPath(); ctx.arc(sx(p.x), sy(p.y), 5, 0, Math.PI * 2); ctx.fill();
    }
  }

  // 坐标轴
  ctx.strokeStyle = '#33506a';
  ctx.lineWidth = 1;
  ctx.strokeRect(padL, padT, plotW, plotH);
  ctx.fillStyle = '#7d96ab';
  ctx.font = '13px ui-monospace, Menlo, monospace';
  const [xmin, xmax] = state.project.viewRange.x;
  const [ymin, ymax] = state.project.viewRange.y;
  ctx.fillText(`vx ${xmin}`, padL, H - 30);
  ctx.fillText(`vx ${xmax}`, W - padR - 52, H - 30);
  ctx.save();
  ctx.translate(16, padT + plotH / 2);
  ctx.rotate(-Math.PI / 2);
  ctx.fillText(`vy ${ymin} … ${ymax}`, -60, 0);
  ctx.restore();
  ctx.font = '12px ui-sans-serif, sans-serif';
  ctx.fillText('绿=无露空；红=露空（越深越多）；青线=当前路径；点击格子跳转', padL, H - 10);
}

// ---------- 顶部按钮 ----------
function bindTopButtons() {
  els.btnSample.addEventListener('click', () => {
    loadSampleProject().catch((error) => {
      console.error(error);
      els.projectMeta.textContent = '内置样片加载失败';
      toast(error.message, true);
    });
  });
  els.btnFolder.addEventListener('click', () => els.folderInput.click());
  els.folderInput.addEventListener('change', async () => {
    const files = els.folderInput.files;
    if (!files || files.length === 0) return;
    try {
      await loadFolderProject(files);
    } catch (error) {
      console.error(error);
      toast(`工程加载失败：${error.message}`, true);
    } finally {
      els.folderInput.value = '';
    }
  });
}

// ---------- 启动 ----------
bindTopButtons();
bindViewControls();
bindStageInteraction();
bindFreeze();
bindExportButtons();
bindPathPanel();
bindRangeScan();

loadSampleProject().catch((error) => {
  console.error(error);
  els.projectMeta.textContent = '内置样片未加载（可点「打开本地工程文件夹」，或运行 npm run demo 后刷新）';
  toast(`样片加载失败：${error.message}`, true);
});
