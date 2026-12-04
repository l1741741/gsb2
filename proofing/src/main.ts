// 校样页浏览器入口：场景加载、轨道相机、渲染调度、像素拾取检查、PNG/JSON 导出、顺序无关验证。
import {
  Bvh,
  DEFAULT_CAP,
  DEFAULT_MERGE_EPS,
  FIXED_COMPARISON_HEIGHT,
  FIXED_COMPARISON_WIDTH,
  fnv1a,
  inspectPixel,
  parseSceneJSON,
  rebuildWorldForOrder,
  renderFrame,
  cameraBasis,
  v3,
} from './engine/index.js';
import type {
  BackgroundOverride,
  CameraState,
  LayerInfo,
  OverlayMode,
  PixelResult,
  RenderOptions,
  RenderResult,
  RenderStats,
} from './engine/index.js';

// ---------- DOM 辅助 ----------
function el<T extends HTMLElement>(id: string): T {
  const node = document.getElementById(id);
  if (!node) throw new Error(`缺少元素 #${id}`);
  return node as T;
}
const view = el<HTMLCanvasElement>('view');
const mark = el<HTMLCanvasElement>('mark');
const viewCtx = view.getContext('2d', { willReadFrequently: true })!;
const markCtx = mark.getContext('2d')!;
const offCanvas = document.createElement('canvas');
const offCtx = offCanvas.getContext('2d')!;

const stage = el<HTMLElement>('stage');
const toastEl = el<HTMLDivElement>('toast');
const progressWrap = el<HTMLDivElement>('progressWrap');
const progressBar = el<HTMLDivElement>('progressBar');
const badgeTL = el<HTMLDivElement>('badgeTL');
const badgeTR = el<HTMLDivElement>('badgeTR');
const inspectBody = el<HTMLDivElement>('inspectBody');
const sceneMeta = el<HTMLDivElement>('sceneMeta');
const reorderStatus = el<HTMLDivElement>('reorderStatus');
const dropOverlay = el<HTMLDivElement>('dropOverlay');
const fileInput = el<HTMLInputElement>('fileInput');
const btnExportJson = el<HTMLButtonElement>('btnExportJson');

const statPixels = el<HTMLElement>('statPixels');
const statTri = el<HTMLElement>('statTri');
const statMaxLayers = el<HTMLElement>('statMaxLayers');
const statMs = el<HTMLElement>('statMs');
const statOverCap = el<HTMLElement>('statOverCap');
const histogram = el<HTMLElement>('histogram');
const histLegend = el<HTMLParagraphElement>('histLegend');

const fovRange = el<HTMLInputElement>('fovRange');
const fovVal = el<HTMLElement>('fovVal');
const orthoRange = el<HTMLInputElement>('orthoRange');
const orthoVal = el<HTMLElement>('orthoVal');
const rowFov = el<HTMLLabelElement>('rowFov');
const rowOrtho = el<HTMLLabelElement>('rowOrtho');
const resSelect = el<HTMLSelectElement>('resSelect');
const bgSelect = el<HTMLSelectElement>('bgSelect');
const epsRange = el<HTMLInputElement>('epsRange');
const epsVal = el<HTMLElement>('epsVal');
const mergeCheck = el<HTMLInputElement>('mergeCheck');
const capRange = el<HTMLInputElement>('capRange');
const capVal = el<HTMLElement>('capVal');
const overlaySelect = el<HTMLSelectElement>('overlaySelect');

// ---------- 状态 ----------
interface Selection {
  px: number;
  py: number;
  cx: number;
  cy: number;
}
const state = {
  scene: null as ReturnType<typeof parseSceneJSON> | null,
  bvh: null as Bvh | null,
  camera: {
    mode: 'perspective',
    target: [0, 0.72, 0],
    yawDeg: 18,
    pitchDeg: 7,
    distance: 3.6,
    fovDeg: 42,
    orthoHeight: 2.25,
    near: 0.01,
    far: 100,
  } as CameraState,
  width: 1280,
  height: 720,
  mergeEps: DEFAULT_MERGE_EPS,
  mergeSameMaterial: true,
  cap: DEFAULT_CAP,
  overlay: 'none' as OverlayMode,
  bgOverride: 'scene' as BackgroundOverride,
  selection: null as Selection | null,
  lastFull: null as RenderResult | null,
  lastReport: null as PixelResult | null,
  stateVersion: 0,
  lastFullVersion: -1,
  currentSceneId: null as string | null,
};

// ---------- 通用 UI 工具 ----------
let toastTimer = 0;
function toast(message: string, kind: 'info' | 'error' = 'info'): void {
  toastEl.textContent = message;
  toastEl.className = `toast show${kind === 'error' ? ' error' : ''}`;
  window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => {
    toastEl.className = 'toast';
  }, 3600);
}

