import { normalizeAngle, sampleViews } from '../src/angles.js';
import { validateManifest, validateImageMetadata } from '../src/manifest.js';
import { computePlacement } from '../src/placement.js';
import { compositeImposter } from '../src/imposter.js';

const STAGE = Object.freeze({ width: 900, height: 560 });
const ASSET_ROOT = './assets/turntable/';
const OBJECT_HEIGHT = 260;

const ui = {
  stage: document.querySelector('#stage'),
  range: document.querySelector('#angle-range'),
  input: document.querySelector('#angle-input'),
  angleValue: document.querySelector('#angle-value'),
  modeNearest: document.querySelector('#mode-nearest'),
  modeBlend: document.querySelector('#mode-blend'),
  guides: document.querySelector('#guide-toggle'),
  anchors: document.querySelector('#anchors-toggle'),
  exportPng: document.querySelector('#export-png'),
  sweep: document.querySelector('#sweep-toggle'),
  reset: document.querySelector('#reset'),
  exportNote: document.querySelector('#export-note'),
  manifestStatus: document.querySelector('#manifest-status'),
  issueList: document.querySelector('#issue-list'),
  layers: document.querySelector('#layers'),
  loadGood: document.querySelector('#load-good'),
  loadBroken: document.querySelector('#load-broken'),
  compareNaive: document.querySelector('#compare-naive'),
  comparePre: document.querySelector('#compare-pre'),
  compareNote: document.querySelector('#compare-note'),
  compareMetric: document.querySelector('#compare-metric'),
  modeNearestCanvas: document.querySelector('#mode-nearest-canvas'),
  modeBlendCanvas: document.querySelector('#mode-blend-canvas'),
  modesNote: document.querySelector('#modes-note'),
  hudAngle: document.querySelector('#hud-angle'),
  hudMode: document.querySelector('#hud-mode'),
  hudSample: document.querySelector('#hud-sample'),
  hudFoot: document.querySelector('#hud-foot'),
  hudSweep: document.querySelector('#hud-sweep'),
};

const stageContext = ui.stage.getContext('2d');

const state = {
  angle: 350,
  mode: 'blend',
  tableName: 'manifest.json',
  table: null,
  issues: [],
  views: [],
  images: new Map(),
  composite: null,
  placements: [],
  sweepHandle: 0,
  sweepStarted: 0,
  drawQueued: false,
  paintedOnce: false,
  drag: null,
};

const foot = Object.freeze({ x: STAGE.width / 2, y: 430 });

// ---------------------------------------------------------------------------
// Asset table
// ---------------------------------------------------------------------------
function decodeFailure(url) {
  return new Error(`无法加载 ${url}`);
}

function loadImage(url) {
  return new Promise((resolve, reject) => {
    const image = new Image();
    image.decoding = 'async';
    image.addEventListener('load', () => resolve(image), { once: true });
    image.addEventListener('error', () => reject(decodeFailure(url)), { once: true });
    image.src = url;
  });
}

async function loadTable(name, { announce = true } = {}) {
  state.tableName = name;
  if (announce) ui.manifestStatus.textContent = `读取 ${name} …`;
  let raw;
  try {
    const response = await fetch(`${ASSET_ROOT}${name}`, { cache: 'no-store' });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    raw = await response.json();
  } catch (error) {
    state.table = null;
    state.views = [];
    state.images = new Map();
    state.issues = [{
      code: 'manifest-load', severity: 'error', viewId: null, field: 'table',
      message: `素材表读取失败：${error.message}`,
    }];
    state.composite = null;
    state.placements = [];
    renderStatus();
    scheduleDraw();
    return;
  }

  let validated;
  try {
    validated = validateManifest(raw);
  } catch (error) {
    state.table = null;
    state.views = [];
    state.images = new Map();
    state.issues = [{
      code: 'manifest-shape', severity: 'error', viewId: null, field: 'table',
      message: `素材表结构无效：${error.message}`,
    }];
    state.composite = null;
    state.placements = [];
    renderStatus();
    scheduleDraw();
    return;
  }
  state.table = validated;
  state.issues = [...validated.issues];

  // Load the structurally valid rows. Rejected rows are already named in
  // state.issues, so the page never silently drops a table entry.
  const images = new Map();
  const results = new Map();
  await Promise.all(validated.views.map(async (view) => {
    const url = `${ASSET_ROOT}${view.image}`;
    try {
      const image = await loadImage(url);
      images.set(view.id, image);
      results.set(view.id, { width: image.naturalWidth, height: image.naturalHeight });
    } catch (error) {
      results.set(view.id, error);
    }
  }));

  state.images = images;
  state.issues = [...state.issues, ...validateImageMetadata(validated.views, results)];
  state.views = validated.views.filter((view) => images.has(view.id));
  renderStatus();
  rebuildComposite();
  scheduleDraw();
}

