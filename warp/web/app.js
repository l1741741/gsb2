// 海报弯曲校正工具 · 浏览器端应用（纯 ES module，无第三方依赖）。
// 核心算法全部来自 ../src，与 Node CLI / 测试共用同一套实现。
import {
  createProject, parseProject, serializeProject, serializeMesh, DEFAULT_SETTINGS,
} from '../src/project.js';
import {
  createGuide, defaultTargetFor, validateGuides, guideCanonicalSegment,
} from '../src/guides.js';
import { runPipeline } from '../src/pipeline.js';
import { cropFrameInSource } from '../src/warp.js';
import { distancePointToSegment, polylineLength } from '../src/geometry.js';

const $ = (id) => document.getElementById(id);

const els = {
  btnOpen: $('btn-open'),
  btnOpenProject: $('btn-open-project'),
  sampleSelect: $('sample-select'),
  filePng: $('file-png'),
  fileProject: $('file-project'),
  btnSolve: $('btn-solve'),
  btnExportCorrected: $('btn-export-corrected'),
  btnExportMask: $('btn-export-mask'),
  btnExportProject: $('btn-export-project'),
  cropMode: $('crop-mode'),
  guideSubdiv: $('guide-subdiv'),
  smoothness: $('smoothness'),
  smoothValue: $('smooth-value'),
  status: $('status'),
  banner: $('banner'),
  inputCanvas: $('input-canvas'),
  outputCanvas: $('output-canvas'),
  inputHint: $('input-hint'),
  outputHint: $('output-hint'),
  coordReadout: $('coord-readout'),
  guideList: $('guide-list'),
  guideCount: $('guide-count'),
  diagnostics: $('diagnostics'),
  toggleGuides: $('toggle-guides'),
  toggleMesh: $('toggle-mesh'),
  toggleCropFrame: $('toggle-crop-frame'),
  toggleTargetGrid: $('toggle-target-grid'),
  toggleMaskOverlay: $('toggle-mask-overlay'),
  inputWrap: $('input-wrap'),
};

const state = {
  source: null,        // ImageBuffer { width, height, data: Uint8ClampedArray(RGBA) }
  sourceCanvas: null,  // 离屏 canvas（源图，用于重绘与导出内嵌）
  project: createProject(),
  pipeline: null,      // runPipeline 结果
  mesh: null,
  tool: 'select',      // 'select' | 'h' | 'v'
  drawing: null,       // 正在绘制的折线 { orientation, points: [{x,y}] }
  selectedId: null,
  pendingProject: null,
  solveTimer: null,
};

const TOOL_COLORS = { h: '#ff5d5d', v: '#22d3ee' };

// ---------- 通用工具 ----------

function setStatus(message, kind = '') {
  els.status.textContent = message;
  els.status.className = `status${kind ? ` ${kind}` : ''}`;
}
function showBanner(message) {
  els.banner.textContent = message;
  els.banner.classList.remove('hidden');
}
function hideBanner() {
  els.banner.classList.add('hidden');
}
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
function canvasToBlob(canvas) {
  return new Promise((resolve) => canvas.toBlob((blob) => resolve(blob), 'image/png'));
}

async function bitmapToImageBuffer(bitmap) {
  const canvas = document.createElement('canvas');
  canvas.width = bitmap.width;
  canvas.height = bitmap.height;
  const ctx = canvas.getContext('2d');
  ctx.drawImage(bitmap, 0, 0);
  const imageData = ctx.getImageData(0, 0, canvas.width, canvas.height);
  return {
    canvas,
    buffer: { width: canvas.width, height: canvas.height, data: imageData.data },
  };
}

async function fileToImageBuffer(file) {
  const bitmap = await createImageBitmap(file);
  return bitmapToImageBuffer(bitmap);
}

async function dataUrlToImageBuffer(dataUrl) {
  const img = new Image();
  await new Promise((resolve, reject) => {
    img.onload = resolve;
    img.onerror = () => reject(new Error('内嵌图片解码失败'));
    img.src = dataUrl;
  });
  return bitmapToImageBuffer(img);
}

