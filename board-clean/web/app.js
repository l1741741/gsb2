// 标注台前端：拖框标注（原图坐标）、配置 JSON 双向编辑、
// 在浏览器内直接运行与 CLI 相同的 core/pipeline，渲染四张输出并提供下载。

import { runPipeline } from '../src/core/pipeline.js';

const TOOL_ROLE = {
  blank: { role: 'sample', color: '#0a8c4c', label: '空白采样' },
  stamp: { role: 'region', kind: 'stamp', color: '#e03b3b', label: '图章' },
  photo: { role: 'region', kind: 'photo', color: '#2f6fed', label: '照片' },
  pencil: { role: 'region', kind: 'pencil', color: '#169e54', label: '淡铅笔线' },
};
const KIND_COLOR = { stamp: '#e03b3b', photo: '#2f6fed', pencil: '#169e54', line: '#169e54', region: '#9254de' };
const OUTPUT_FILES = {
  original: 'original-normalized.png',
  corrected: 'brightness-corrected.png',
  clean: 'clean-master.png',
  uncertainty: 'uncertainty-map.png',
  compare: 'compare-side-by-side.png',
};

const $ = (id) => document.getElementById(id);

const state = {
  img: null,
  imgName: '',
  width: 0,
  height: 0,
  config: { image: '', regions: [], blankSamples: [], feather: 5 },
  tool: 'blank',
  drag: null,
  result: null,
};

const annotCanvas = $('annot-canvas');
const annotCtx = annotCanvas.getContext('2d');

function toast(message, type = '') {
  const el = $('toast');
  el.textContent = message;
  el.className = `toast ${type}`;
  el.hidden = false;
  clearTimeout(toast._timer);
  toast._timer = setTimeout(() => { el.hidden = true; }, 3600);
}

function loadImage(src) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error(`图片加载失败：${src}`));
    img.src = src;
  });
}

async function loadImageWithConfig(imageUrl, imageName, configUrl) {
  const img = await loadImage(imageUrl);
  state.img = img;
  state.imgName = imageName;
  state.width = img.naturalWidth;
  state.height = img.naturalHeight;
  annotCanvas.width = state.width;
  annotCanvas.height = state.height;
  if (configUrl) {
    try {
      const resp = await fetch(configUrl);
      if (resp.ok) {
        state.config = await resp.json();
        state.config.image = imageName;
      } else {
        state.config = { image: imageName, regions: [], blankSamples: [], feather: 5 };
      }
    } catch {
      state.config = { image: imageName, regions: [], blankSamples: [], feather: 5 };
    }
  } else {
    state.config = { image: imageName, regions: [], blankSamples: [], feather: 5 };
  }
  $('canvas-wrap').classList.add('loaded');
  $('image-meta').textContent = `${imageName} · ${state.width}×${state.height}（原图坐标）`;
  syncEditor();
  renderList();
  drawAnnot();
}

// ---------- 标注绘制 ----------

function shapePath(ctx, shape) {
  ctx.beginPath();
  if (shape.shape === 'rect' || shape.shape === undefined) {
    ctx.rect(shape.x, shape.y, shape.width, shape.height);
  } else if (shape.shape === 'ellipse') {
    ctx.ellipse(shape.cx, shape.cy, shape.rx, shape.ry, 0, 0, Math.PI * 2);
  } else if (shape.shape === 'polygon') {
    shape.points.forEach(([x, y], i) => (i === 0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y)));
    ctx.closePath();
  }
}

function drawTag(ctx, text, x, y, color) {
  ctx.font = 'bold 15px "PingFang SC", "Microsoft YaHei", sans-serif';
  const pad = 4;
  const w = ctx.measureText(text).width + pad * 2;
  const h = 20;
  const tx = Math.max(0, Math.min(x, state.width - w));
  const ty = Math.max(0, y - h - 2);
  ctx.fillStyle = color;
  ctx.fillRect(tx, ty, w, h);
  ctx.fillStyle = '#fff';
  ctx.textBaseline = 'middle';
  ctx.fillText(text, tx + pad, ty + h / 2 + 1);
}

