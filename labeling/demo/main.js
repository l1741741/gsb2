import { resolveTriangles, resolveAnchors, projectAnchors, DEFAULT_VIEW } from '../src/view.js';
import { classifyAll } from '../src/visibility.js';
import { layoutLabels } from '../src/layout.js';
import { buildReport, exportReport, FINAL_STATUS, FINAL_STATUS_TEXT } from '../src/report.js';
import { drawAnchorMarker, drawLeader, drawMesh } from '../src/draw3d.js';
import { VISIBILITY } from '../src/visibility.js';

const canvas = document.querySelector('#scene');
const ctx = canvas.getContext('2d');
const viewportEl = document.querySelector('#viewport');
const labelsEl = document.querySelector('#labels');
const sidebarEl = document.querySelector('#sidebar');
const modeEl = document.querySelector('#mode');
const baffleEl = document.querySelector('#baffle');
const baffleValEl = document.querySelector('#baffle-val');
const autoEl = document.querySelector('#auto-rotate');

const state = {
  scene: null,
  view: { ...DEFAULT_VIEW },
  baffleDeg: -90, // -90 = 向上完全打开；0 = 垂在正面关闭遮挡
  selectedId: null,
  previousLayout: new Map(),
  dragging: false,
  lastPointer: null,
  report: null,
};

const LAYOUT_OPTIONS = { slotCount: 6, labelWidth: 132, labelHeight: 34 };

async function loadScene() {
  const response = await fetch('./sample-scene.json');
  if (!response.ok) throw new Error(`场景加载失败: ${response.status}`);
  state.scene = await response.json();
}

function getViewport() {
  const rect = viewportEl.getBoundingClientRect();
  const dpr = window.devicePixelRatio || 1;
  return {
    widthCss: rect.width,
    heightCss: rect.height,
    width: Math.round(rect.width * dpr),
    height: Math.round(rect.height * dpr),
    dpr,
  };
}

function currentBaffleAngle() {
  return (state.baffleDeg * Math.PI) / 180;
}

function frame() {
  const vp = getViewport();
  if (canvas.width !== vp.width || canvas.height !== vp.height) {
    canvas.width = vp.width;
    canvas.height = vp.height;
  }
  ctx.setTransform(vp.dpr, 0, 0, vp.dpr, 0, 0);
  ctx.clearRect(0, 0, vp.widthCss, vp.heightCss);

  const triangles = resolveTriangles(state.scene, currentBaffleAngle());
  const anchors = resolveAnchors(state.scene, currentBaffleAngle());
  const { projections, camera, aspect, options } = projectAnchors(
    anchors,
    state.view,
    { width: vp.widthCss, height: vp.heightCss },
  );

  drawMesh(
    ctx,
    triangles,
    camera,
    state.view,
    aspect,
    { width: vp.widthCss, height: vp.heightCss },
  );

  const classifications = classifyAll(
    anchors,
    projections,
    triangles,
    camera,
    { width: vp.widthCss, height: vp.heightCss },
    state.view.mode,
    options,
  );

  const visibleItems = classifications
    .filter((c) => c.status === VISIBILITY.VISIBLE)
    .map((c) => ({
      anchor: anchors.find((a) => a.id === c.anchorId),
      screen: c.screen,
    }));

  const layout = layoutLabels(
    visibleItems,
    vp.widthCss,
    vp.heightCss,
    LAYOUT_OPTIONS,
    state.previousLayout,
  );
  state.previousLayout = new Map(
    [...layout.placements.entries()].map(([id, p]) => [id, { side: p.side, slotId: p.slotId }]),
  );

  // 引线与锚点标记
  for (const placement of layout.placements.values()) {
    drawLeader(ctx, placement.anchorScreen, placement.labelPoint, placement.side, {
      highlighted: state.selectedId === placement.anchorId,
    });
  }
  for (const c of classifications) {
    const visible = c.status === VISIBILITY.VISIBLE;
    drawAnchorMarker(ctx, c.screen, {
      visible,
      highlighted: state.selectedId === c.anchorId,
    });
  }

  const report = buildReport({
    anchors,
    classifications,
    layout,
    camera: { ...camera, yaw: state.view.yaw, pitch: state.view.pitch, distance: state.view.distance },
    viewport: { width: vp.widthCss, height: vp.heightCss },
    mode: state.view.mode,
    baffleAngle: currentBaffleAngle(),
  });
  state.report = report;

  renderLabels(layout, report);
  renderSidebar(report);
}

function renderLabels(layout, report) {
  labelsEl.innerHTML = '';
  const byId = new Map(report.anchors.map((a) => [a.anchorId, a]));
  for (const placement of layout.placements.values()) {
    const info = byId.get(placement.anchorId);
    const el = document.createElement('button');
    el.type = 'button';
    el.className = 'label' + (state.selectedId === placement.anchorId ? ' active' : '');
    el.style.left = `${placement.rect.x}px`;
    el.style.top = `${placement.rect.y}px`;
    el.style.width = `${placement.rect.width}px`;
    el.style.height = `${placement.rect.height}px`;
    el.innerHTML = `${info.name}<span class="prio">P${info.priority ?? '–'}</span>`;
    el.addEventListener('click', () => toggleSelect(placement.anchorId));
    labelsEl.appendChild(el);
  }
}