function imageBufferToCanvas(buffer) {
  const canvas = document.createElement('canvas');
  canvas.width = buffer.width;
  canvas.height = buffer.height;
  const ctx = canvas.getContext('2d');
  ctx.putImageData(new ImageData(new Uint8ClampedArray(buffer.data), buffer.width, buffer.height), 0, 0);
  return canvas;
}

// ---------- 控件同步 ----------

function syncControlsFromProject() {
  els.cropMode.value = state.project.crop ?? 'none';
  els.guideSubdiv.value = String(state.project.settings.guideSubdiv ?? 5);
  els.smoothness.value = String(state.project.settings.smoothness ?? 0.06);
  els.smoothValue.textContent = Number(els.smoothness.value).toFixed(2);
}

function setTool(tool) {
  state.tool = tool;
  document.querySelectorAll('.btn.tool').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.tool === tool);
  });
  els.inputCanvas.style.cursor = tool === 'select' ? 'crosshair' : 'crosshair';
}

// ---------- 标注列表 ----------

function renderGuideList() {
  const guides = state.project.guides;
  els.guideCount.textContent = `${guides.length} 条`;
  if (guides.length === 0) {
    els.guideList.innerHTML = '<p class="muted small">尚未标注。选择「画横线/画竖线」后在左图拖拽绘制；每条线的原始坐标保存在工程 JSON 中。</p>';
    return;
  }
  els.guideList.innerHTML = '';
  for (const g of guides) {
    const item = document.createElement('div');
    item.className = `guide-item${state.selectedId === g.id ? ' selected' : ''}`;
    item.dataset.id = g.id;
    item.innerHTML = `
      <span class="guide-dot" style="background:${g.color}"></span>
      <span class="guide-badge ${g.orientation}">${g.orientation.toUpperCase()}</span>
      <label class="guide-target">目标
        <input type="number" min="0" max="1" step="0.01" value="${Number(g.target).toFixed(2)}" data-field="target" aria-label="${g.id} 目标位置">
      </label>
      <button class="icon-btn" data-act="reverse" title="反转绘制方向">反向</button>
      <button class="icon-btn danger" data-act="delete" title="删除该辅助线">删除</button>
    `;
    els.guideList.appendChild(item);
  }
}

els.guideList.addEventListener('click', (event) => {
  const item = event.target.closest('.guide-item');
  if (!item) return;
  const id = item.dataset.id;
  const actButton = event.target.closest('button[data-act]');
  if (actButton) {
    const guide = state.project.guides.find((g) => g.id === id);
    if (!guide) return;
    if (actButton.dataset.act === 'delete') {
      state.project.guides = state.project.guides.filter((g) => g.id !== id);
      if (state.selectedId === id) state.selectedId = null;
      invalidateAndSolve('已删除辅助线');
    } else if (actButton.dataset.act === 'reverse') {
      guide.points.reverse();
      state.selectedId = id;
      renderGuideList();
      drawInput();
      scheduleSolve();
    }
    return;
  }
  if (event.target.matches('input')) return;
  state.selectedId = id;
  renderGuideList();
  drawInput();
});

els.guideList.addEventListener('change', (event) => {
  const input = event.target.closest('input[data-field="target"]');
  if (!input) return;
  const item = event.target.closest('.guide-item');
  const guide = state.project.guides.find((g) => g.id === item.dataset.id);
  if (!guide) return;
  const value = Number.parseFloat(input.value);
  guide.target = Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : guide.target;
  input.value = guide.target.toFixed(2);
  invalidateAndSolve(`辅助线 ${guide.id} 目标位置已更新`);
});

function invalidateAndSolve(message) {
  state.project.mesh = null;
  state.pipeline = null;
  state.mesh = null;
  renderGuideList();
  drawInput();
  renderDiagnostics();
  setStatus(message || '参数已更新，重新求解…');
  scheduleSolve();
}

// ---------- 诊断面板 ----------