function esc(s: unknown): string {
  return String(s ?? '').replace(/[&<>"']/g, (ch) => {
    switch (ch) {
      case '&': return '&amp;';
      case '<': return '&lt;';
      case '>': return '&gt;';
      case '"': return '&quot;';
      default: return '&#39;';
    }
  });
}

function downloadBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 5000);
}

function slug(name: string): string {
  return name.replace(/[\\/:*?"<>|\s]+/g, '-').slice(0, 60) || 'scene';
}

function rgbHex(c: readonly number[]): string {
  return `#${c.map((v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0')).join('')}`;
}
function rgbCss(c: readonly number[]): string {
  return `rgb(${Math.round(c[0])}, ${Math.round(c[1])}, ${Math.round(c[2])})`;
}
function f3(n: number): string {
  return n.toFixed(3);
}
function epsFromSlider(v: number): number {
  return Math.pow(10, -6 + (v * 4) / 60); // 滑块 0..60 -> 1e-6 .. 1e-2
}
function sliderFromEps(e: number): number {
  return Math.round(((Math.log10(e) + 6) * 60) / 4);
}

// ---------- 渲染调度（合并请求 + 代际取消） ----------
type Quality = 'full' | 'interaction';
let renderGen = 0;
let rendering = false;
let queuedQuality: Quality | null = null;
let progressHideTimer = 0;

function buildOpts(w: number, h: number): RenderOptions {
  return {
    width: w,
    height: h,
    camera: state.camera,
    mergeEps: state.mergeEps,
    mergeSameMaterial: state.mergeSameMaterial,
    cap: state.cap,
    overlay: state.overlay,
    backgroundOverride: state.bgOverride,
  };
}

function requestRender(q: Quality): void {
  renderGen++;
  queuedQuality = q;
  progressWrap.hidden = false;
  if (!rendering) void drainRenders();
}

function flushIdle(): Promise<void> {
  return new Promise((resolve) => {
    const t = window.setInterval(() => {
      if (!rendering && !queuedQuality) {
        window.clearInterval(t);
        resolve();
      }
    }, 25);
  });
}

async function drainRenders(): Promise<void> {
  rendering = true;
  try {
    while (queuedQuality) {
      const q = queuedQuality;
      queuedQuality = null;
      const myGen = renderGen;
      await runRender(q, myGen);
    }
  } finally {
    rendering = false;
  }
}

async function runRender(q: Quality, myGen: number): Promise<void> {
  if (!state.scene || !state.bvh) return;
  const iw = q === 'full' ? state.width : Math.max(160, Math.round(state.width / 2));
  const ih = q === 'full' ? state.height : Math.max(90, Math.round(state.height / 2));
  const result = await renderFrame(state.scene, state.bvh, {
    ...buildOpts(iw, ih),
    onProgress: (p) => {
      progressBar.style.width = `${Math.round(p * 100)}%`;
    },
    isCancelled: () => renderGen !== myGen,
  });
  if (renderGen !== myGen) return; // 已有更新的请求，丢弃过期帧
  paintResult(result, q);
  progressBar.style.width = '100%';
  if (q === 'full') {
    state.lastFull = result;
    state.lastFullVersion = state.stateVersion;
    updateStats(result.stats);
    refreshInspector();
  }
  window.clearTimeout(progressHideTimer);
  progressHideTimer = window.setTimeout(() => {
    progressWrap.hidden = true;
    progressBar.style.width = '0%';
  }, 220);
}

function paintResult(result: RenderResult, q: Quality): void {
  if (q === 'full') {
    if (view.width !== result.width || view.height !== result.height) {
      view.width = result.width;
      view.height = result.height;
      mark.width = result.width;
      mark.height = result.height;
    }
    const img = viewCtx.createImageData(result.width, result.height);
    img.data.set(result.data);
    viewCtx.putImageData(img, 0, 0);
  } else {
    offCanvas.width = result.width;
    offCanvas.height = result.height;
    const img = offCtx.createImageData(result.width, result.height);
    img.data.set(result.data);
    offCtx.putImageData(img, 0, 0);
    if (view.width !== state.width || view.height !== state.height) {
      view.width = state.width;
      view.height = state.height;
      mark.width = state.width;
      mark.height = state.height;
    }
    viewCtx.imageSmoothingEnabled = true;
    viewCtx.imageSmoothingQuality = 'high';
    viewCtx.clearRect(0, 0, view.width, view.height);
    viewCtx.drawImage(offCanvas, 0, 0, view.width, view.height);
  }
  fitCanvases();
  drawReticle();
  updateBadges(result.stats, q);
}

function fitCanvases(): void {
  const rect = stage.getBoundingClientRect();
  const pad = 26;
  const availW = Math.max(120, rect.width - pad * 2);
  const availH = Math.max(120, rect.height - pad * 2);
  const aspect = state.width / state.height;
  let cw = availW;
  let ch = cw / aspect;
  if (ch > availH) {
    ch = availH;
    cw = ch * aspect;
  }
  view.style.width = `${Math.floor(cw)}px`;
  view.style.height = `${Math.floor(ch)}px`;
  // 覆盖层画布的 backing 是缓冲分辨率，CSS 盒必须与 view 完全一致，
  // 否则矢量准星会按固有尺寸绘制而偏移（替换元素不会被 inset:0 拉伸）。
  mark.style.width = `${Math.floor(cw)}px`;
  mark.style.height = `${Math.floor(ch)}px`;
}

// ---------- 角标 / 统计 ----------
function updateBadges(stats: RenderStats, q: Quality): void {
  const modeLabel = state.camera.mode === 'perspective' ? '透视' : '正交';
  badgeTL.innerHTML = `${esc(state.scene?.name ?? '未加载场景')}<br>${state.width}×${state.height} · ${modeLabel}镜头${q === 'interaction' ? ' · 交互预览（半分辨率）' : ''}`;
  if (stats.overCapPixels > 0) {
    badgeTR.hidden = false;
    badgeTR.textContent = `⚠ ${stats.overCapPixels.toLocaleString()} 个像素透明层超过上限 ${state.cap}（已全部合成，未丢层）`;
  } else {
    badgeTR.hidden = true;
  }
}

function updateStats(stats: RenderStats): void {
  statPixels.textContent = stats.pixelCount.toLocaleString();
  statTri.textContent = String(stats.triangleCount);
  statMaxLayers.textContent = String(stats.maxTransparentLayers);
  statMs.textContent = `${stats.renderMs.toFixed(0)} ms`;
  const pct = (100 * stats.overCapPixels) / stats.pixelCount;
  if (stats.overCapPixels > 0) {
    statOverCap.className = 'warn';
    statOverCap.textContent = `${stats.overCapPixels.toLocaleString()} px（${pct.toFixed(2)}%）`;
  } else {
    statOverCap.className = 'ok';
    statOverCap.textContent = '0 px ✓';
  }
  const maxK = stats.layerHistogram.length - 1;
  const maxCount = Math.max(1, ...stats.layerHistogram);
  histogram.innerHTML = stats.layerHistogram
    .map((c, k) => {
      const h = Math.max(2, Math.round((c / maxCount) * 100));
      const over = k > state.cap ? ' over' : '';
      return `<div class="hist-bar${over}" style="height:${h}%" title="透明层数 ${k}：${c.toLocaleString()} 像素"><small>${k}</small></div>`;
    })
    .join('');
  histLegend.textContent = `柱顶数字＝该像素的透明层数（0–${maxK}）；粉色柱＝超过工作上限 ${state.cap} 层。`;
}

// ---------- 像素检查面板 ----------
const INSPECT_EMPTY_HTML = `
  <div class="inspect-empty">
    <div class="inspect-empty-icon">🔬</div>
    <p>在画面中点击一个像素。</p>
    <p class="muted">这里列出该像素射线命中的全部表面、深度、朝向与合并情况，以及每一步混色的前 / 后颜色。</p>
  </div>`;

function refreshInspector(): void {
  if (!state.scene || !state.bvh || !state.selection) {
    inspectBody.innerHTML = INSPECT_EMPTY_HTML;
    btnExportJson.disabled = true;
    state.lastReport = null;
    return;
  }
  const { px, py } = state.selection;
  const report = inspectPixel(state.scene, state.bvh, buildOpts(state.width, state.height), px, py);
  state.lastReport = report;
  btnExportJson.disabled = false;
  inspectBody.innerHTML = renderInspector(report);
}

function renderInspector(r: PixelResult): string {
  const cam = state.camera;
  const [ox, oy, oz] = r.ray.origin;
  const [dx, dy, dz] = r.ray.dir;
  let consistency = '';
  if (state.lastFull && state.lastFullVersion === state.stateVersion && state.overlay === 'none') {
    const idx = (r.y * state.width + r.x) * 4;
    const buf = state.lastFull.data;
    const match = r.finalRGBA.every((v, i) => v === buf[idx + i]);
    consistency = match
      ? `<div class="consistency ok">✓ 报告最终色与当前缓冲像素 RGBA(${r.finalRGBA.join(',')}) 完全一致；拾取坐标与 ${state.width}×${state.height} 缓冲、当前镜头一致。</div>`
      : `<div class="consistency bad">✗ 报告色与缓冲像素不一致，请重新渲染。</div>`;
  } else if (state.overlay !== 'none') {
    consistency = `<div class="consistency ok">当前叠加模式为「${state.overlay === 'overcap' ? '超限标记' : '层数热力'}」，画布含可视化叠加；下方报告为不含叠加的原始合成色。</div>`;
  }

  const flags = r.flags.map((f) => {
    const cls = f.includes('超过') ? 'flag warn' : 'flag info';
    return `<div class="${cls}">${esc(f)}</div>`;
  }).join('');
  const flagsBlock = r.flags.length > 0
    ? `<div class="flags">${flags}</div>`
    : r.rawHits.length > 0
      ? `<div class="flags"><div class="flag info">本像素命中 ${r.rawHits.length} 个三角形、合并为 ${r.layers.length} 个合成层；深度次序由实际射线求交决定，无重合合并 / 不透明截断 / 超上限情况。</div></div>`
      : `<div class="flags"><div class="flag">该像素未命中任何三角面，显示背景色。</div></div>`;

  const layers = r.layers.map((L) => renderLayerCard(L, r)).join('');

  return `
    <div class="insp-coords">
      缓冲像素 <b>(${r.x}, ${r.y})</b> · 点击落点 (${state.selection!.cx.toFixed(1)}, ${state.selection!.cy.toFixed(1)})<br>
      射线原点 (${f3(ox)}, ${f3(oy)}, ${f3(oz)}) · 方向 (${f3(dx)}, ${f3(dy)}, ${f3(dz)})<br>
      镜头：${cam.mode === 'perspective' ? `透视 fov ${cam.fovDeg}°` : `正交 高 ${cam.orthoHeight}`} · yaw ${cam.yawDeg.toFixed(1)}° / pitch ${cam.pitchDeg.toFixed(1)}°
    </div>
    <div class="swatch-row">
      <div class="swatch" style="background:${rgbHex(r.finalRGBA)}"></div>
      <div class="swatch-meta">
        <div class="hex">${rgbHex(r.finalRGBA).toUpperCase()} · RGBA(${r.finalRGBA.join(', ')})</div>
        <div>最终合成色（不透明底色上 α=255）</div>
        <div class="muted">背景 ${rgbCss(r.background)} ${rgbHex(r.background)}</div>
      </div>
    </div>
    ${consistency}
    ${flagsBlock}
    <div class="layer-list">${layers || '<div class="flag">无命中层</div>'}</div>
    <div class="inspector-actions">
      <button class="btn btn-primary" id="btnExportJson2" type="button">⬇ 导出该像素检查 JSON</button>
    </div>
    <p class="muted" style="margin-top:10px">原始三角形命中 ${r.rawHits.length} 个 → 合成层 ${r.layers.length} 个；透明层 ${r.transparentLayerCount} 个（上限 ${r.cap}）。混色步骤按远→近执行，列表按近→远展示。</p>
  `;
}

function renderLayerCard(L: LayerInfo, r: PixelResult): string {
  const step = r.steps.find((s) => s.layerIndex === L.index);
  const tags: string[] = [];
  tags.push(L.transparent
    ? `<span class="tag transparent">透明 α=${L.alpha.toFixed(2)}</span>`
    : `<span class="tag opaque">不透明 α=1</span>`);
  if (L.rawHitCount > 1) tags.push(`<span class="tag merge">合并 ${L.rawHitCount} 个同材质命中</span>`);
  if (L.tie) tags.push(`<span class="tag tie">同深度不同材质</span>`);
  if (L.truncatesFarLayers > 0) tags.push(`<span class="tag trunc">截断后方 ${L.truncatesFarLayers} 层</span>`);

  const merged = L.mergedHits.length > 1 ? `
    <div class="merge-detail">重复命中来源：${L.mergedHits.map((m) =>
      `${esc(m.instanceName)} / ${esc(m.meshName)} #${m.triIndex + 1}（t=${m.t.toFixed(5)}, ${m.facing === 'front' ? '正面' : '背面'}）`).join('；')}</div>` : '';

  const stepHtml = step ? `
    <div class="blend-step">
      <div class="blend-flow">
        <span class="mini-swatch" style="background:${rgbCss(step.before)}" title="混色前"></span>
        <span>混色前 ${rgbHex(step.before)}</span>
        <span class="arrow">→</span>
        <span class="mini-swatch" style="background:${rgbCss(step.after)}" title="混色后"></span>
        <span>混色后 ${rgbHex(step.after)}</span>
      </div>
      <div style="margin-top:3px;color:var(--muted)">
        source-over：${rgbCss(step.sourceRgb)} × α=${step.sourceAlpha.toFixed(2)} + 底色 × ${(1 - step.sourceAlpha).toFixed(2)}
        ${step.truncated ? '· <b style="color:#ffd9a8">本层不透明，后方更远层被截断</b>' : ''}
      </div>
      ${L.truncatedNames.length > 0 ? `<div style="margin-top:3px;color:#e8b98a">被截断：${L.truncatedNames.map(esc).join('；')}</div>` : ''}
    </div>` : '';

  return `
    <div class="layer-card ${L.transparent ? 'transparent' : 'opaque'} ${L.tie ? 'tie' : ''}">
      <div class="layer-head">
        <span class="layer-idx">${L.index + 1}</span>
        <span class="layer-name">${esc(L.instanceName)}</span>
        ${tags.join('')}
      </div>
      <div class="layer-meta">
        深度 t=<b>${L.t.toFixed(4)}</b>（射线距离，世界单位）· ${L.facing === 'front' ? '正面命中' : '背面命中'} · 双面策略=${L.side}<br>
        <span class="mat-dot" style="background:${rgbCss(L.rgb)}"></span>${esc(L.materialName)} · RGB(${L.rgb.join(', ')}) · α=${L.alpha}
        <br>网格 ${esc(L.meshName)} · 三角形 #${L.triIndex + 1} · 实例 ${esc(L.instanceId)}
      </div>
      ${merged}
      ${stepHtml}
    </div>`;
}

// 检查面板内的导出按钮（事件委托）
inspectBody.addEventListener('click', (e) => {
  const target = e.target as HTMLElement;
  if (target.id === 'btnExportJson2') exportPixelJson();
});

// ---------- 拾取标记 ----------
function drawReticle(): void {
  markCtx.clearRect(0, 0, mark.width, mark.height);
  if (!state.selection) return;
  const rect = view.getBoundingClientRect();
  const scale = mark.width / Math.max(1, rect.width); //  backing px per CSS px
  const { px, py } = state.selection;
  const cx = px + 0.5;
  const cy = py + 0.5;
  const r = 13 * scale;
  markCtx.lineWidth = Math.max(1, 1.4 * scale);
  markCtx.strokeStyle = 'rgba(0,0,0,0.55)';
  markCtx.beginPath();
  markCtx.arc(cx, cy, r + scale, 0, Math.PI * 2);
  markCtx.stroke();
  markCtx.strokeStyle = '#ffffff';
  markCtx.beginPath();
  markCtx.arc(cx, cy, r, 0, Math.PI * 2);
  markCtx.stroke();
  markCtx.beginPath();
  for (const [x1, y1, x2, y2] of [
    [cx - r - 7 * scale, cy, cx - r - 2 * scale, cy],
    [cx + r + 2 * scale, cy, cx + r + 7 * scale, cy],
    [cx, cy - r - 7 * scale, cx, cy - r - 2 * scale],
    [cx, cy + r + 2 * scale, cx, cy + r + 7 * scale],
  ] as const) {
    markCtx.moveTo(x1, y1);
    markCtx.lineTo(x2, y2);
  }
  markCtx.stroke();
  // 高亮被检查的缓冲像素
  markCtx.lineWidth = Math.max(1, scale);
  markCtx.strokeStyle = 'rgba(255,255,255,0.9)';
  markCtx.strokeRect(px + 0.5, py + 0.5, 1, 1);
}

// ---------- 相机控制 ----------
function syncCameraControls(): void {
  document.querySelectorAll<HTMLButtonElement>('#camMode .seg').forEach((b) => {
    b.classList.toggle('active', b.dataset.mode === state.camera.mode);
  });
  fovRange.value = String(state.camera.fovDeg);
  fovVal.textContent = `${state.camera.fovDeg.toFixed(0)}°`;
  orthoRange.value = String(state.camera.orthoHeight);
  orthoVal.textContent = state.camera.orthoHeight.toFixed(2);
  rowFov.hidden = state.camera.mode !== 'perspective';
  rowOrtho.hidden = state.camera.mode !== 'ortho';
}

function bumpAndRender(q: Quality = 'full'): void {
  state.stateVersion++;
  requestRender(q);
}

function applyCameraDrag(dxCss: number, dyCss: number, mode: 'rotate' | 'pan'): void {
  const cam = state.camera;
  if (mode === 'rotate') {
    cam.yawDeg -= dxCss * 0.42;
    cam.pitchDeg = Math.max(-88, Math.min(88, cam.pitchDeg + dyCss * 0.42));
    syncCameraControls();
  } else {
    const rect = view.getBoundingClientRect();
    const dxBuf = dxCss * (state.width / Math.max(1, rect.width));
    const dyBuf = dyCss * (state.height / Math.max(1, rect.height));
    const b = cameraBasis(cam);
    const worldPerBufPx = cam.mode === 'perspective'
      ? (2 * cam.distance * Math.tan((cam.fovDeg * Math.PI) / 360)) / state.height
      : cam.orthoHeight / state.height;
    cam.target = v3.add(cam.target, v3.scale(b.right, -dxBuf * worldPerBufPx));
    cam.target = v3.add(cam.target, v3.scale(b.up, dyBuf * worldPerBufPx));
  }
}

function applyZoom(deltaY: number): void {
  const k = Math.exp(deltaY * 0.0012);
  if (state.camera.mode === 'perspective') {
    state.camera.distance = Math.max(0.6, Math.min(20, state.camera.distance * k));
  } else {
    state.camera.orthoHeight = Math.max(0.6, Math.min(8, state.camera.orthoHeight * k));
  }
  syncCameraControls();
}

// 指针交互（旋转 / 平移 / 点击拾取）
interface DragState {
  mode: 'rotate' | 'pan';
  lastX: number;
  lastY: number;
  startX: number;
  startY: number;
  moved: boolean;
  pointerId: number;
}
let drag: DragState | null = null;

view.addEventListener('pointerdown', (e) => {
  if (e.button === 2 || e.button === 1 || e.shiftKey) {
    drag = { mode: 'pan', lastX: e.clientX, lastY: e.clientY, startX: e.clientX, startY: e.clientY, moved: false, pointerId: e.pointerId };
  } else if (e.button === 0) {
    drag = { mode: 'rotate', lastX: e.clientX, lastY: e.clientY, startX: e.clientX, startY: e.clientY, moved: false, pointerId: e.pointerId };
  }
  if (drag) view.setPointerCapture(e.pointerId);
});

view.addEventListener('pointermove', (e) => {
  if (!drag) return;
  const dx = e.clientX - drag.lastX;
  const dy = e.clientY - drag.lastY;
  drag.lastX = e.clientX;
  drag.lastY = e.clientY;
  if (Math.abs(e.clientX - drag.startX) + Math.abs(e.clientY - drag.startY) > 5) drag.moved = true;
  if (drag.moved) {
    applyCameraDrag(dx, dy, drag.mode);
    state.stateVersion++;
    requestRender('interaction');
  }
});

view.addEventListener('pointerup', (e) => {
  if (!drag) return;
  const wasDrag = drag.moved;
  drag = null;
  try { view.releasePointerCapture(e.pointerId); } catch { /* 已释放 */ }
  if (wasDrag) {
    bumpAndRender('full');
  } else if (e.button === 0) {
    handlePick(e.clientX, e.clientY);
  }
});

view.addEventListener('pointercancel', () => {
  drag = null;
  bumpAndRender('full');
});

view.addEventListener('contextmenu', (e) => e.preventDefault());
view.addEventListener('wheel', (e) => {
  e.preventDefault();
  applyZoom(e.deltaY);
  state.stateVersion++;
  requestRender('interaction');
  window.clearTimeout(wheelFullTimer);
  wheelFullTimer = window.setTimeout(() => bumpAndRender('full'), 160);
}, { passive: false });
let wheelFullTimer = 0;

function handlePick(clientX: number, clientY: number): void {
  const rect = view.getBoundingClientRect();
  const cx = ((clientX - rect.left) / rect.width) * state.width;
  const cy = ((clientY - rect.top) / rect.height) * state.height;
  const px = Math.max(0, Math.min(state.width - 1, Math.floor(cx)));
  const py = Math.max(0, Math.min(state.height - 1, Math.floor(cy)));
  state.selection = { px, py, cx, cy };
  drawReticle();
  refreshInspector();
}

window.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && state.selection) {
    state.selection = null;
    drawReticle();
    refreshInspector();
  }
});