const STATUS_CLASS = {
  [FINAL_STATUS.VISIBLE]: 'visible',
  [FINAL_STATUS.OCCLUDED]: 'occluded',
  [FINAL_STATUS.OFFSCREEN]: 'offscreen',
  [FINAL_STATUS.NO_SPACE]: 'no_space',
};

const SIDEBAR_ORDER = [
  [FINAL_STATUS.VISIBLE, '可见标签'],
  [FINAL_STATUS.NO_SPACE, '位置不足（侧边待排）'],
  [FINAL_STATUS.OCCLUDED, '被遮挡（收起）'],
  [FINAL_STATUS.OFFSCREEN, '画面外（收起）'],
];

function renderSidebar(report) {
  sidebarEl.innerHTML = '';
  const summary = document.createElement('div');
  summary.style.color = 'var(--muted)';
  summary.style.fontSize = '12px';
  summary.textContent =
    `共 ${report.summary.total} 个锚点 · 可见 ${report.summary.visible} · ` +
    `遮挡 ${report.summary.occluded} · 出界 ${report.summary.offscreen} · ` +
    `位置不足 ${report.summary.noSpace}`;
  sidebarEl.appendChild(summary);

  for (const [status, title] of SIDEBAR_ORDER) {
    const entries = report.anchors.filter((a) => a.status === status);
    if (entries.length === 0) continue;
    const h2 = document.createElement('h2');
    h2.textContent = `${title}（${entries.length}）`;
    sidebarEl.appendChild(h2);
    for (const entry of entries) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `entry ${STATUS_CLASS[status]}` +
        (state.selectedId === entry.anchorId ? ' active' : '');
      const reason = status === FINAL_STATUS.VISIBLE
        ? `${entry.placement.side === 'left' ? '左侧' : '右侧'}槽位 ${entry.placement.slotIndex + 1}`
        : entry.reason;
      btn.innerHTML =
        `<span class="name">${entry.name}</span>` +
        `<span class="badge">P${entry.priority ?? '–'}</span>` +
        `<div class="meta">${FINAL_STATUS_TEXT[status]} · ${reason}</div>`;
      btn.addEventListener('click', () => toggleSelect(entry.anchorId));
      sidebarEl.appendChild(btn);
    }
  }
}

function toggleSelect(id) {
  state.selectedId = state.selectedId === id ? null : id;
  frame();
}

// ---------- 交互 ----------
canvas.addEventListener('pointerdown', (event) => {
  state.dragging = true;
  state.lastPointer = { x: event.clientX, y: event.clientY };
  canvas.classList.add('dragging');
  canvas.setPointerCapture(event.pointerId);
});
canvas.addEventListener('pointermove', (event) => {
  if (!state.dragging) return;
  const dx = event.clientX - state.lastPointer.x;
  const dy = event.clientY - state.lastPointer.y;
  state.lastPointer = { x: event.clientX, y: event.clientY };
  state.view.yaw += dx * 0.008;
  state.view.pitch = clamp(state.view.pitch + dy * 0.008, -1.35, 1.35);
  frame();
});
canvas.addEventListener('pointerup', (event) => {
  state.dragging = false;
  canvas.classList.remove('dragging');
  canvas.releasePointerCapture(event.pointerId);
});
canvas.addEventListener('wheel', (event) => {
  event.preventDefault();
  const factor = Math.exp(event.deltaY * 0.001);
  if (state.view.mode === 'perspective') {
    state.view.distance = clamp(state.view.distance * factor, 3.5, 26);
  } else {
    state.view.orthoHalfHeight = clamp(state.view.orthoHalfHeight * factor, 1.2, 9);
  }
  frame();
}, { passive: false });

modeEl.addEventListener('change', () => {
  state.view.mode = modeEl.value;
  state.previousLayout = new Map();
  frame();
});
baffleEl.addEventListener('input', () => {
  state.baffleDeg = Number(baffleEl.value);
  baffleValEl.textContent = state.baffleDeg === -90
    ? '−90°（向上打开）'
    : state.baffleDeg === 0
      ? '0°（关闭遮挡）'
      : `${state.baffleDeg}°`;
  frame();
});
document.querySelector('#reset').addEventListener('click', () => {
  state.view = { ...DEFAULT_VIEW };
  state.baffleDeg = -90;
  baffleEl.value = -90;
  baffleValEl.textContent = '−90°（向上打开）';
  modeEl.value = DEFAULT_VIEW.mode;
  state.selectedId = null;
  state.previousLayout = new Map();
  frame();
});
document.querySelector('#export').addEventListener('click', () => {
  const text = exportReport(state.report, `label-report-yaw${Math.round(state.view.yaw * 100)}.json`);
  document.querySelector('#report-text').textContent = text;
  document.querySelector('#report-view').classList.add('open');
});
document.querySelector('#report-close').addEventListener('click', () => {
  document.querySelector('#report-view').classList.remove('open');
});

let autoLast = performance.now();
function autoTick(now) {
  const dt = now - autoLast;
  autoLast = now;
  if (autoEl.checked && !state.dragging) {
    state.view.yaw += dt * 0.0004;
    frame();
  }
  requestAnimationFrame(autoTick);
}

function clamp(v, min, max) {
  return Math.min(max, Math.max(min, v));
}

window.addEventListener('resize', frame);

loadScene().then(() => {
  frame();
  requestAnimationFrame(autoTick);
}).catch((err) => {
  viewportEl.textContent = `加载失败：${err.message}。请通过 npm run demo 启动本地服务后访问。`;
});