function renderDiagnostics() {
  const d = state.diagnostics;
  if (!d) {
    els.diagnostics.innerHTML = '<p class="muted small">求解后显示每条线的贴合残差、网格折叠数、覆盖比例与冲突判定。</p>';
    return;
  }
  const c = d.conflict;
  const bannerClass = c.ok ? 'ok' : 'error';
  const bannerTitle = c.ok ? '✔ 约束一致：横纵辅助线可同时拉直，网格无折叠' : '✖ 检测到约束冲突或折叠风险';
  let html = `<div class="diag-banner ${bannerClass}"><b>${bannerTitle}</b>`;
  if (!c.ok) {
    html += '<ul>' + c.errors.map((m) => `<li>${escapeHtml(m)}</li>`).join('') + '</ul>';
  } else if (c.warnings.length) {
    html += '<ul>' + c.warnings.map((m) => `<li>${escapeHtml(m)}</li>`).join('') + '</ul>';
  }
  html += '</div>';

  const cov = d.coverage;
  if (cov) {
    const t = (cov.trustedRatio * 100).toFixed(1);
    const i = (cov.interpolatedRatio * 100).toFixed(1);
    const inv = (cov.invalidRatio * 100).toFixed(1);
    html += `<div class="diag-stats">
      <span>输出 ${cov.width}×${cov.height}</span>
      <span>折叠单元 <b style="color:${d.mesh.foldCount ? '#ff5d5d' : '#69db7c'}">${d.mesh.foldCount}</b></span>
      <span>锚点 ${d.solver.anchorCount ?? '–'} · 交点 ${d.solver.crossingCount ?? '–'}</span>
    </div>
    <div class="coverage-bar" title="白=可信 琥珀=插值推测 灰=无效">
      <span class="cov-trusted" style="width:${t}%"></span>
      <span class="cov-interp" style="width:${i}%"></span>
      <span class="cov-invalid" style="width:${inv}%"></span>
    </div>
    <div class="diag-stats"><span>可信 ${t}%</span><span>推测 ${i}%</span><span>无效 ${inv}%</span></div>`;
  }

  html += `<table class="diag-table"><thead><tr><th>辅助线</th><th>方向</th><th>RMS(px)</th><th>最大(px)</th></tr></thead><tbody>`;
  for (const g of d.guides) {
    const bad = g.rms > d.conflict.thresholds.rmsWarn;
    html += `<tr><td>${escapeHtml(g.id)}</td><td>${g.orientation === 'h' ? '横' : '纵'}</td>
      <td style="color:${bad ? '#ffb020' : '#a9f0b5'}">${g.rms.toFixed(2)}</td>
      <td>${g.max.toFixed(1)}</td></tr>`;
  }
  html += '</tbody></table>';
  els.diagnostics.innerHTML = html;
}

function escapeHtml(text) {
  return String(text).replace(/[&<>"']/g, (ch) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]
  ));
}

// ---------- 左图：标注预览绘制 ----------

function drawInput() {
  const canvas = els.inputCanvas;
  if (!state.source || !state.sourceCanvas) return;
  const ctx = canvas.getContext('2d');
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(state.sourceCanvas, 0, 0);

  const lw = Math.max(2.2, state.source.width / 280);

  // 拟合网格（源坐标）
  if (els.toggleMesh.checked && state.mesh) {
    const m = state.mesh;
    ctx.strokeStyle = 'rgba(110, 255, 170, 0.55)';
    ctx.lineWidth = Math.max(1, lw * 0.32);
    ctx.beginPath();
    const stride = m.cols + 1;
    const node = (i, j) => ({ x: m.mx[j * stride + i], y: m.my[j * stride + i] });
    for (let j = 0; j <= m.rows; j++) {
      for (let i = 0; i < m.cols; i++) {
        const a = node(i, j); const b = node(i + 1, j);
        ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y);
      }
    }
    for (let i = 0; i <= m.cols; i++) {
      for (let j = 0; j < m.rows; j++) {
        const a = node(i, j); const b = node(i, j + 1);
        ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y);
      }
    }
    ctx.stroke();

    // 裁切框
    if (els.toggleCropFrame.checked && state.pipeline?.cropInfo?.cropRect) {
      const frame = cropFrameInSource(m, state.pipeline.cropInfo.cropRect);
      if (frame) {
        ctx.save();
        ctx.strokeStyle = '#ffd43b';
        ctx.lineWidth = Math.max(2, lw * 0.5);
        ctx.setLineDash([lw * 2, lw * 1.4]);
        ctx.beginPath();
        frame.forEach((p, i) => (i === 0 ? ctx.moveTo(p.x, p.y) : ctx.lineTo(p.x, p.y)));
        ctx.closePath();
        ctx.stroke();
        ctx.restore();
      }
    }
  }

  // 辅助线
  for (const g of state.project.guides) {
    drawPolyline(ctx, g.points, g.color, lw, state.selectedId === g.id);
    // 标签
    const first = g.points[0];
    if (first) {
      ctx.font = `600 ${Math.round(lw * 5.2)}px ui-sans-serif, system-ui, sans-serif`;
      const label = g.id;
      const w = ctx.measureText(label).width + lw * 2.4;
      const h = lw * 6.4;
      ctx.fillStyle = 'rgba(10, 18, 28, 0.78)';
      roundRect(ctx, first.x + lw, first.y - h / 2, w, h, lw * 1.2);
      ctx.fill();
      ctx.fillStyle = g.color;
      ctx.textBaseline = 'middle';
      ctx.fillText(label, first.x + lw * 2.2, first.y);
    }
  }

  // 正在绘制
  if (state.drawing && state.drawing.points.length > 0) {
    const color = TOOL_COLORS[state.drawing.orientation];
    drawPolyline(ctx, state.drawing.points, color, lw, false, true);
    const last = state.drawing.points.at(-1);
    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.arc(last.x, last.y, lw * 0.9, 0, Math.PI * 2);
    ctx.fill();
  }
}