// ---------- 控件绑定 ----------
document.querySelectorAll<HTMLButtonElement>('#camMode .seg').forEach((b) => {
  b.addEventListener('click', () => {
    const mode = b.dataset.mode as CameraState['mode'];
    if (state.camera.mode === mode) return;
    state.camera.mode = mode;
    syncCameraControls();
    bumpAndRender('full');
  });
});

fovRange.addEventListener('input', () => {
  state.camera.fovDeg = Number(fovRange.value);
  fovVal.textContent = `${state.camera.fovDeg}°`;
  bumpAndRender('full');
});
orthoRange.addEventListener('input', () => {
  state.camera.orthoHeight = Number(orthoRange.value);
  orthoVal.textContent = state.camera.orthoHeight.toFixed(2);
  bumpAndRender('full');
});
el<HTMLButtonElement>('btnResetCamera').addEventListener('click', () => {
  if (!state.scene) return;
  state.camera = { ...state.scene.fixedCamera, target: [...state.scene.fixedCamera.target] as CameraState['target'] };
  syncCameraControls();
  bumpAndRender('full');
  toast('已重置为场景自带固定镜头');
});

resSelect.addEventListener('change', () => {
  const [w, h] = resSelect.value.split(',').map(Number);
  state.width = w;
  state.height = h;
  view.width = w;
  view.height = h;
  mark.width = w;
  mark.height = h;
  fitCanvases();
  if (state.selection) {
    state.selection.px = Math.min(state.selection.px, w - 1);
    state.selection.py = Math.min(state.selection.py, h - 1);
  }
  bumpAndRender('full');
});
bgSelect.addEventListener('change', () => {
  state.bgOverride = bgSelect.value as BackgroundOverride;
  bumpAndRender('full');
});
epsRange.addEventListener('input', () => {
  state.mergeEps = epsFromSlider(Number(epsRange.value));
  epsVal.textContent = state.mergeEps >= 1e-3 ? state.mergeEps.toFixed(4) : state.mergeEps.toExponential(0);
  bumpAndRender('full');
});
mergeCheck.addEventListener('change', () => {
  state.mergeSameMaterial = mergeCheck.checked;
  bumpAndRender('full');
});
capRange.addEventListener('input', () => {
  state.cap = Number(capRange.value);
  capVal.textContent = `${state.cap} 层`;
  bumpAndRender('full');
});
overlaySelect.addEventListener('change', () => {
  state.overlay = overlaySelect.value as OverlayMode;
  bumpAndRender('full');
});