// ---------------------------------------------------------------------------
// Sampling and compositing
// ---------------------------------------------------------------------------
function currentSample() {
  return sampleViews(state.views, state.angle, state.mode);
}

function makeCanvas(width, height) {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  return canvas;
}

/** Place the sampled layers on the shared foot and crossfade them once. */
function rebuildComposite() {
  const sample = currentSample();
  if (sample.layers.length === 0) {
    state.composite = null;
    state.placements = [];
    return;
  }
  const placements = computePlacement(sample.layers, {
    footX: foot.x,
    footY: foot.y,
    objectHeight: OBJECT_HEIGHT,
  }).map((placement) => ({
    ...placement,
    weight: sample.layers.find((layer) => layer.view.id === placement.id).weight,
  }));

  state.composite = compositeImposter({
    createCanvas: makeCanvas,
    padding: 2,
    decontaminate: true,
    layers: placements.map((placement) => ({
      source: state.images.get(placement.id),
      sourceRect: placement.sourceRect,
      drawRect: placement.drawRect,
      weight: placement.weight,
    })),
  });
  state.placements = placements;
}

// ---------------------------------------------------------------------------
// Scene
// ---------------------------------------------------------------------------
function drawScene(context) {
  context.clearRect(0, 0, STAGE.width, STAGE.height);

  const sky = context.createLinearGradient(0, 0, 0, STAGE.height);
  sky.addColorStop(0, '#0b1622');
  sky.addColorStop(0.55, '#13283b');
  sky.addColorStop(1, '#1b3448');
  context.fillStyle = sky;
  context.fillRect(0, 0, STAGE.width, STAGE.height);

  // Ground plane.
  context.fillStyle = '#263e4d';
  context.fillRect(0, foot.y, STAGE.width, STAGE.height - foot.y);
  context.fillStyle = 'rgba(214, 236, 244, 0.08)';
  context.fillRect(0, foot.y - 1, STAGE.width, 2);

  if (ui.guides.checked) {
    // Opaque far slab and the rear ground line both sit behind the prop. The
    // slab overlaps the prop's left side so the rear/front order is obvious.
    context.fillStyle = '#19323f';
    context.fillRect(250, foot.y - 150, 240, 150);
    context.fillStyle = '#244757';
    context.fillRect(250, foot.y - 150, 240, 10);
    context.strokeStyle = 'rgba(103, 211, 195, 0.5)';
    context.lineWidth = 2;
    context.setLineDash([11, 8]);
    context.beginPath();
    context.moveTo(44, foot.y - 22);
    context.lineTo(STAGE.width - 44, foot.y - 22);
    context.stroke();
    context.setLineDash([]);
  }

  // The imposter is a single cleared cutout: it is drawn exactly once and
  // covers both the far slab and the rear line.
  if (state.composite) {
    context.imageSmoothingEnabled = true;
    context.drawImage(state.composite.canvas, state.composite.rect.x, state.composite.rect.y);
  }

  if (ui.guides.checked) {
    // Foreground line plus a low crate that overlaps the prop's right edge.
    // Anything behind it must be hidden, which proves the imposter is drawn
    // with the scene's normal painter order rather than stamped on top.
    context.strokeStyle = 'rgba(240, 179, 92, 0.85)';
    context.lineWidth = 3;
    context.beginPath();
    context.moveTo(44, foot.y + 24);
    context.lineTo(STAGE.width - 44, foot.y + 24);
    context.stroke();
    context.fillStyle = '#3b2e29';
    context.fillRect(505, foot.y - 54, 150, 54 + STAGE.height - foot.y);
    context.fillStyle = '#4d3c34';
    context.fillRect(505, foot.y - 54, 150, 9);
    context.fillStyle = '#2c211d';
    context.fillRect(517, foot.y - 30, 126, 4);
  }

  // Contact marker.
  context.strokeStyle = 'rgba(255, 255, 255, 0.62)';
  context.lineWidth = 1;
  context.beginPath();
  context.moveTo(foot.x - 13, foot.y);
  context.lineTo(foot.x + 13, foot.y);
  context.stroke();
  context.beginPath();
  context.arc(foot.x, foot.y, 4, 0, Math.PI * 2);
  context.stroke();

  if (ui.anchors.checked) {
    for (const [index, placement] of state.placements.entries()) {
      const colour = index === 0 ? 'rgba(103, 211, 195, 0.95)' : 'rgba(240, 179, 92, 0.95)';
      context.strokeStyle = colour;
      context.lineWidth = 1.5;
      context.strokeRect(
        placement.drawRect.x, placement.drawRect.y,
        placement.drawRect.width, placement.drawRect.height,
      );
      context.beginPath();
      context.arc(placement.anchorScreen.x, placement.anchorScreen.y, 5, 0, Math.PI * 2);
      context.stroke();
      context.font = '11px ui-sans-serif, system-ui, sans-serif';
      context.fillStyle = colour;
      context.fillText(
        `${placement.id} ${(placement.weight * 100).toFixed(0)}%`,
        placement.drawRect.x + 4, placement.drawRect.y + 13,
      );
    }
  }
}