function drawPolyline(ctx, points, color, lw, selected = false, drafting = false) {
  if (points.length < 1) return;
  ctx.save();
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';
  // 白色描边底，保证在任何图上可见
  ctx.strokeStyle = selected ? 'rgba(255,255,255,0.95)' : 'rgba(0,0,0,0.55)';
  ctx.lineWidth = (selected ? lw * 1.5 : lw * 1.25);
  ctx.beginPath();
  ctx.moveTo(points[0].x, points[0].y);
  for (let i = 1; i < points.length; i++) ctx.lineTo(points[i].x, points[i].y);
  if (drafting) ctx.setLineDash([lw * 1.6, lw * 1.2]);
  ctx.stroke();
  ctx.setLineDash([]);
  ctx.strokeStyle = color;
  ctx.lineWidth = lw * 0.62;
  ctx.beginPath();
  ctx.moveTo(points[0].x, points[0].y);
  for (let i = 1; i < points.length; i++) ctx.lineTo(points[i].x, points[i].y);
  ctx.stroke();
  // 端点
  for (const p of [points[0], points.at(-1)]) {
    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.arc(p.x, p.y, lw * 0.55, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = 'rgba(255,255,255,0.9)';
    ctx.lineWidth = Math.max(1, lw * 0.18);
    ctx.stroke();
  }
  ctx.restore();
}

function roundRect(ctx, x, y, w, h, r) {
  const radius = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.arcTo(x + w, y, x + w, y + h, radius);
  ctx.arcTo(x + w, y + h, x, y + h, radius);
  ctx.arcTo(x, y + h, x, y, radius);
  ctx.arcTo(x, y, x + w, y, radius);
  ctx.closePath();
}

// ---------- 右图：校正结果绘制 ----------

let maskCanvas = null;

function renderOutput() {
  const pipe = state.pipeline;
  const canvas = els.outputCanvas;
  if (!pipe) {
    canvas.width = 320;
    canvas.height = 200;
    return;
  }
  const { result, maskImage, cropInfo } = pipe;
  canvas.width = result.width;
  canvas.height = result.height;
  const ctx = canvas.getContext('2d');
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  ctx.putImageData(new ImageData(new Uint8ClampedArray(result.image.data), result.width, result.height), 0, 0);

  // 掩膜叠加
  if (els.toggleMaskOverlay.checked) {
    if (!maskCanvas || maskCanvas.width !== maskImage.width || maskCanvas.height !== maskImage.height) {
      maskCanvas = imageBufferToCanvas(maskImage);
    }
    ctx.save();
    ctx.globalAlpha = 0.42;
    ctx.drawImage(maskCanvas, 0, 0);
    ctx.restore();
  }

  const crop = cropInfo?.cropRect ?? null;
  const toX = (u) => (crop ? ((u - crop.u0) / (crop.u1 - crop.u0)) * result.width : u * result.width);
  const toY = (v) => (crop ? ((v - crop.v0) / (crop.v1 - crop.v0)) * result.height : v * result.height);
  const lw = Math.max(1.6, result.width / 320);

  // 均匀目标网格
  if (els.toggleTargetGrid.checked) {
    ctx.save();
    ctx.strokeStyle = 'rgba(255,255,255,0.16)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let k = 1; k < 10; k++) {
      const x = toX(k / 10);
      const y = toY(k / 10);
      ctx.moveTo(x, 0); ctx.lineTo(x, result.height);
      ctx.moveTo(0, y); ctx.lineTo(result.width, y);
    }
    ctx.stroke();
    ctx.restore();
  }

  // 同色目标辅助线（拉直后）
  for (const g of state.project.guides) {
    const seg = guideCanonicalSegment(g);
    const a = { x: toX(seg.a.u), y: toY(seg.a.v) };
    const b = { x: toX(seg.b.u), y: toY(seg.b.v) };
    ctx.save();
    ctx.lineCap = 'round';
    ctx.strokeStyle = 'rgba(0,0,0,0.55)';
    ctx.lineWidth = lw * 2.1;
    ctx.beginPath(); ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y); ctx.stroke();
    ctx.strokeStyle = g.color;
    ctx.lineWidth = lw;
    ctx.beginPath(); ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y); ctx.stroke();
    ctx.font = `700 ${Math.round(lw * 4.6)}px ui-sans-serif, system-ui, sans-serif`;
    const label = g.id;
    const w = ctx.measureText(label).width + lw * 2;
    const h = lw * 5.6;
    const lx = Math.min(a.x + lw, result.width - w - 2);
    const ly = clampNumber(a.y - h / 2, 2, result.height - h - 2);
    ctx.fillStyle = 'rgba(8,15,24,0.8)';
    roundRect(ctx, lx, ly, w, h, lw);
    ctx.fill();
    ctx.fillStyle = g.color;
    ctx.textBaseline = 'middle';
    ctx.fillText(label, lx + lw, ly + h / 2 + 0.5);
    ctx.restore();
  }
  els.outputHint.classList.add('hidden');
}

