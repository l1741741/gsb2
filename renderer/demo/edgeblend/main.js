// Edge-blend demo application. State always holds the last *valid* rig. A drag
// or typed edit that would produce an invalid quad is rejected whole: the
// previous rig keeps rendering and the status area names the offending
// projector. The attempted shape is drawn dashed in red so the operator can see
// what was refused.

import { createPreviewEngine } from '../src/edgeblend/preview.js';
import { analyzeCoverage } from '../src/edgeblend/coverage.js';
import { buildProjectorOutput } from '../src/edgeblend/outputs.js';
import { validateRig } from '../src/edgeblend/rig.js';
import { pointInConvexQuad } from '../src/edgeblend/geometry.js';
import {
  SAMPLE_RIG,
  generateSampleMural,
  generateGreyMural,
  generateGreyRampMural,
} from '../src/edgeblend/sample.js';
import { parseCalibration } from '../src/edgeblend/calibration.js';
import {
  buildExportBundle,
  recomposeFromExports,
  renderExportRecomposition,
} from '../src/edgeblend/export.js';
import { encodePng } from '../src/edgeblend/png.js';

const CORNER_NAMES = ['左上', '右上', '右下', '左下'];

const state = {
  rig: deepRig(SAMPLE_RIG),
  artwork: { ...SAMPLE_RIG.artwork },
  source: { ...generateSampleMural(), name: 'sample' },
  pattern: 'sample',
  mode: 'composite',
  sourceSha256: null,
  sourceRevision: 0,
  drag: null,
  invalidAttempt: null,
  lastRender: null,
  preview: null,
};

const canvas = document.querySelector('#wall');
const context = canvas.getContext('2d');
const offscreen = document.createElement('canvas');

function deepRig(rig) {
  return {
    wall: { units: 'mm', width: null, height: null },
    projectors: rig.projectors.map((projector) => ({
      name: projector.name,
      resolution: { ...projector.resolution },
      quad: projector.quad.map((corner) => ({ x: corner.x, y: corner.y })),
    })),
  };
}

function rigForValidation(rig) {
  return {
    wall: { units: 'mm', width: null, height: null },
    projectors: rig.projectors,
  };
}

function currentBounds() {
  const xs = [];
  const ys = [];
  for (const projector of state.rig.projectors) {
    for (const corner of projector.quad) {
      xs.push(corner.x);
      ys.push(corner.y);
    }
  }
  xs.push(state.artwork.x, state.artwork.x + state.artwork.width);
  ys.push(state.artwork.y, state.artwork.y + state.artwork.height);
  const margin = Math.max(30, Math.round((Math.max(...xs) - Math.min(...xs)) * 0.03));
  return {
    x: Math.min(...xs) - margin,
    y: Math.min(...ys) - margin,
    width: Math.max(...xs) - Math.min(...xs) + margin * 2,
    height: Math.max(...ys) - Math.min(...ys) + margin * 2,
  };
}

// The measured wall region: artwork plus projector footfall, without the
// display margin. Gap detection uses this so the decorative margin around the
// preview never reads as "uncovered wall".
function wallRegionBounds() {
  const xs = [state.artwork.x, state.artwork.x + state.artwork.width];
  const ys = [state.artwork.y, state.artwork.y + state.artwork.height];
  for (const projector of state.rig.projectors) {
    for (const corner of projector.quad) {
      xs.push(corner.x);
      ys.push(corner.y);
    }
  }
  return {
    x: Math.min(...xs),
    y: Math.min(...ys),
    width: Math.max(...xs) - Math.min(...xs),
    height: Math.max(...ys) - Math.min(...ys),
  };
}

// ---- Rendering -------------------------------------------------------------