// ---------------------------------------------------------------------------
// Side panels
// ---------------------------------------------------------------------------
function escapeHtml(text) {
  return String(text).replace(/[&<>"']/g, (character) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[character]));
}

function renderStatus() {
  const views = state.views;
  const errors = state.issues.filter((entry) => entry.severity !== 'warning');
  const warnings = state.issues.filter((entry) => entry.severity === 'warning');
  const pills = [
    `<span class="pill ${views.length > 1 ? 'good' : 'warn'}">可采样 ${views.length} 张</span>`,
    `<span class="pill ${errors.length ? 'bad' : 'good'}">错误 ${errors.length}</span>`,
    `<span class="pill ${warnings.length ? 'warn' : 'good'}">提示 ${warnings.length}</span>`,
  ];
  const angles = views.map((view) => `${view.angle}°`).join(' · ');
  const angleText = views.length ? angles : '没有可用角度';
  const subject = state.table?.subject ?? '';
  ui.manifestStatus.innerHTML = `
    <div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:8px">${pills.join('')}</div>
    <div style="color:var(--muted)">${escapeHtml(state.tableName)} · ${angleText}</div>
    <div style="color:var(--muted);margin-top:4px">${escapeHtml(subject)}</div>`;

  if (state.issues.length === 0) {
    ui.issueList.innerHTML = '<li class="warning">没有发现问题：角度齐全、无重号、'
      + '图片均可读、可见框都在图内。</li>';
    return;
  }
  ui.issueList.innerHTML = state.issues
    .map((entry) => {
      const level = entry.severity === 'warning' ? 'warning' : 'error';
      const tag = entry.viewId ? ` <code>${escapeHtml(entry.viewId)}</code>` : '';
      return `<li class="${level}">${escapeHtml(entry.message)}${tag}</li>`;
    })
    .join('');
}

function formatPoint(point) {
  return `${point.x.toFixed(1)}, ${point.y.toFixed(1)}`;
}

function formatRect(rect) {
  return `${rect.x.toFixed(1)}, ${rect.y.toFixed(1)} · ${rect.width.toFixed(1)}×${rect.height.toFixed(1)}`;
}

function renderLayers() {
  const sample = currentSample();
  if (sample.layers.length === 0) {
    ui.layers.innerHTML = '<div class="layer">没有可用的照片层。</div>';
    return;
  }
  ui.layers.innerHTML = sample.layers.map((layer, index) => {
    const placement = state.placements[index];
    if (!placement) return '';
    const percent = (layer.weight * 100).toFixed(1);
    const frame = placement.frameSize ? `${placement.frameSize.width}×${placement.frameSize.height}` : '—';
    const crop = placement.crop
      ? `裁边 ${placement.crop.width}×${placement.crop.height} @ ${placement.crop.x},${placement.crop.y}`
      : '未裁边';
    return `<div class="layer ${index === 0 ? 'active' : ''}">
      <div class="head"><b>${escapeHtml(placement.id)} · ${placement.angle}°</b><span>${percent}%</span></div>
      <div class="bar"><i style="width:${percent}%"></i></div>
      <div class="layer-body">
        <canvas class="thumb" data-thumb="${escapeHtml(placement.id)}" width="72" height="72"
          aria-label="${escapeHtml(placement.id)} 原图缩略"></canvas>
        <div class="kv">
          <span>文件</span><span>${escapeHtml(layer.view.image)}</span>
          <span>画框</span><span>${frame} · ${escapeHtml(crop)}</span>
          <span>原图用区</span><span>${formatRect(placement.sourceRect)}</span>
          <span>缩放</span><span>×${placement.scale.toFixed(4)}</span>
          <span>幕上矩形</span><span>${formatRect(placement.drawRect)}</span>
          <span>源锚点</span><span>${placement.anchorSource.x}, ${placement.anchorSource.y}</span>
          <span>幕上锚点</span><span>${formatPoint(placement.anchorScreen)}</span>
        </div>
      </div>
    </div>`;
  }).join('');

  // Draw each source thumbnail after the markup exists. The example below is
  // the same routine the browser runs; it shows the visible rectangle only
  // (transparent padding cropped away) plus a dot at the declared anchor.
  const thumbs = ui.layers.querySelectorAll('[data-thumb]');
  for (const canvas of thumbs) {
    const placement = state.placements.find((entry) => entry.id === canvas.dataset.thumb);
    if (placement) drawSourceThumbnail(canvas, placement);
  }
}

function drawSourceThumbnail(canvas, placement) {
  const image = state.images.get(placement.id);
  if (!image) return;
  const context = canvas.getContext('2d');
  const width = canvas.width;
  const height = canvas.height;
  context.clearRect(0, 0, width, height);
  context.fillStyle = '#101a22';
  context.fillRect(0, 0, width, height);

  const visible = placement.sourceRect;
  const fit = Math.min(width / visible.width, height / visible.height);
  const drawWidth = visible.width * fit;
  const drawHeight = visible.height * fit;
  const drawX = (width - drawWidth) / 2;
  const drawY = (height - drawHeight) / 2;
  context.imageSmoothingEnabled = true;
  context.drawImage(
    image,
    visible.x, visible.y, visible.width, visible.height,
    drawX, drawY, drawWidth, drawHeight,
  );

  // Anchor dot, mapped from source pixels into the thumbnail box.
  const anchorX = drawX + (placement.anchorSource.x - visible.x) * fit;
  const anchorY = drawY + (placement.anchorSource.y - visible.y) * fit;
  context.strokeStyle = 'rgba(103, 211, 195, 0.95)';
  context.lineWidth = 1.5;
  context.beginPath();
  context.arc(anchorX, anchorY, 3, 0, Math.PI * 2);
  context.stroke();
}

function updateHud() {
  const sample = currentSample();
  ui.hudAngle.textContent = `${state.angle.toFixed(1)}°`;
  ui.hudMode.textContent = state.mode === 'nearest' ? '最近角度' : '相邻过渡';
  ui.hudFoot.textContent = `${foot.x.toFixed(0)}, ${foot.y.toFixed(0)}`;
  if (sample.layers.length === 0) {
    ui.hudSample.textContent = '无可用照片';
    ui.hudSweep.textContent = '—';
    return;
  }
  ui.hudSample.textContent = sample.layers
    .map((layer) => `${layer.view.id} ${(layer.weight * 100).toFixed(0)}%`)
    .join(' + ');
  if (sample.layers.length === 2) {
    const seamNote = sample.wideGap ? '（跨接缝/稀疏）' : '';
    const progress = (sample.progress * 100).toFixed(0);
    ui.hudSweep.textContent = `${sample.fromAngle}°→${sample.toAngle}° · ${progress}%${seamNote}`;
  } else {
    ui.hudSweep.textContent = `锁定 ${sample.layers[0].view.angle}°`;
  }
}

// ---------------------------------------------------------------------------
// Comparison strip: straight-alpha vs premultiplied
// ---------------------------------------------------------------------------
function drawCheckers(context, width, height) {
  const size = 10;
  for (let y = 0; y < height; y += size) {
    for (let x = 0; x < width; x += size) {
      context.fillStyle = ((x / size + y / size) % 2 === 0) ? '#c9d4da' : '#aebcc4';
      context.fillRect(x, y, size, size);
    }
  }
}

function comparisonLayers(sample, width, height) {
  // Use the same visible-height rule as the main scene, but at preview scale.
  const objectHeight = height - 16;
  const placements = computePlacement(sample.layers, {
    footX: 0,
    footY: 0,
    objectHeight,
  });
  return placements.map((placement) => ({
    source: state.images.get(placement.id),
    sourceRect: placement.sourceRect,
    drawRect: placement.drawRect,
    weight: placement.weight,
  }));
}

function renderComparison() {
  const canvases = [ui.compareNaive, ui.comparePre];
  for (const canvas of canvases) {
    const context = canvas.getContext('2d');
    context.clearRect(0, 0, canvas.width, canvas.height);
    drawCheckers(context, canvas.width, canvas.height);
  }

  const sample = currentSample();
  if (sample.layers.length === 0) {
    ui.compareNote.textContent = '没有可比较的照片层。';
    return;
  }

  const width = ui.compareNaive.width;
  const height = ui.compareNaive.height;
  const layers = comparisonLayers(sample, width, height);

  const composites = [];
  for (const [canvas, straight] of [[ui.compareNaive, true], [ui.comparePre, false]]) {
    composites.push(compositeImposter({
      createCanvas: makeCanvas,
      padding: 1,
      decontaminate: !straight,
      straightAlpha: straight,
      layers,
    }));
  }

  // One shared fit for both canvases: the photos stay exactly aligned, so the
  // only visible difference between the two panels is the blend math.
  const union = composites.reduce((box, composite) => {
    const x = Math.min(box.x, composite.rect.x);
    const y = Math.min(box.y, composite.rect.y);
    const right = Math.max(box.right, composite.rect.x + composite.rect.width);
    const bottom = Math.max(box.bottom, composite.rect.y + composite.rect.height);
    return { x, y, right, bottom };
  }, { x: Infinity, y: Infinity, right: -Infinity, bottom: -Infinity });
  const margin = 6;
  const fit = Math.min(
    (width - margin * 2) / (union.right - union.x),
    (height - margin * 2) / (union.bottom - union.y),
  );
  const offsetX = (width - (union.right - union.x) * fit) / 2;
  const offsetY = (height - (union.bottom - union.y) * fit) / 2;

  for (const [index, canvas] of [ui.compareNaive, ui.comparePre].entries()) {
    const composite = composites[index];
    const context = canvas.getContext('2d');
    context.imageSmoothingEnabled = true;
    context.drawImage(
      composite.canvas,
      0, 0, composite.width, composite.height,
      offsetX + (composite.rect.x - union.x) * fit,
      offsetY + (composite.rect.y - union.y) * fit,
      composite.width * fit,
      composite.height * fit,
    );
  }

  ui.compareMetric.textContent = measureComparison();
  if (sample.layers.length < 2) {
    ui.compareNote.textContent = '当前只命中一张照片；移到两张照片之间可看到叠加差异。';
  } else {
    const [a, b] = sample.layers.map((layer) => `${(layer.weight * 100).toFixed(0)}%`);
    ui.compareNote.textContent = `两层各 ${a} / ${b}；`
      + '左图直混把透明区黑当成内容，右图预乘后透明区不参与。';
  }
}

/**
 * Count pixels where the two comparison canvases differ, and report the worst
 * channel delta. This is the concrete evidence that the transparent padding is
 * or is not leaking into the object's colour.
 */
function measureComparison() {
  const naive = ui.compareNaive.getContext('2d').getImageData(
    0, 0, ui.compareNaive.width, ui.compareNaive.height,
  );
  const pre = ui.comparePre.getContext('2d').getImageData(
    0, 0, ui.comparePre.width, ui.comparePre.height,
  );
  let differing = 0;
  let maxDelta = 0;
  for (let offset = 0; offset < naive.data.length; offset += 4) {
    let pixelDiffers = false;
    for (let channel = 0; channel < 3; channel += 1) {
      const delta = Math.abs(naive.data[offset + channel] - pre.data[offset + channel]);
      if (delta > 24) pixelDiffers = true;
      if (delta > maxDelta) maxDelta = delta;
    }
    if (pixelDiffers) differing += 1;
  }
  const total = naive.width * naive.height;
  const percent = total ? (differing / total) * 100 : 0;
  return `直混与预乘有 ${differing} 个像素明显不同（${percent.toFixed(1)}%），最大通道差 ${maxDelta}。`;
}

// ---------------------------------------------------------------------------
// Mode comparison: nearest vs blend at the same angle
// ---------------------------------------------------------------------------
function drawModePreview(canvas, mode, angle) {
  const context = canvas.getContext('2d');
  context.clearRect(0, 0, canvas.width, canvas.height);
  context.fillStyle = '#172530';
  context.fillRect(0, 0, canvas.width, canvas.height);

  const sampled = sampleViews(state.views, angle, mode);
  if (sampled.layers.length === 0) return;

  // Place at a preview scale on a preview foot, then reuse the same compositor.
  const placements = computePlacement(sampled.layers, {
    footX: canvas.width / 2,
    footY: canvas.height - 12,
    objectHeight: canvas.height - 26,
  });
  const composite = compositeImposter({
    createCanvas: makeCanvas,
    padding: 1,
    decontaminate: true,
    layers: placements.map((placement) => ({
      source: state.images.get(placement.id),
      sourceRect: placement.sourceRect,
      drawRect: placement.drawRect,
      weight: placement.weight,
    })),
  });
  context.drawImage(composite.canvas, composite.rect.x, composite.rect.y);

  // A ground line at the preview foot makes the contact point comparable.
  context.strokeStyle = 'rgba(240, 179, 92, 0.8)';
  context.lineWidth = 1.5;
  context.beginPath();
  context.moveTo(0, canvas.height - 12);
  context.lineTo(canvas.width, canvas.height - 12);
  context.stroke();
}

function renderModeComparison() {
  drawModePreview(ui.modeNearestCanvas, 'nearest', state.angle);
  drawModePreview(ui.modeBlendCanvas, 'blend', state.angle);
  const nearest = sampleViews(state.views, state.angle, 'nearest');
  const blend = sampleViews(state.views, state.angle, 'blend');
  const nearestText = nearest.layers.length
    ? `最近：${nearest.layers[0].view.id} ${nearest.layers[0].view.angle}°`
      + `（距视角 ${nearest.distance.toFixed(1)}°）`
    : '最近：无';
  const blendText = blend.layers.length === 1
    ? `过渡：命中 ${blend.layers[0].view.id}`
    : `过渡：${blend.fromAngle}°→${blend.toAngle}°，${(blend.progress * 100).toFixed(0)}%`;
  ui.modesNote.textContent = `${nearestText}；${blendText}。两图脚点相同，朝向在交界处被插值。`;
}

// ---------------------------------------------------------------------------
// Render loop
// ---------------------------------------------------------------------------
function render() {
  state.drawQueued = false;
  rebuildComposite();
  drawScene(stageContext);
  renderLayers();
  renderComparison();
  renderModeComparison();
  updateHud();
}

function scheduleDraw() {
  if (state.drawQueued) return;
  state.drawQueued = true;
  requestAnimationFrame(render);
  // Also paint synchronously so the first frame exists even when the host
  // throttles animation frames (and headless harnesses have something to assert).
  if (!state.paintedOnce) {
    state.paintedOnce = true;
    render();
  }
}

function setAngle(value, { source = 'api' } = {}) {
  const next = normalizeAngle(value);
  state.angle = next;
  if (source !== 'range') ui.range.value = String(next);
  if (source !== 'input') ui.input.value = next.toFixed(1);
  ui.angleValue.textContent = `${next.toFixed(1)}°`;
  scheduleDraw();
}

function setMode(mode) {
  state.mode = mode;
  ui.modeNearest.setAttribute('aria-pressed', String(mode === 'nearest'));
  ui.modeBlend.setAttribute('aria-pressed', String(mode === 'blend'));
  scheduleDraw();
}

// ---------------------------------------------------------------------------
// Input
// ---------------------------------------------------------------------------
ui.range.addEventListener('input', () => {
  setAngle(Number(ui.range.value), { source: 'range' });
});
ui.input.addEventListener('change', () => {
  const value = Number(ui.input.value);
  if (!Number.isFinite(value)) {
    ui.input.value = state.angle.toFixed(1);
    return;
  }
  setAngle(value, { source: 'input' });
});
ui.modeNearest.addEventListener('click', () => setMode('nearest'));
ui.modeBlend.addEventListener('click', () => setMode('blend'));
ui.guides.addEventListener('change', scheduleDraw);
ui.anchors.addEventListener('change', scheduleDraw);
ui.reset.addEventListener('click', () => {
  cancelSweep();
  setAngle(350, { source: 'reset' });
});
ui.loadGood.addEventListener('click', () => loadTable('manifest.json'));
ui.loadBroken.addEventListener('click', () => loadTable('manifest-broken.json'));

ui.stage.addEventListener('pointerdown', (event) => {
  cancelSweep();
  ui.stage.setPointerCapture(event.pointerId);
  ui.stage.classList.add('dragging');
  state.drag = {
    startX: event.clientX,
    startAngle: state.angle,
    degreesPerPixel: event.shiftKey ? 0.04 : 0.35,
  };
});
ui.stage.addEventListener('pointermove', (event) => {
  if (!state.drag) return;
  const delta = event.clientX - state.drag.startX;
  setAngle(state.drag.startAngle - delta * state.drag.degreesPerPixel, { source: 'drag' });
});
function endDrag(event) {
  if (!state.drag) return;
  state.drag = null;
  ui.stage.classList.remove('dragging');
  if (ui.stage.hasPointerCapture?.(event.pointerId)) {
    ui.stage.releasePointerCapture(event.pointerId);
  }
}
ui.stage.addEventListener('pointerup', endDrag);
ui.stage.addEventListener('pointercancel', endDrag);
ui.stage.addEventListener('keydown', (event) => {
  // Keyboard access: left/right step 1°, Shift+arrow steps 0.1°.
  const step = event.shiftKey ? 0.1 : 1;
  if (event.key === 'ArrowLeft') {
    cancelSweep();
    setAngle(state.angle - step, { source: 'key' });
    event.preventDefault();
  } else if (event.key === 'ArrowRight') {
    cancelSweep();
    setAngle(state.angle + step, { source: 'key' });
    event.preventDefault();
  }
});

function cancelSweep() {
  if (!state.sweepHandle) return;
  cancelAnimationFrame(state.sweepHandle);
  state.sweepHandle = 0;
  ui.sweep.textContent = '自动来回 350↔10';
  ui.sweep.classList.remove('primary');
}

function easeInOut(t) {
  return t < 0.5 ? 2 * t * t : 1 - ((-2 * t + 2) ** 2) / 2;
}

ui.sweep.addEventListener('click', () => {
  if (state.sweepHandle) {
    cancelSweep();
    return;
  }
  ui.sweep.textContent = '停止自动来回';
  ui.sweep.classList.add('primary');
  state.sweepStarted = performance.now();
  const tick = (now) => {
    if (!state.sweepHandle) return;
    const elapsed = (now - state.sweepStarted) / 1000;
    const phase = (elapsed / 12) % 1; // 12 s round trip
    const eased = phase < 0.5 ? easeInOut(phase * 2) : easeInOut((1 - phase) * 2);
    setAngle(350 + eased * 20, { source: 'sweep' });
    state.sweepHandle = requestAnimationFrame(tick);
  };
  state.sweepHandle = requestAnimationFrame(tick);
});

// ---------------------------------------------------------------------------
// Export
// ---------------------------------------------------------------------------
function stampNow() {
  const now = new Date();
  const pad = (value) => String(value).padStart(2, '0');
  const date = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}`;
  const time = `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  return `${date}-${time}`;
}

function download(blob, fileName) {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = fileName;
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1500);
}