function clampNumber(v, min, max) {
  return Math.min(max, Math.max(min, v));
}

// ---------- 求解 ----------

function scheduleSolve() {
  clearTimeout(state.solveTimer);
  state.solveTimer = setTimeout(() => { solve(); }, 260);
}

async function solve() {
  if (!state.source) {
    setStatus('请先打开 PNG 或载入样例。');
    return;
  }
  setStatus('正在求解网格与校正渲染…', 'busy');
  await new Promise((resolve) => setTimeout(resolve, 40));
  try {
    state.project.settings = { ...DEFAULT_SETTINGS, ...state.project.settings };
    const pipe = runPipeline(state.project, state.source);
    state.pipeline = pipe;
    state.mesh = pipe.mesh;
    state.diagnostics = pipe.diagnostics;
    maskCanvas = null;
    renderOutput();
    drawInput();
    renderDiagnostics();
    renderGuideList();
    els.btnExportCorrected.disabled = false;
    els.btnExportMask.disabled = false;
    els.btnExportProject.disabled = false;
    const c = pipe.diagnostics.conflict;
    if (c.ok) {
      hideBanner();
      setStatus(`求解完成：${state.project.guides.length} 条辅助线，折叠单元 ${pipe.diagnostics.mesh.foldCount}，覆盖无效区 ${(pipe.diagnostics.coverage.invalidRatio * 100).toFixed(1)}%。可导出或继续调整。`, 'ok');
    } else {
      showBanner('检测到辅助线冲突 / 网格折叠，结果中相关区域已标记为无效：\n\n' + c.errors.join('\n'));
      setStatus(`求解完成但发现 ${c.errors.length} 个硬冲突，请查看诊断与红色报警。`, 'error');
    }
  } catch (error) {
    console.error(error);
    setStatus(`求解失败：${error.message}`, 'error');
    showBanner(`求解失败：${error.message}\n${error.stack ?? ''}`);
  }
}

// ---------- 文件载入 ----------