function drawAnnot() {
  if (!state.img) return;
  const ctx = annotCtx;
  ctx.clearRect(0, 0, state.width, state.height);
  ctx.drawImage(state.img, 0, 0, state.width, state.height);

  const drawEntry = (shape, color, label, dashed) => {
    ctx.save();
    ctx.strokeStyle = color;
    ctx.lineWidth = Math.max(2, state.width / 600);
    ctx.setLineDash(dashed ? [10, 7] : []);
    shapePath(ctx, shape);
    ctx.stroke();
    ctx.setLineDash([]);
    if (label) drawTag(ctx, label, shape.x ?? shape.cx ?? shape.points?.[0]?.[0] ?? 0, shape.y ?? shape.cy ?? shape.points?.[0]?.[1] ?? 0, color);
    ctx.restore();
  };

  state.config.blankSamples.forEach((s, i) => drawEntry(s.shape ?? s, KIND_COLOR.blank, s.id || `B${i + 1}`, true));
  state.config.regions.forEach((r) => drawEntry(r.shape ?? r, KIND_COLOR[r.kind] ?? KIND_COLOR.region, r.id, false));

  if (state.drag) {
    const { x0, y0, x1, y1 } = state.drag;
    const x = Math.min(x0, x1);
    const y = Math.min(y0, y1);
    const w = Math.abs(x1 - x0);
    const h = Math.abs(y1 - y0);
    const meta = TOOL_ROLE[state.tool];
    ctx.save();
    ctx.strokeStyle = meta.color;
    ctx.lineWidth = Math.max(2, state.width / 600);
    ctx.setLineDash([8, 6]);
    ctx.strokeRect(x, y, w, h);
    ctx.restore();
    drawTag(ctx, `${Math.round(x)} , ${Math.round(y)}  ${Math.round(w)}×${Math.round(h)}`, x, y, meta.color);
  }
}

function eventToImage(e) {
  const rect = annotCanvas.getBoundingClientRect();
  return {
    x: ((e.clientX - rect.left) / rect.width) * state.width,
    y: ((e.clientY - rect.top) / rect.height) * state.height,
  };
}

annotCanvas.addEventListener('pointerdown', (e) => {
  if (!state.img) return;
  const p = eventToImage(e);
  state.drag = { x0: p.x, y0: p.y, x1: p.x, y1: p.y };
  annotCanvas.setPointerCapture(e.pointerId);
  drawAnnot();
});
annotCanvas.addEventListener('pointermove', (e) => {
  if (!state.img) return;
  const p = eventToImage(e);
  $('coord-readout').textContent = `坐标 (${Math.round(p.x)}, ${Math.round(p.y)})`;
  if (state.drag) {
    state.drag.x1 = p.x;
    state.drag.y1 = p.y;
    drawAnnot();
  }
});
annotCanvas.addEventListener('pointerup', (e) => {
  if (!state.drag) return;
  const d = state.drag;
  state.drag = null;
  const x = Math.round(Math.min(d.x0, d.x1));
  const y = Math.round(Math.min(d.y0, d.y1));
  const w = Math.round(Math.abs(d.x1 - d.x0));
  const h = Math.round(Math.abs(d.y1 - d.y0));
  if (w >= 4 && h >= 4) addRectEntry(x, y, w, h);
  drawAnnot();
  renderList();
  syncEditor();
});

function uniqueId(prefix, existing) {
  const ids = new Set(existing.map((e) => e.id));
  let n = 1;
  while (ids.has(`${prefix}${n}`)) n += 1;
  return `${prefix}${n}`;
}

function addRectEntry(x, y, w, h) {
  const meta = TOOL_ROLE[state.tool];
  const shape = { shape: 'rect', x, y, width: w, height: h };
  if (meta.role === 'sample') {
    state.config.blankSamples.push({
      id: uniqueId('b', state.config.blankSamples),
      label: `${meta.label}`,
      ...shape,
    });
  } else {
    const prefix = meta.kind === 'pencil' ? 'pencil-' : `${meta.kind}-`;
    state.config.regions.push({
      id: uniqueId(prefix, state.config.regions),
      kind: meta.kind,
      label: meta.label,
      ...shape,
    });
  }
}

// ---------- 列表与 JSON ----------

function coordText(e) {
  const s = e.shape ?? e;
  if (s.shape === 'ellipse') return `圆心 ${Math.round(s.cx)},${Math.round(s.cy)} r${Math.round(s.rx)}`;
  if (s.shape === 'polygon') return `${s.points.length} 点`;
  return `${Math.round(s.x)},${Math.round(s.y)}  ${Math.round(s.width)}×${Math.round(s.height)}`;
}