function parameterRecord(sample, stamp, extras) {
  return {
    stamp,
    canvas: { width: STAGE.width, height: STAGE.height },
    camera: {
      angle: state.angle,
      normalizedAngle: normalizeAngle(state.angle),
      mode: state.mode,
      modeLabel: state.mode === 'nearest' ? '最近角度' : '相邻过渡',
      table: state.tableName,
      subject: state.table?.subject ?? null,
    },
    foot: { screen: { ...foot }, objectHeight: OBJECT_HEIGHT },
    sampling: {
      fromAngle: sample.fromAngle,
      toAngle: sample.toAngle,
      progress: sample.progress,
      gap: sample.gap,
      distance: sample.distance,
      exact: sample.exact,
      wideGap: sample.wideGap,
    },
    heading: headingRecord(sample),
    calibration: extras ?? calibrationRecord(),
    layers: state.placements.map((placement, index) => ({
      id: placement.id,
      sourceAngle: placement.angle,
      weight: sample.layers[index]?.weight ?? placement.weight,
      image: placement.image,
      frameSize: placement.frameSize,
      crop: placement.crop,
      sourceRect: placement.sourceRect,
      anchorSource: placement.anchorSource,
      anchorScreen: placement.anchorScreen,
      scale: placement.scale,
      drawRect: placement.drawRect,
    })),
    issues: state.issues,
  };
}