async function loadPngFile(file, { fresh = true } = {}) {
  try {
    const loaded = await fileToImageBuffer(file);
    state.source = loaded.buffer;
    state.sourceCanvas = loaded.canvas;
    if (fresh) {
      state.project = createProject({
        name: file.name.replace(/\.[^.]+$/, ''),
        sourcePath: file.name,
        width: loaded.buffer.width,
        height: loaded.buffer.height,
        outputWidth: loaded.buffer.width,
        outputHeight: loaded.buffer.height,
      });
      state.selectedId = null;
      state.pipeline = null;
      state.mesh = null;
      state.diagnostics = null;
      syncControlsFromProject();
      renderGuideList();
      renderDiagnostics();
      els.outputCanvas.width = 320;
      els.outputCanvas.height = 200;
      els.outputHint.classList.remove('hidden');
      els.btnExportCorrected.disabled = true;
      els.btnExportMask.disabled = true;
      els.btnExportProject.disabled = true;
    }
    els.inputCanvas.width = loaded.buffer.width;
    els.inputCanvas.height = loaded.buffer.height;
    els.inputHint.classList.add('hidden');
    drawInput();
    setStatus(`已载入 ${file.name}（${loaded.buffer.width}×${loaded.buffer.height}）。选择画线工具开始标注。`, 'ok');
  } catch (error) {
    console.error(error);
    setStatus(`图片载入失败：${error.message}`, 'error');
  }
}

async function loadSample(kind) {
  try {
    setStatus(`正在载入样例 ${kind} …`, 'busy');
    const base = `../samples/${kind}`;
    const response = await fetch(`${base}/project.json`);
    if (!response.ok) throw new Error(`样例工程缺失（HTTP ${response.status}），请先运行 npm run samples`);
    const project = parseProject(await response.json());
    const imageResponse = await fetch(`${base}/input.png`);
    if (!imageResponse.ok) throw new Error('样例图片缺失');
    const blob = await imageResponse.blob();
    const loaded = await bitmapToImageBuffer(await createImageBitmap(blob));
    state.source = loaded.buffer;
    state.sourceCanvas = loaded.canvas;
    state.project = project;
    state.selectedId = null;
    state.pipeline = null;
    state.mesh = null;
    state.diagnostics = null;
    syncControlsFromProject();
    renderGuideList();
    els.inputCanvas.width = loaded.buffer.width;
    els.inputCanvas.height = loaded.buffer.height;
    els.inputHint.classList.add('hidden');
    els.outputHint.classList.remove('hidden');
    drawInput();
    await solve();
  } catch (error) {
    console.error(error);
    setStatus(`样例载入失败：${error.message}`, 'error');
  }
}

async function openProjectFile(file) {
  try {
    const project = parseProject(JSON.parse(await file.text()));
    state.project = project;
    syncControlsFromProject();
    renderGuideList();
    if (project.source?.embedded) {
      const loaded = await dataUrlToImageBuffer(project.source.embedded);
      state.source = loaded.buffer;
      state.sourceCanvas = loaded.canvas;
      els.inputCanvas.width = loaded.buffer.width;
      els.inputCanvas.height = loaded.buffer.height;
      els.inputHint.classList.add('hidden');
      drawInput();
      await solve();
    } else {
      state.pendingProject = project;
      setStatus('工程未内嵌原图，请选择对应的源 PNG 文件…', 'busy');
      els.filePng.click();
    }
  } catch (error) {
    setStatus(`工程打开失败：${error.message}`, 'error');
  }
}

// ---------- 导出 ----------

async function exportCorrected() {
  if (!state.pipeline) return;
  const { result } = state.pipeline;
  const canvas = imageBufferToCanvas(result.image);
  const blob = await canvasToBlob(canvas);
  downloadBlob(blob, 'corrected.png');
  setStatus('已导出 corrected.png（无效像素 alpha=0）。', 'ok');
}

async function exportMask() {
  if (!state.pipeline) return;
  const { maskImage } = state.pipeline;
  const canvas = imageBufferToCanvas(maskImage);
  const blob = await canvasToBlob(canvas);
  downloadBlob(blob, 'valid-mask.png');
  setStatus('已导出 valid-mask.png（白=可信，琥珀=推测，黑=无效）。', 'ok');
}