function render() {
  // While dragging, the wall bounds stay frozen so the pointer-to-wall mapping
  // cannot shift under the cursor as a quad stretches the view.
  const bounds = state.drag?.bounds ?? currentBounds();
  const cssWidth = Math.max(320, Math.round(canvas.parentElement.clientWidth || 900));
  const pixelWidth = Math.min(1100, cssWidth);
  const pixelHeight = Math.max(160, Math.round(pixelWidth * bounds.height / bounds.width));
  canvas.width = pixelWidth;
  canvas.height = pixelHeight;

  // Reuse the previous raster when nothing that affects pixels changed; an
  // invalid drag frame keeps the last good rig, so re-rendering would only
  // redraw the same image.
  const cacheKey = JSON.stringify({
    rig: state.rig.projectors,
    artwork: state.artwork,
    source: state.sourceRevision,
    mode: state.mode,
    bounds,
    size: [pixelWidth, pixelHeight],
  });
  let preview;
  if (state.renderCache?.key === cacheKey) {
    preview = state.renderCache.preview;
  } else {
    preview = null;
    try {
      const engine = createPreviewEngine({
        rig: state.rig,
        artwork: state.artwork,
        source: state.source,
        bounds,
      });
      preview = engine.render(pixelWidth, pixelHeight, state.mode);
    } catch (error) {
      preview = null;
      console.error(error);
    }
    state.renderCache = { key: cacheKey, preview };
  }
  state.preview = preview;

  if (preview) {
    const image = new ImageData(preview.pixels, preview.width, preview.height);
    offscreen.width = preview.width;
    offscreen.height = preview.height;
    offscreen.getContext('2d').putImageData(image, 0, 0);
    context.drawImage(offscreen, 0, 0, canvas.width, canvas.height);
  } else {
    context.fillStyle = '#0a0e12';
    context.fillRect(0, 0, canvas.width, canvas.height);
  }

  const toCanvas = (x, y) => ({
    x: (x - bounds.x) * (canvas.width / bounds.width),
    y: (y - bounds.y) * (canvas.height / bounds.height),
  });
  drawOverlays(toCanvas, preview);
  updateThumbnails();
  updateStatus();
  updateCoveragePanel(preview);
  updateBrightnessPanel(preview);
  state.lastRender = { bounds, toCanvas };
}

function drawOverlays(toCanvas, preview) {
  if (preview) {
    const coverage = analyzeCoverage(rigForValidation(state.rig), wallRegionBounds());
    // Paint the uncovered cells themselves: a bounding box would overstate the
    // gap when its shape wraps around the projector silhouette.
    const grid = coverage.gapGrid;
    context.fillStyle = 'rgba(255, 64, 64, 0.30)';
    for (const gap of coverage.gaps) paintGapCells(grid, gap, toCanvas);
    context.strokeStyle = 'rgba(185, 140, 255, 0.95)';
    context.setLineDash([7, 4]);
    context.lineWidth = 2;
    for (const piece of [...coverage.seamPieces.a, ...coverage.seamPieces.b]) {
      const a = toCanvas(piece.a.x, piece.a.y);
      const b = toCanvas(piece.b.x, piece.b.y);
      context.beginPath();
      context.moveTo(a.x, a.y);
      context.lineTo(b.x, b.y);
      context.stroke();
    }
    context.setLineDash([]);
  }

  for (const projector of state.rig.projectors) {
    const color = projector.name === 'A' ? '#58c1ff' : '#ffbe5c';
    drawQuad(projector.quad, color, toCanvas, 2);
    const anchor = toCanvas(projector.quad[0].x, projector.quad[0].y);
    context.fillStyle = color;
    context.font = '600 12px ui-sans-serif, system-ui';
    context.textBaseline = 'middle';
    context.fillText(`投影机 ${projector.name}`, anchor.x + 8, anchor.y + 12);
    projector.quad.forEach((corner, index) => {
      const p = toCanvas(corner.x, corner.y);
      const active = state.drag && state.drag.projector === projector.name && state.drag.index === index;
      context.beginPath();
      context.arc(p.x, p.y, active ? 8 : 6, 0, Math.PI * 2);
      context.fillStyle = active ? '#ffffff' : color;
      context.fill();
      context.strokeStyle = '#0a0e12';
      context.lineWidth = 1.5;
      context.stroke();
    });
  }

  if (state.invalidAttempt?.quad) {
    const attempt = state.invalidAttempt;
    drawQuad(attempt.quad, '#ff6d6d', toCanvas, 2, true);
    const anchor = toCanvas(attempt.quad[0].x, attempt.quad[0].y);
    context.fillStyle = '#ff6d6d';
    context.font = '600 12px ui-sans-serif, system-ui';
    context.fillText(`${attempt.projector} 无效`, anchor.x + 8, anchor.y - 8);
  }
}