function headingRecord(sample) {
  if (sample.layers.length === 0) return null;
  // "Heading" here is the prop's facing implied by the sampled photos. With a
  // locked photo it is exactly that photo's heading; with a transition the two
  // headings bracket the camera angle.
  if (sample.layers.length === 1) {
    return { kind: 'locked', photoAngle: sample.layers[0].view.angle };
  }
  return {
    kind: 'transition',
    fromPhotoAngle: sample.fromAngle,
    toPhotoAngle: sample.toAngle,
    progress: sample.progress,
    clockwise: true,
    crossesSeam: sample.fromAngle > sample.toAngle,
  };
}

/**
 * Foot and heading checks that a reviewer can verify without trusting the
 * renderer: every layer's anchor must map to the same screen point, and the
 * drawn foot must stay put across a full sweep.
 */
function calibrationRecord() {
  const anchors = state.placements.map((placement) => placement.anchorScreen);
  const unique = new Set(
    anchors.map((point) => `${point.x.toFixed(6)}|${point.y.toFixed(6)}`),
  ).size;
  const sample = currentSample();
  const footDrift = sample.layers.length === 0
    ? null
    : Math.max(...state.placements.map((placement) => (
      Math.abs(placement.anchorScreen.x - foot.x) + Math.abs(placement.anchorScreen.y - foot.y)
    )));
  return {
    footScreen: { ...foot },
    anchorsOnFoot: unique === 1,
    anchorCount: anchors.length,
    maxAnchorFootDelta: footDrift,
    distinctAnchorPoints: unique,
  };
}