// ---------- 场景加载 ----------
function setActiveSceneCard(id: string | null): void {
  document.querySelectorAll<HTMLButtonElement>('.scene-card').forEach((b) => {
    b.classList.toggle('active', b.dataset.scene === id);
  });
}

function updateSceneMeta(scene: NonNullable<typeof state.scene>, sourceName: string): void {
  const cam = scene.fixedCamera;
  const camText = cam.mode === 'perspective'
    ? `透视 fov ${cam.fovDeg}° · yaw ${cam.yawDeg}° / pitch ${cam.pitchDeg}° / 距离 ${cam.distance}`
    : `正交 可视高 ${cam.orthoHeight} · yaw ${cam.yawDeg}° / pitch ${cam.pitchDeg}°`;
  sceneMeta.innerHTML =
    `<b>${esc(scene.name)}</b><br>来源文件：${esc(sourceName)}<br>` +
    `网格 ${scene.meshMap.size} 个 · 实例 ${scene.instances.length} 个 · 世界三角面 ${scene.triangles.length}<br>` +
    `固定镜头：${esc(camText)}`;
}

function loadSceneText(text: string, sourceName: string, sceneId: string | null = null): void {
  try {
    const scene = parseSceneJSON(text, sourceName);
    state.scene = scene;
    state.bvh = new Bvh(scene.triangles);
    state.camera = { ...scene.fixedCamera, target: [...scene.fixedCamera.target] as CameraState['target'] };
    state.currentSceneId = sceneId;
    state.selection = null;
    state.lastFull = null;
    state.lastReport = null;
    state.stateVersion++;
    state.lastFullVersion = -1;
    reorderStatus.textContent = '';
    reorderStatus.className = 'status-line';
    syncCameraControls();
    updateSceneMeta(scene, sourceName);
    setActiveSceneCard(sceneId);
    inspectBody.innerHTML = INSPECT_EMPTY_HTML;
    btnExportJson.disabled = true;
    drawReticle();
    fitCanvases();
    requestRender('full');
    toast(`已加载场景「${scene.name}」`);
  } catch (e) {
    toast(`场景加载失败：${(e as Error).message}`, 'error');
  }
}