function paintGapCells(grid, gap, toCanvas) {
  // Walk the grid and paint cells whose connected component matches this gap's
  // bounding box. Cheap and exact enough for the overlay.
  const { bounds, cols, rows, cellW, cellH, cells } = grid;
  const minC = Math.floor((gap.x - bounds.x) / cellW);
  const maxC = Math.ceil((gap.x + gap.width - bounds.x) / cellW) - 1;
  const minR = Math.floor((gap.y - bounds.y) / cellH);
  const maxR = Math.ceil((gap.y + gap.height - bounds.y) / cellH) - 1;
  let painted = 0;
  for (let r = Math.max(0, minR); r <= Math.min(rows - 1, maxR); r += 1) {
    for (let c = Math.max(0, minC); c <= Math.min(cols - 1, maxC); c += 1) {
      if (cells[r * cols + c]) continue;
      const x = bounds.x + c * cellW;
      const y = bounds.y + r * cellH;
      const p0 = toCanvas(x, y);
      const p1 = toCanvas(x + cellW, y + cellH);
      context.fillRect(p0.x, p0.y, Math.max(1, p1.x - p0.x) + 0.5, Math.max(1, p1.y - p0.y) + 0.5);
      painted += 1;
    }
  }
  return painted;
}

// What each projector will actually receive: the wallpaper with its share of
// the light in the overlap and full brightness elsewhere. Skipped mid-drag so
// pointer frames stay cheap; pointerup re-renders.
function updateThumbnails() {
  if (state.drag) return;
  const [a, b] = state.rig.projectors;
  for (const projector of [a, b]) {
    const canvasThumb = document.querySelector(projector.name === 'A' ? '#thumb-a' : '#thumb-b');
    if (!canvasThumb || typeof canvasThumb.getContext !== 'function') continue;
    const other = projector.name === 'A' ? b.quad : a.quad;
    const width = 480;
    const height = Math.max(1, Math.round(width * projector.resolution.height / projector.resolution.width));
    const output = buildProjectorOutput({
      projector,
      otherQuad: other,
      artwork: state.artwork,
      source: state.source,
      width,
      height,
    });
    canvasThumb.width = output.width;
    canvasThumb.height = output.height;
    const thumbContext = canvasThumb.getContext('2d');
    thumbContext.putImageData(new ImageData(output.data, output.width, output.height), 0, 0);
  }
}

function drawQuad(quad, color, toCanvas, lineWidth, dashed = false) {
  context.strokeStyle = color;
  context.lineWidth = lineWidth;
  if (dashed) context.setLineDash([5, 4]);
  context.beginPath();
  quad.forEach((corner, index) => {
    const p = toCanvas(corner.x, corner.y);
    if (index === 0) context.moveTo(p.x, p.y);
    else context.lineTo(p.x, p.y);
  });
  context.closePath();
  context.stroke();
  if (dashed) context.setLineDash([]);
}

// ---- Status and readouts ---------------------------------------------------

function updateStatus() {
  const node = document.querySelector('#validation-status');
  if (state.invalidAttempt) {
    node.className = 'status bad';
    node.textContent = `${state.invalidAttempt.message}。已保留上一次可用结果。`;
  } else {
    node.className = 'status ok';
    node.textContent = '两台投影机设置有效，预览反映当前四角。';
  }
}

function updateCoveragePanel(preview) {
  const node = document.querySelector('#coverage-note');
  if (!preview) {
    node.textContent = '暂无预览。';
    return;
  }
  const coverage = analyzeCoverage(rigForValidation(state.rig), wallRegionBounds());
  const total = coverage.coveredArea;
  const overlapPct = total > 0 ? (coverage.overlapArea / total) * 100 : 0;
  node.innerHTML = `双机覆盖 ${(total / 1e6).toFixed(2)} m²，其中重叠 ${(coverage.overlapArea / 1e6).toFixed(2)} m²（${overlapPct.toFixed(1)}%）。`
    + (coverage.gaps.length > 0
      ? `<span class="warn"> 墙面有 ${coverage.gaps.length} 段完全未被覆盖，共 ${(coverage.gaps.reduce((sum, gap) => sum + gap.area, 0) / 1e6).toFixed(2)} m²（图中红色网格）。</span>`
      : ' 墙面边界内没有未覆盖区域。');
}