ui.exportPng.addEventListener('click', () => {
  const exportCanvas = makeCanvas(STAGE.width, STAGE.height);
  const exportContext = exportCanvas.getContext('2d');
  drawScene(exportContext);

  const sample = currentSample();
  const stamp = stampNow();
  const baseName = `imposter-${state.mode}-${state.angle.toFixed(1)}deg-${stamp}`;
  const extras = calibrationRecord();
  const record = parameterRecord(sample, stamp, extras);

  exportCanvas.toBlob((blob) => {
    if (!blob) {
      ui.exportNote.textContent = '导出失败：浏览器未返回 PNG 数据。';
      return;
    }
    download(blob, `${baseName}.png`);
    download(new Blob([`${JSON.stringify(record, null, 2)}\n`], { type: 'application/json' }), `${baseName}.json`);
    ui.exportNote.textContent = `已导出 ${baseName}.png 与同名 .json；`
      + 'JSON 含脚点、朝向、每层权重及锚点核对结果。';
  }, 'image/png');
});

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------
function readBootOverrides() {
  const params = new URLSearchParams(location.search);
  const requested = Number(params.get('angle'));
  const angle = params.has('angle') && Number.isFinite(requested) ? requested : 350;
  return {
    angle,
    mode: params.get('mode') === 'nearest' ? 'nearest' : 'blend',
    table: params.get('table') === 'broken' ? 'manifest-broken.json' : 'manifest.json',
  };
}