async function loadBuiltin(id: string): Promise<void> {
  try {
    const resp = await fetch(`scenes/${id}.json`);
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const text = await resp.text();
    loadSceneText(text, `${id}.json`, id);
  } catch (e) {
    toast(`内置场景 ${id} 加载失败：${(e as Error).message}。请用 npm run serve（或 python3 -m http.server）通过 http 打开本页。`, 'error');
  }
}

document.querySelectorAll<HTMLButtonElement>('.scene-card').forEach((b) => {
  b.addEventListener('click', () => {
    const id = b.dataset.scene as string;
    void loadBuiltin(id);
  });
});

el<HTMLButtonElement>('btnOpen').addEventListener('click', () => fileInput.click());
fileInput.addEventListener('change', () => {
  const f = fileInput.files?.[0];
  if (!f) return;
  void f.text().then((t) => loadSceneText(t, f.name, null));
  fileInput.value = '';
});

// 拖拽加载
let dragDepth = 0;
window.addEventListener('dragenter', (e) => {
  e.preventDefault();
  dragDepth++;
  dropOverlay.hidden = false;
});
window.addEventListener('dragover', (e) => e.preventDefault());
window.addEventListener('dragleave', () => {
  dragDepth = Math.max(0, dragDepth - 1);
  if (dragDepth === 0) dropOverlay.hidden = true;
});
window.addEventListener('drop', (e) => {
  e.preventDefault();
  dragDepth = 0;
  dropOverlay.hidden = true;
  const f = e.dataTransfer?.files?.[0];
  if (f) void f.text().then((t) => loadSceneText(t, f.name, null));
});