function updateBrightnessPanel(preview) {
  const tbody = document.querySelector('#brightness').querySelector('tbody');
  const note = document.querySelector('#brightness-note');
  if (!preview) {
    tbody.innerHTML = '<tr><td colspan="4" class="hint">暂无数据。</td></tr>';
    return;
  }
  const coverage = analyzeCoverage(rigForValidation(state.rig), wallRegionBounds());
  const [a, b] = state.rig.projectors;
  const seamSegments = [
    ...coverage.seamPieces.a.map((piece) => [piece.a, piece.b]),
    ...coverage.seamPieces.b.map((piece) => [piece.a, piece.b]),
  ];
  const regions = { '仅 A': [], '仅 B': [], '重叠内部': [], '重叠边缘': [] };
  const steps = 40;
  const bounds = coverage.bounds;
  const edgeWidth = Math.max(6, Math.sqrt(bounds.width * bounds.height) * 0.02);
  for (let j = 0; j < steps; j += 1) {
    const wy = bounds.y + ((j + 0.5) / steps) * bounds.height;
    for (let i = 0; i < steps; i += 1) {
      const wx = bounds.x + ((i + 0.5) / steps) * bounds.width;
      const inA = pointInConvexQuad({ x: wx, y: wy }, a.quad);
      const inB = pointInConvexQuad({ x: wx, y: wy }, b.quad);
      if (!inA && !inB) continue;
      const px = Math.min(preview.width - 1, Math.floor((wx - bounds.x) * preview.scaleX));
      const py = Math.min(preview.height - 1, Math.floor((wy - bounds.y) * preview.scaleY));
      const index = (py * preview.width + px) * 4;
      const lum = 0.2126 * preview.pixels[index] + 0.7152 * preview.pixels[index + 1] + 0.0722 * preview.pixels[index + 2];
      if (inA && inB) {
        const distance = minDistanceToSegments({ x: wx, y: wy }, seamSegments);
        (distance < edgeWidth ? regions['重叠边缘'] : regions['重叠内部']).push(lum);
      } else {
        (inA ? regions['仅 A'] : regions['仅 B']).push(lum);
      }
    }
  }
  tbody.innerHTML = Object.entries(regions).map(([name, values]) => {
    if (values.length === 0) return `<tr><td>${name}</td><td colspan="3" class="hint">无采样</td></tr>`;
    const mean = values.reduce((sum, v) => sum + v, 0) / values.length;
    const min = Math.min(...values);
    const max = Math.max(...values);
    const spread = max - min;
    return `<tr><td>${name}</td><td>${mean.toFixed(1)}</td><td>${min.toFixed(0)}–${max.toFixed(0)}${spread > 10 ? ' <span class="warn">差异偏大</span>' : ''}</td><td>${values.length}</td></tr>`;
  }).join('');
  note.textContent = state.pattern === 'sample'
    ? '样例壁画含灰条与棋盘；切到「纯灰」或「灰梯」可直接检查重叠内部、边缘和单机区是否连续。'
    : '均匀测试图下，四个区域的平均值应接近，重叠处不应亮一截。';
}

function minDistanceToSegments(point, segments) {
  let best = Infinity;
  for (const [a, b] of segments) {
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const len2 = dx * dx + dy * dy;
    let t = len2 === 0 ? 0 : ((point.x - a.x) * dx + (point.y - a.y) * dy) / len2;
    t = Math.min(1, Math.max(0, t));
    best = Math.min(best, Math.hypot(point.x - (a.x + dx * t), point.y - (a.y + dy * t)));
  }
  return best;
}

// ---- Edits -----------------------------------------------------------------

// Applies `mutator` to a copy of the current valid rig. Returns true when the
// candidate is valid and adopted; otherwise records the attempt for the overlay
// and leaves state.rig untouched.
function attemptEdit(mutator, { projector = null, quad = null } = {}) {
  const candidate = deepRig(state.rig);
  mutator(candidate);
  const check = validateRig(rigForValidation(candidate));
  if (!check.ok) {
    const naming = check.errors.map((error) => error.message).join('；');
    state.invalidAttempt = {
      projector: projector ?? check.errors[0]?.projector ?? '?',
      quad: quad ?? candidate.projectors.find((p) => p.name === check.errors[0]?.projector)?.quad ?? null,
      message: naming,
    };
    render();
    return false;
  }
  state.rig = candidate;
  state.invalidAttempt = null;
  state.exportBundle = null;
  document.querySelector('#export-files').innerHTML = '';
  const verify = document.querySelector('#verify-status');
  verify.className = 'status info';
  verify.textContent = '设置已改变，导出后重新校验。';
  render();
  return true;
}