function exportProject() {
  if (!state.mesh || !state.sourceCanvas) return;
  const project = {
    ...state.project,
    settings: { ...DEFAULT_SETTINGS, ...state.project.settings },
    mesh: serializeMesh(state.mesh),
    diagnostics: state.diagnostics,
    source: {
      ...state.project.source,
      embedded: state.sourceCanvas.toDataURL('image/png'),
    },
    exportedBy: 'warp-web',
  };
  const blob = new Blob([serializeProject(project)], { type: 'application/json' });
  const name = (state.project.name || 'warp-project').replace(/[^\w一-龥-]+/g, '-');
  downloadBlob(blob, `${name}.warp.json`);
  setStatus('已导出工程 JSON（含标注坐标、参数、求解网格与原图），可用「打开工程」或 CLI 复现。', 'ok');
}

// ---------- 指针绘制 ----------

function canvasPoint(event) {
  const canvas = els.inputCanvas;
  const rect = canvas.getBoundingClientRect();
  return {
    x: ((event.clientX - rect.left) / rect.width) * canvas.width,
    y: ((event.clientY - rect.top) / rect.height) * canvas.height,
  };
}

els.inputCanvas.addEventListener('pointerdown', (event) => {
  if (!state.source) return;
  const p = canvasPoint(event);
  if (state.tool === 'h' || state.tool === 'v') {
    event.preventDefault();
    els.inputCanvas.setPointerCapture(event.pointerId);
    state.drawing = { orientation: state.tool, points: [p] };
    drawInput();
  } else {
    // 选择模式：命中测试已有辅助线
    const hit = hitTestGuide(p);
    state.selectedId = hit ? hit.id : null;
    renderGuideList();
    drawInput();
  }
});

els.inputCanvas.addEventListener('pointermove', (event) => {
  const p = canvasPoint(event);
  els.coordReadout.textContent = `x: ${p.x.toFixed(1)}, y: ${p.y.toFixed(1)}（原图像素坐标）`;
  if (state.drawing) {
    const last = state.drawing.points.at(-1);
    if (Math.hypot(p.x - last.x, p.y - last.y) >= Math.max(1.5, state.source.width / 900)) {
      state.drawing.points.push(p);
      drawInput();
    }
  }
});

function finishDrawing(event) {
  if (!state.drawing) return;
  const drawing = state.drawing;
  state.drawing = null;
  try { els.inputCanvas.releasePointerCapture(event.pointerId); } catch { /* noop */ }
  if (drawing.points.length >= 2 && polylineLength(drawing.points) >= 8) {
    const target = defaultTargetFor(state.project.guides, drawing.orientation, drawing.points);
    const guide = createGuide(drawing.orientation, drawing.points, { target });
    state.project.guides.push(guide);
    state.selectedId = guide.id;
    state.project.mesh = null;
    renderGuideList();
    drawInput();
    const validation = validateGuides(state.project.guides, { width: state.source.width, height: state.source.height });
    const mine = validation.errors.filter((m) => m.includes(guide.id));
    if (mine.length) showBanner(`标注校验提示：\n${mine.join('\n')}`);
    scheduleSolve();
  } else {
    drawInput();
  }
}
els.inputCanvas.addEventListener('pointerup', finishDrawing);
els.inputCanvas.addEventListener('pointercancel', () => { state.drawing = null; drawInput(); });

function hitTestGuide(point) {
  const threshold = Math.max(8, state.source.width / 120);
  for (let i = state.project.guides.length - 1; i >= 0; i--) {
    const g = state.project.guides[i];
    for (let k = 0; k + 1 < g.points.length; k++) {
      const d = distancePointToSegment(
        point.x, point.y,
        g.points[k].x, g.points[k].y,
        g.points[k + 1].x, g.points[k + 1].y,
      );
      if (d <= threshold) return g;
    }
  }
  return null;
}

// ---------- 事件绑定 ----------