// ---------- 实例顺序无关验证 ----------
function seededShuffle<T>(arr: T[], seed: number): T[] {
  const a = arr.slice();
  let s = seed >>> 0;
  const rand = () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 0x100000000;
  };
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

el<HTMLButtonElement>('btnReorder').addEventListener('click', async () => {
  const scene = state.scene;
  if (!scene || !state.bvh) return;
  const beforeHash = state.lastFull ? fnv1a(state.lastFull.data) : null;
  const order = seededShuffle(scene.instances, (Date.now() & 0xffffffff) || 1);
  const rebuilt = rebuildWorldForOrder(scene, order);
  state.scene = rebuilt;
  state.bvh = new Bvh(rebuilt.triangles);
  state.stateVersion++;
  state.lastFullVersion = -1;
  reorderStatus.className = 'status-line';
  reorderStatus.textContent = `正在按打乱后的实例顺序重建（${order.length} 个实例）并重新渲染…`;
  requestRender('full');
  await flushIdle();
  const afterHash = state.lastFull ? fnv1a(state.lastFull.data) : null;
  const ok = beforeHash !== null && beforeHash === afterHash;
  reorderStatus.className = `status-line ${ok ? 'ok' : 'bad'}`;
  reorderStatus.textContent = ok
    ? `✓ 重排前后画面像素哈希一致（FNV-1a ${afterHash >>> 0}，${state.width * state.height * 4} 字节）：合成只按深度排序，与实例顺序无关。`
    : `✗ 重排前后画面不一致（before=${beforeHash} after=${afterHash}），请检查排序键。`;
  toast(ok ? '顺序无关验证通过：重排后画面逐字节一致' : '警告：重排导致画面变化', ok ? 'info' : 'error');
});