// ---- Canvas drag -----------------------------------------------------------

function canvasToWall(event) {
  const bounds = state.drag?.bounds ?? state.lastRender?.bounds ?? currentBounds();
  const rect = canvas.getBoundingClientRect();
  const px = ((event.clientX - rect.left) / rect.width) * canvas.width;
  const py = ((event.clientY - rect.top) / rect.height) * canvas.height;
  return { x: bounds.x + (px / canvas.width) * bounds.width, y: bounds.y + (py / canvas.height) * bounds.height };
}

function hitCorner(wallPoint) {
  const bounds = state.lastRender?.bounds ?? currentBounds();
  const tolerance = Math.max(14, bounds.width / 70);
  let best = null;
  for (const projector of state.rig.projectors) {
    projector.quad.forEach((corner, index) => {
      const distance = Math.hypot(corner.x - wallPoint.x, corner.y - wallPoint.y);
      if (distance < tolerance && (!best || distance < best.distance)) {
        best = { projector: projector.name, index, distance };
      }
    });
  }
  return best;
}

canvas.addEventListener('pointerdown', (event) => {
  const hit = hitCorner(canvasToWall(event));
  if (!hit) return;
  const projector = state.rig.projectors.find((p) => p.name === hit.projector);
  state.drag = {
    ...hit,
    start: canvasToWall(event),
    bounds: state.lastRender?.bounds ?? currentBounds(),
    originalQuad: projector.quad.map((corner) => ({ ...corner })),
  };
  canvas.setPointerCapture(event.pointerId);
  canvas.style.cursor = 'grabbing';
  render();
});

canvas.addEventListener('pointermove', (event) => {
  const wallPoint = canvasToWall(event);
  if (!state.drag) {
    canvas.style.cursor = hitCorner(wallPoint) ? 'grab' : 'default';
    return;
  }
  const dx = wallPoint.x - state.drag.start.x;
  const dy = wallPoint.y - state.drag.start.y;
  const base = state.drag.originalQuad[state.drag.index];
  const moved = { x: Math.round(base.x + dx), y: Math.round(base.y + dy) };
  // Anchor every drag frame to the quad the drag started from, and only commit
  // valid intermediate states, so an overshoot into an invalid shape does not
  // reset the drag origin.
  const candidateQuad = state.drag.originalQuad.map((corner, index) => (index === state.drag.index ? moved : corner));
  const accepted = attemptEdit((candidate) => {
    const projector = candidate.projectors.find((p) => p.name === state.drag.projector);
    projector.quad = candidateQuad.map((corner) => ({ ...corner }));
  }, { projector: state.drag.projector, quad: candidateQuad });
  if (accepted) {
    state.drag.originalQuad = candidateQuad.map((corner) => ({ ...corner }));
    state.drag.start = wallPoint;
  }
});

canvas.addEventListener('pointerup', (event) => {
  if (!state.drag) return;
  state.drag = null;
  canvas.style.cursor = 'grab';
  if (canvas.hasPointerCapture?.(event.pointerId)) canvas.releasePointerCapture(event.pointerId);
  // Keep the invalid attempt visible until the next successful edit; a named
  // last-good result stays on screen.
  syncInputs();
  render();
});

canvas.addEventListener('pointercancel', () => {
  state.drag = null;
  canvas.style.cursor = 'default';
});

// ---- Form inputs -----------------------------------------------------------