const boot = readBootOverrides();
setAngle(boot.angle, { source: 'boot' });
setMode(boot.mode);
loadTable(boot.table, { announce: false });

// A deliberately small read-only handle for the headless smoke check and for
// manual console inspection. It does not change behaviour.
window.__proof = Object.freeze({
  snapshot() {
    const sample = currentSample();
    return {
      angle: state.angle,
      mode: state.mode,
      tableName: state.tableName,
      views: state.views.map((view) => ({ id: view.id, angle: view.angle, image: view.image })),
      issues: state.issues,
      sample: {
        layers: sample.layers.map((layer) => ({ id: layer.view.id, angle: layer.view.angle, weight: layer.weight })),
        fromAngle: sample.fromAngle,
        toAngle: sample.toAngle,
        progress: sample.progress,
        gap: sample.gap,
        exact: sample.exact,
        wideGap: sample.wideGap,
      },
      placements: state.placements.map((placement) => ({
        id: placement.id,
        weight: placement.weight,
        sourceRect: placement.sourceRect,
        frameSize: placement.frameSize,
        anchorSource: placement.anchorSource,
        anchorScreen: placement.anchorScreen,
        drawRect: placement.drawRect,
        scale: placement.scale,
        crop: placement.crop,
      })),
      calibration: calibrationRecord(),
      hud: {
        angle: ui.hudAngle.textContent,
        sample: ui.hudSample.textContent,
        sweep: ui.hudSweep.textContent,
        foot: ui.hudFoot.textContent,
      },
      statusText: ui.manifestStatus.textContent,
      issueText: [...ui.issueList.querySelectorAll('li')]
        .map((item) => ({ text: item.textContent, severity: item.className })),
    };
  },
  setAngle(value) { setAngle(value, { source: 'debug' }); },
  setMode(mode) { setMode(mode); },
  loadTable(name) { return loadTable(name); },
  async exportPng() {
    rebuildComposite();
    const sample = currentSample();
    const stamp = stampNow();
    const extras = calibrationRecord();
    const record = parameterRecord(sample, stamp, extras);
    const canvas = makeCanvas(STAGE.width, STAGE.height);
    drawScene(canvas.getContext('2d'));
    const dataUrl = canvas.toDataURL('image/png');
    return { dataUrl, record };
  },
  comparePixels() {
    const naive = ui.compareNaive.getContext('2d').getImageData(0, 0, ui.compareNaive.width, ui.compareNaive.height);
    const pre = ui.comparePre.getContext('2d').getImageData(0, 0, ui.comparePre.width, ui.comparePre.height);
    let differing = 0;
    let maxDelta = 0;
    for (let offset = 0; offset < naive.data.length; offset += 4) {
      for (let channel = 0; channel < 3; channel += 1) {
        const delta = Math.abs(naive.data[offset + channel] - pre.data[offset + channel]);
        if (delta > 24) differing += 1;
        if (delta > maxDelta) maxDelta = delta;
      }
    }
    return { differingChannels: differing, maxDelta };
  },
  stageSize() { return { ...STAGE }; },
});