// ---------- 导出 ----------
el<HTMLButtonElement>('btnExportPng').addEventListener('click', async () => {
  if (!state.scene) return;
  requestRender('full');
  await flushIdle();
  const blob = await new Promise<Blob | null>((resolve) => view.toBlob((b) => resolve(b), 'image/png'));
  if (blob) {
    downloadBlob(blob, `proof-${state.currentSceneId ?? slug(state.scene.name)}-${state.width}x${state.height}.png`);
    toast('当前画面 PNG 已导出');
  } else {
    toast('PNG 导出失败', 'error');
  }
});

el<HTMLButtonElement>('btnFixedPng').addEventListener('click', async () => {
  const scene = state.scene;
  if (!scene || !state.bvh) return;
  toast('正在按场景固定镜头渲染 1280×720 对照图…');
  const result = await renderFrame(scene, state.bvh, {
    width: FIXED_COMPARISON_WIDTH,
    height: FIXED_COMPARISON_HEIGHT,
    camera: scene.fixedCamera,
    mergeEps: DEFAULT_MERGE_EPS,
    mergeSameMaterial: true,
    cap: DEFAULT_CAP,
    overlay: 'none',
    backgroundOverride: 'scene',
  });
  const c = document.createElement('canvas');
  c.width = FIXED_COMPARISON_WIDTH;
  c.height = FIXED_COMPARISON_HEIGHT;
  const ctx = c.getContext('2d')!;
  const img = ctx.createImageData(FIXED_COMPARISON_WIDTH, FIXED_COMPARISON_HEIGHT);
  img.data.set(result.data);
  ctx.putImageData(img, 0, 0);
  c.toBlob((blob) => {
    if (blob) {
      downloadBlob(blob, `fixed-${state.currentSceneId ?? slug(scene.name)}-${FIXED_COMPARISON_WIDTH}x${FIXED_COMPARISON_HEIGHT}.png`);
      toast('固定镜头对照 PNG 已导出');
    } else {
      toast('对照 PNG 导出失败', 'error');
    }
  }, 'image/png');
});