function buildProjectorPanels() {
  const host = document.querySelector('#projector-panels');
  host.innerHTML = '';
  state.rig.projectors.forEach((projector, projectorIndex) => {
    const section = document.createElement('div');
    section.className = 'proj';
    const color = projector.name === 'A' ? 'var(--a)' : 'var(--b)';
    section.innerHTML = `
      <h3><span class="dot" style="background:${color}"></span>投影机 ${projector.name}</h3>
      <div class="row">
        <label>输出分辨率</label>
        <input type="number" min="64" max="16384" step="1" data-role="res-w" data-proj="${projectorIndex}">
        <span class="hint">×</span>
        <input type="number" min="64" max="16384" step="1" data-role="res-h" data-proj="${projectorIndex}">
        <span class="hint">px</span>
      </div>
      <div class="row"><label>实测四角（mm，顺序：左上 / 右上 / 右下 / 左下）</label></div>
      <div class="corner-grid">
        ${[0, 1, 2, 3].map((cornerIndex) => `
          <label><span class="tag">${CORNER_NAMES[cornerIndex]}</span>
            <input class="mm" type="number" step="1" data-role="corner-x" data-proj="${projectorIndex}" data-corner="${cornerIndex}">
            <input class="mm" type="number" step="1" data-role="corner-y" data-proj="${projectorIndex}" data-corner="${cornerIndex}">
          </label>
        `).join('')}
      </div>
    `;
    host.appendChild(section);
  });
  syncInputs();
}

function syncInputs() {
  document.querySelectorAll('[data-role="corner-x"]').forEach((input) => {
    input.value = Math.round(state.rig.projectors[Number(input.dataset.proj)].quad[Number(input.dataset.corner)].x);
  });
  document.querySelectorAll('[data-role="corner-y"]').forEach((input) => {
    input.value = Math.round(state.rig.projectors[Number(input.dataset.proj)].quad[Number(input.dataset.corner)].y);
  });
  document.querySelectorAll('[data-role="res-w"]').forEach((input) => {
    input.value = state.rig.projectors[Number(input.dataset.proj)].resolution.width;
  });
  document.querySelectorAll('[data-role="res-h"]').forEach((input) => {
    input.value = state.rig.projectors[Number(input.dataset.proj)].resolution.height;
  });
  document.querySelector('#art-x').value = state.artwork.x;
  document.querySelector('#art-y').value = state.artwork.y;
  document.querySelector('#art-w').value = state.artwork.width;
  document.querySelector('#art-h').value = state.artwork.height;
}

document.querySelector('#projector-panels').addEventListener('change', (event) => {
  const input = event.target;
  if (!input.dataset.role) return;
  const index = Number(input.dataset.proj);
  const value = Number(input.value);
  if (!Number.isFinite(value)) {
    syncInputs();
    return;
  }
  const ok = attemptEdit((candidate) => {
    const projector = candidate.projectors[index];
    if (input.dataset.role === 'res-w') projector.resolution.width = Math.round(value);
    if (input.dataset.role === 'res-h') projector.resolution.height = Math.round(value);
    if (input.dataset.role === 'corner-x') projector.quad[Number(input.dataset.corner)].x = value;
    if (input.dataset.role === 'corner-y') projector.quad[Number(input.dataset.corner)].y = value;
  });
  if (!ok) syncInputs();
});

document.querySelector('#art-x').addEventListener('change', updateArtwork);
document.querySelector('#art-y').addEventListener('change', updateArtwork);
document.querySelector('#art-w').addEventListener('change', updateArtwork);
document.querySelector('#art-h').addEventListener('change', updateArtwork);

function updateArtwork() {
  const x = Number(document.querySelector('#art-x').value);
  const y = Number(document.querySelector('#art-y').value);
  const width = Number(document.querySelector('#art-w').value);
  const height = Number(document.querySelector('#art-h').value);
  if (![x, y, width, height].every(Number.isFinite) || width <= 0 || height <= 0) {
    syncInputs();
    return;
  }
  state.artwork = { x, y, width, height };
  state.exportBundle = null;
  render();
}

// ---- Modes, patterns, sample -----------------------------------------------

function setMode(mode) {
  state.mode = mode;
  for (const [id, value] of [['#mode-composite', 'composite'], ['#mode-a', 'a-only'], ['#mode-b', 'b-only']]) {
    document.querySelector(id).setAttribute('aria-pressed', String(value === mode));
  }
  render();
}