function renderList() {
  const ul = $('annotation-list');
  ul.innerHTML = '';
  $('count-badge').textContent = state.config.regions.length + state.config.blankSamples.length;
  const addGroup = (title, entries, colorOf, isSample) => {
    const header = document.createElement('li');
    header.className = 'anno-empty';
    header.style.fontWeight = '700';
    header.textContent = title;
    ul.appendChild(header);
    if (!entries.length) {
      const empty = document.createElement('li');
      empty.className = 'anno-empty';
      empty.textContent = '（无）';
      ul.appendChild(empty);
      return;
    }
    for (const e of entries) {
      const li = document.createElement('li');
      li.className = 'anno-item';
      const dot = document.createElement('span');
      dot.className = 'anno-dot';
      dot.style.background = colorOf(e);
      const id = document.createElement('span');
      id.className = 'anno-id';
      id.textContent = e.id;
      const name = document.createElement('span');
      name.textContent = e.label || TOOL_ROLE[e.kind]?.label || (isSample ? '空白采样' : '保护');
      const coord = document.createElement('span');
      coord.className = 'anno-coord';
      coord.textContent = coordText(e);
      const del = document.createElement('button');
      del.textContent = '删除';
      del.addEventListener('click', () => {
        if (isSample) state.config.blankSamples = state.config.blankSamples.filter((x) => x.id !== e.id);
        else state.config.regions = state.config.regions.filter((x) => x.id !== e.id);
        renderList(); syncEditor(); drawAnnot();
      });
      li.append(dot, id, name, coord, del);
      ul.appendChild(li);
    }
  };
  addGroup('保护区域（处理例外）', state.config.regions, (e) => KIND_COLOR[e.kind] ?? KIND_COLOR.region, false);
  addGroup('空白采样处（明暗依据）', state.config.blankSamples, () => KIND_COLOR.blank, true);
}

function syncEditor() {
  $('config-editor').value = JSON.stringify(state.config, null, 2);
}

$('config-editor').addEventListener('change', () => {
  // 编辑后不强制解析，避免打断输入；点「应用 JSON」生效。
});

$('btn-apply-json').addEventListener('click', () => {
  try {
    const parsed = JSON.parse($('config-editor').value);
    if (!Array.isArray(parsed.regions) || !Array.isArray(parsed.blankSamples)) {
      throw new Error('配置需要 regions 与 blankSamples 数组');
    }
    state.config = { ...state.config, ...parsed };
    renderList(); drawAnnot();
    toast('JSON 已应用到标注', 'ok');
  } catch (err) {
    toast(`JSON 解析失败：${err.message}`, 'error');
  }
});

document.querySelectorAll('.tool-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.tool-btn').forEach((b) => b.classList.remove('active'));
    btn.classList.add('active');
    state.tool = btn.dataset.tool;
    $('tool-hint').textContent = `当前工具：${TOOL_ROLE[state.tool].label}——在图上拖出矩形。`;
  });
});

$('btn-clear').addEventListener('click', () => {
  state.config.regions = [];
  state.config.blankSamples = [];
  renderList(); syncEditor(); drawAnnot();
});

$('btn-open').addEventListener('click', () => $('file-input').click());
$('file-input').addEventListener('change', async (e) => {
  const file = e.target.files?.[0];
  if (!file) return;
  const url = URL.createObjectURL(file);
  try {
    await loadImageWithConfig(url, file.name, null);
    toast('已打开本地 PNG（文件不会被上传或修改）', 'ok');
  } catch (err) {
    toast(err.message, 'error');
  }
});

$('btn-sample-board').addEventListener('click', async () => {
  try {
    await loadImageWithConfig('/samples/board.png', 'board.png', '/samples/sample.config.json');
    toast('已载入示例展板与配套标注，可直接运行处理', 'ok');
  } catch {
    toast('示例不存在：请先在 board-clean 目录运行 npm run gen-samples', 'error');
  }
});
$('btn-sample-edge').addEventListener('click', async () => {
  try {
    await loadImageWithConfig('/samples/edge.png', 'edge.png', '/samples/edge.config.json');
    toast('已载入边缘/重叠样本与配套标注', 'ok');
  } catch {
    toast('示例不存在：请先在 board-clean 目录运行 npm run gen-samples', 'error');
  }
});