function exportPixelJson(): void {
  if (!state.scene) return;
  const report = state.lastReport ?? (state.selection && state.bvh
    ? inspectPixel(state.scene, state.bvh, buildOpts(state.width, state.height), state.selection.px, state.selection.py)
    : null);
  if (!report) {
    toast('请先点击一个像素', 'error');
    return;
  }
  const payload = {
    tool: 'acrylic-proofing-page',
    format: 'pixel-inspection-v1',
    exportedAt: new Date().toISOString(),
    scene: { name: state.scene.name, sourceName: state.scene.sourceName },
    resolution: { width: state.width, height: state.height },
    camera: state.camera,
    renderSettings: {
      mergeEps: state.mergeEps,
      mergeSameMaterial: state.mergeSameMaterial,
      cap: state.cap,
      overlay: state.overlay,
      backgroundOverride: state.bgOverride,
    },
    pixel: report,
    frameStats: state.lastFull?.stats ?? null,
  };
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
  downloadBlob(blob, `pixel-${state.currentSceneId ?? slug(state.scene.name)}-${report.x}-${report.y}.json`);
  toast(`像素 (${report.x}, ${report.y}) 检查数据 JSON 已导出`);
}
btnExportJson.addEventListener('click', exportPixelJson);

// ---------- 尺寸自适应 ----------
const resizeObserver = new ResizeObserver(() => {
  fitCanvases();
  drawReticle();
});
resizeObserver.observe(stage);
window.addEventListener('resize', () => {
  fitCanvases();
  drawReticle();
});

// ---------- 初始化控件显示并加载默认场景 ----------
epsRange.value = String(sliderFromEps(DEFAULT_MERGE_EPS));
epsVal.textContent = '1e-4';
capVal.textContent = `${DEFAULT_CAP} 层`;
syncCameraControls();
fitCanvases();
void loadBuiltin('cross-plates');