function setPattern(pattern) {
  state.pattern = pattern;
  if (pattern === 'sample') state.source = { ...generateSampleMural(), name: 'sample' };
  if (pattern === 'grey') state.source = { ...generateGreyMural(1024, 1024, 160), name: 'grey' };
  if (pattern === 'ramp') state.source = { ...generateGreyRampMural(), name: 'ramp' };
  state.sourceSha256 = null;
  state.sourceRevision += 1;
  document.querySelector('#mural-info').textContent = {
    sample: '使用内置样例壁画（棋盘 + 灰条 + 斜线），2400 × 1200。',
    grey: '纯灰测试图 1024 × 1024，灰度 160。',
    ramp: '灰梯测试图 1024 × 512，从左到右 0 → 255。',
  }[pattern] ?? '';
  document.querySelectorAll('[id^="pat-"]').forEach((button) => {
    button.setAttribute('aria-pressed', String(button.id === `pat-${pattern}`));
  });
  state.exportBundle = null;
  render();
}

document.querySelector('#reset-sample').addEventListener('click', () => {
  state.rig = deepRig(SAMPLE_RIG);
  state.artwork = { ...SAMPLE_RIG.artwork };
  state.invalidAttempt = null;
  buildProjectorPanels();
  setPattern('sample');
});

// ---- Export ----------------------------------------------------------------

async function doExport() {
  const button = document.querySelector('#export-btn');
  const status = document.querySelector('#export-status');
  const filesHost = document.querySelector('#export-files');
  const verifyStatus = document.querySelector('#verify-status');
  const check = validateRig(rigForValidation(state.rig));
  if (!check.ok) {
    status.className = 'status bad';
    status.textContent = '设置无效，不能出图：' + check.errors.map((error) => error.message).join('；');
    return;
  }
  button.disabled = true;
  status.className = 'status info';
  status.textContent = '正在按各自分辨率生成两张 PNG…';
  try {
    if (!state.sourceSha256) {
      state.sourceSha256 = await fingerprintSource(state.source);
    }
    const bundle = await buildExportBundle({
      rig: rigForValidation(state.rig),
      artwork: state.artwork,
      source: { ...state.source, sha256: state.sourceSha256 },
      generatedAt: new Date().toISOString(),
    });
    filesHost.innerHTML = '';
    for (const file of bundle.files) {
      // Offer the projector PNG and its 8-bit blend mask side by side. The PNG
      // carries the fade already; the mask is a readable check of the weight.
      filesHost.appendChild(downloadLink(file.name, file.bytes, 'image/png',
        `${file.name} （${file.width} × ${file.height}）`));
      const maskPng = await encodePng(file.mask.width, file.mask.height, file.mask.data);
      filesHost.appendChild(downloadLink(file.maskName, maskPng, 'image/png',
        `${file.maskName} （融合权重，0 = 完全切掉）`));
    }
    const calibrationBytes = new TextEncoder().encode(`${JSON.stringify(bundle.calibration, null, 2)}\n`);
    filesHost.appendChild(downloadLink(bundle.calibrationFile, calibrationBytes, 'application/json',
      `${bundle.calibrationFile} （标定文件，可重开）`));

    const previewNow = state.preview;
    const verify = recomposeFromExports({
      outputs: bundle.outputs,
      rig: rigForValidation(state.rig),
      bounds: previewNow.bounds,
      preview: previewNow,
    });
    const ok = verify.consistent;
    verifyStatus.className = ok ? 'status ok' : 'status bad';
    verifyStatus.innerHTML = `按标定从两张导出图重新合成：${verify.comparedBlocks} 个墙面块，平均通道差 ${verify.mean.toFixed(2)}，p95 ${verify.p95.toFixed(1)}，最大 ${verify.maxDelta.toFixed(1)}。`
      + (verify.worst ? `<br>差异最大的墙面块：第 ${verify.worst.block.x + 1} 列 / 第 ${verify.worst.block.y + 1} 行（预览 ${verify.worst.preview.join(',')}，导出 ${verify.worst.fromExports.join(',')}）。` : '')
      + (ok ? '<br>墙面图案、重叠权重与预览一致。' : '<br><span class="warn">差异偏大，请检查重叠带与导出分辨率。</span>');

    const recomposition = renderExportRecomposition({
      outputs: bundle.outputs,
      rig: rigForValidation(state.rig),
      bounds: previewNow.bounds,
      width: previewNow.width,
      height: previewNow.height,
    });
    const recompoPng = await encodePng(recomposition.width, recomposition.height, recomposition.pixels);
    filesHost.appendChild(downloadLink('recomposition-from-exports.png', recompoPng, 'image/png',
      'recomposition-from-exports.png （由两张导出图按标定重新合成）'));

    status.className = 'status ok';
    status.textContent = `已生成 ${bundle.files.length} 张 PNG 与 1 份标定文件。`;
    state.exportBundle = bundle;
  } catch (error) {
    status.className = 'status bad';
    status.textContent = `出图失败：${error?.message ?? error}`;
  } finally {
    button.disabled = false;
  }
}