$('btn-download-config').addEventListener('click', () => {
  const blob = new Blob([JSON.stringify(state.config, null, 2)], { type: 'application/json' });
  downloadBlob(blob, `${state.config.image?.replace(/\.png$/i, '') || 'board'}.config.json`);
});

function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

// ---------- 运行处理与结果 ----------

function rasterToImageData(raster) {
  const imageData = new ImageData(raster.width, raster.height);
  const src = raster.data;
  const dst = imageData.data;
  for (let p = 0; p < raster.width * raster.height; p += 1) {
    dst[p * 4] = src[p * 3];
    dst[p * 4 + 1] = src[p * 3 + 1];
    dst[p * 4 + 2] = src[p * 3 + 2];
    dst[p * 4 + 3] = 255;
  }
  return imageData;
}

function mountRaster(canvasId, raster) {
  const canvas = $(canvasId);
  canvas.width = raster.width;
  canvas.height = raster.height;
  const ctx = canvas.getContext('2d');
  ctx.putImageData(rasterToImageData(raster), 0, 0);
}

function attachCoordHover(canvas) {
  canvas.addEventListener('mousemove', (e) => {
    const rect = canvas.getBoundingClientRect();
    const x = ((e.clientX - rect.left) / rect.width) * canvas.width;
    const y = ((e.clientY - rect.top) / rect.height) * canvas.height;
    $('coord-readout').textContent = `输出坐标 (${Math.round(x)}, ${Math.round(y)})`;
  });
}

$('btn-run').addEventListener('click', async () => {
  if (!state.img) {
    toast('请先打开或载入一张 PNG', 'error');
    return;
  }
  const btn = $('btn-run');
  btn.disabled = true;
  btn.textContent = '处理中…';
  try {
    const off = document.createElement('canvas');
    off.width = state.width;
    off.height = state.height;
    const octx = off.getContext('2d', { willReadFrequently: true });
    octx.drawImage(state.img, 0, 0, state.width, state.height);
    const imageData = octx.getImageData(0, 0, state.width, state.height);
    const decoded = { width: state.width, height: state.height, channels: 4, data: imageData.data };

    const result = runPipeline(decoded, state.config);
    state.result = result;

    mountRaster('canvas-original', result.images.original);
    mountRaster('canvas-corrected', result.images.corrected);
    mountRaster('canvas-clean', result.images.clean);
    mountRaster('canvas-uncertainty', result.images.uncertainty);
    if (result.compare) mountRaster('compare-canvas', result.compare);
    ['canvas-original', 'canvas-corrected', 'canvas-clean', 'canvas-uncertainty', 'compare-canvas'].forEach((id) => attachCoordHover($(id)));

    $('results-section').hidden = false;
    $('report-panel').hidden = false;
    $('report-summary').textContent = result.report.summary;
    const list = $('warning-list');
    list.innerHTML = '';
    for (const w of result.report.warnings) {
      const div = document.createElement('div');
      div.className = `warn-item ${w.severity === 'info' ? 'info' : ''}`;
      div.innerHTML = `<span class="warn-id">${w.id ?? w.code}</span> ${escapeHtml(w.message)}`;
      list.appendChild(div);
    }
    $('results-section').scrollIntoView({ behavior: 'smooth', block: 'start' });
    toast(`处理完成：${result.report.warningCount} 个需确认提示`, result.report.warningCount ? '' : 'ok');
  } catch (err) {
    console.error(err);
    toast(`处理失败：${err.message}`, 'error');
  } finally {
    btn.disabled = false;
    btn.textContent = '运行处理';
  }
});

document.querySelectorAll('[data-download]').forEach((btn) => {
  btn.addEventListener('click', () => {
    if (!state.result) return toast('请先运行处理', 'error');
    const key = btn.dataset.download;
    const canvasId = key === 'compare' ? 'compare-canvas' : `canvas-${key}`;
    const canvas = $(canvasId);
    canvas.toBlob((blob) => {
      if (blob) downloadBlob(blob, OUTPUT_FILES[key] ?? `${key}.png`);
    }, 'image/png');
  });
});

$('btn-download-report').addEventListener('click', () => {
  if (!state.result) return;
  const blob = new Blob([JSON.stringify(state.result.report, null, 2)], { type: 'application/json' });
  downloadBlob(blob, 'report.json');
});

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