els.btnOpen.addEventListener('click', () => els.filePng.click());
els.btnOpenProject.addEventListener('click', () => els.fileProject.click());
els.filePng.addEventListener('change', async (event) => {
  const file = event.target.files?.[0];
  event.target.value = '';
  if (!file) return;
  if (state.pendingProject) {
    const project = state.pendingProject;
    state.pendingProject = null;
    const loaded = await fileToImageBuffer(file);
    state.source = loaded.buffer;
    state.sourceCanvas = loaded.canvas;
    project.source.path = file.name;
    project.source.width = loaded.buffer.width;
    project.source.height = loaded.buffer.height;
    project.source.embedded = null;
    if (!project.output?.width) project.output = { width: loaded.buffer.width, height: loaded.buffer.height };
    state.project = project;
    syncControlsFromProject();
    renderGuideList();
    els.inputCanvas.width = loaded.buffer.width;
    els.inputCanvas.height = loaded.buffer.height;
    els.inputHint.classList.add('hidden');
    drawInput();
    await solve();
  } else {
    await loadPngFile(file, { fresh: true });
  }
});
els.fileProject.addEventListener('change', (event) => {
  const file = event.target.files?.[0];
  event.target.value = '';
  if (file) openProjectFile(file);
});
els.sampleSelect.addEventListener('change', (event) => {
  const kind = event.target.value;
  event.target.value = '';
  if (kind) loadSample(kind);
});
document.querySelectorAll('.btn.tool').forEach((btn) => {
  btn.addEventListener('click', () => setTool(btn.dataset.tool));
});
els.btnSolve.addEventListener('click', () => solve());
els.btnExportCorrected.addEventListener('click', exportCorrected);
els.btnExportMask.addEventListener('click', exportMask);
els.btnExportProject.addEventListener('click', exportProject);

els.cropMode.addEventListener('change', () => {
  state.project.crop = els.cropMode.value;
  state.project.mesh = null;
  scheduleSolve();
});
els.guideSubdiv.addEventListener('change', () => {
  state.project.settings.guideSubdiv = Number(els.guideSubdiv.value);
  state.project.mesh = null;
  scheduleSolve();
});
els.smoothness.addEventListener('input', () => {
  els.smoothValue.textContent = Number(els.smoothness.value).toFixed(2);
  state.project.settings.smoothness = Number(els.smoothness.value);
  scheduleSolve();
});
for (const [id, redraw] of [
  ['toggle-guides', drawInput],
  ['toggle-mesh', drawInput],
  ['toggle-crop-frame', drawInput],
  ['toggle-target-grid', renderOutput],
  ['toggle-mask-overlay', renderOutput],
]) {
  $(id).addEventListener('change', redraw);
}

window.addEventListener('keydown', (event) => {
  const tag = document.activeElement?.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
  if (event.key === 'Escape') {
    if (state.drawing) { state.drawing = null; drawInput(); }
    else { state.selectedId = null; renderGuideList(); drawInput(); setTool('select'); }
  }
  if ((event.key === 'Delete' || event.key === 'Backspace') && state.selectedId) {
    state.project.guides = state.project.guides.filter((g) => g.id !== state.selectedId);
    state.selectedId = null;
    invalidateAndSolve('已删除选中辅助线');
  }
});

// 拖放 PNG
let dragDepth = 0;
window.addEventListener('dragenter', (event) => {
  event.preventDefault();
  dragDepth += 1;
  document.body.classList.add('dragging');
});
window.addEventListener('dragover', (event) => event.preventDefault());
window.addEventListener('dragleave', () => {
  dragDepth -= 1;
  if (dragDepth <= 0) { dragDepth = 0; document.body.classList.remove('dragging'); }
});
window.addEventListener('drop', async (event) => {
  event.preventDefault();
  dragDepth = 0;
  document.body.classList.remove('dragging');
  const file = [...(event.dataTransfer?.files ?? [])].find((f) => f.type.startsWith('image/') || /\.png$/i.test(f.name));
  if (file) await loadPngFile(file, { fresh: true });
});

// 初始状态
setTool('select');
syncControlsFromProject();
renderGuideList();
renderDiagnostics();

// 支持 ?sample=curved 直接载入内置样例（也用于无头冒烟）
const autoSample = new URLSearchParams(window.location.search).get('sample');
if (autoSample && ['straight', 'curved', 'sparse-h', 'conflict'].includes(autoSample)) {
  loadSample(autoSample);
}