// SHA-256 of the source pixels when crypto.subtle is available; the
// calibration records it so a later run can tell whether the wallpaper matches.
async function fingerprintSource(source) {
  try {
    if (typeof crypto !== 'undefined' && crypto.subtle) {
      const digest = await crypto.subtle.digest('SHA-256', source.data);
      return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
    }
  } catch {
    // fall through to a cheap fingerprint
  }
  let hash = 0;
  const step = Math.max(1, Math.floor(source.data.length / 8192));
  for (let i = 0; i < source.data.length; i += step) hash = (hash * 31 + source.data[i]) & 0xffffffff;
  return `fnv:${(hash >>> 0).toString(16)}:${source.width}x${source.height}`;
}

function downloadLink(name, bytes, type, label) {
  const link = document.createElement('a');
  link.href = URL.createObjectURL(new Blob([bytes], { type }));
  link.download = name;
  link.textContent = label;
  return link;
}

// ---- Calibration reload ----------------------------------------------------

async function loadCalibrationFile(file) {
  const status = document.querySelector('#validation-status');
  const text = await file.text();
  const result = parseCalibration(text);
  if (!result.ok) {
    status.className = 'status bad';
    status.textContent = `标定文件打不开：${result.error}`;
    return;
  }
  state.rig = deepRig(result.rig);
  state.artwork = { ...result.artwork };
  state.invalidAttempt = null;
  buildProjectorPanels();
  render();
  const expected = result.calibration.source;
  status.className = 'status ok';
  status.textContent = expected?.sha256
    ? `标定文件已载入，四角与分辨率已恢复。该标定对应 ${expected.width} × ${expected.height} 的壁画（sha256 ${expected.sha256.slice(0, 12)}…），请载入同一张图再出图。`
    : '标定文件已载入，四角与分辨率已恢复。载入同一张壁画即可按此设置出图。';
}

// ---- Wallpaper file --------------------------------------------------------

async function loadWallpaper(file) {
  const bitmap = await createImageBitmap(file);
  const host = document.createElement('canvas');
  host.width = bitmap.width;
  host.height = bitmap.height;
  const ctx = host.getContext('2d');
  ctx.drawImage(bitmap, 0, 0);
  const imageData = ctx.getImageData(0, 0, bitmap.width, bitmap.height);
  state.source = { width: bitmap.width, height: bitmap.height, data: imageData.data, name: file.name };
  state.sourceSha256 = null;
  state.sourceRevision += 1;
  state.pattern = 'custom';
  document.querySelector('#mural-info').textContent = `${file.name}（${bitmap.width} × ${bitmap.height}）`;
  document.querySelectorAll('[id^="pat-"]').forEach((button) => button.setAttribute('aria-pressed', 'false'));
  state.exportBundle = null;
  render();
}

// ---- Wiring ----------------------------------------------------------------

document.querySelector('#mode-composite').addEventListener('click', () => setMode('composite'));
document.querySelector('#mode-a').addEventListener('click', () => setMode('a-only'));
document.querySelector('#mode-b').addEventListener('click', () => setMode('b-only'));
document.querySelector('#pat-sample').addEventListener('click', () => setPattern('sample'));
document.querySelector('#pat-grey').addEventListener('click', () => setPattern('grey'));
document.querySelector('#pat-ramp').addEventListener('click', () => setPattern('ramp'));
document.querySelector('#export-btn').addEventListener('click', doExport);
document.querySelector('#load-calibration-btn').addEventListener('click', () => {
  document.querySelector('#calibration-file').click();
});
document.querySelector('#calibration-file').addEventListener('change', (event) => {
  const [file] = event.target.files ?? [];
  if (file) loadCalibrationFile(file);
  event.target.value = '';
});
document.querySelector('#mural-file').addEventListener('change', (event) => {
  const [file] = event.target.files ?? [];
  if (file) loadWallpaper(file);
  event.target.value = '';
});

window.addEventListener('resize', render);

buildProjectorPanels();
setPattern('sample');
setMode('composite');
