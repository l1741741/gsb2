// 界面主逻辑：输入与朝向配置、全景预览（原采样 vs 跨面插值）、六面展开图、接缝报告。
import {
  FACES, BASIS, EDGES, edgePoint, projectPointToFaceUV,
  dirToFaceUV, faceUVToDir, faceUVToImageUV, neighborAcross, normalize,
} from '../src/cube.js';
import { compareEdges, compareCorners, summarizeFaces } from '../src/analysis.js';
import { createSampler } from '../src/sampling.js';
import { generateFaces } from '../src/samplegen.js';

const STORAGE_KEY = 'cubemap-seam-lab:v1';
const PRESET_SIZE = 256;
const NET_FACE = 150;
const NET_ORIGIN = [20, 15];
const NET_POS = { '+Y': [1, 0], '-X': [0, 1], '+Z': [1, 1], '+X': [2, 1], '-Z': [3, 1], '-Y': [1, 2] };

const state = {
  size: 0,
  faces: {}, // face -> { canvas, data, label }
  rotations: Object.fromEntries(FACES.map((f) => [f, 0])),
  camera: { yaw: 0, pitch: 0 },
  span: 1, // 视场比例：1 = 360°×180°，0.1 = 36°×18°
  nearest: false,
  source: null, // { preset: 'good' | 'bad' } | { files: true } | null
  selection: null, // { face, s, t, img, partner }
  focusEdge: null,
  focusCorner: null,
  focusFace: null,
};

const $ = (id) => document.getElementById(id);
const statusEl = $('status');

function setStatus(text, isError = false) {
  statusEl.textContent = text;
  statusEl.classList.toggle('error', isError);
}

// ---------- 配置持久化 ----------

function persist() {
  const payload = {
    rotations: state.rotations,
    camera: state.camera,
    span: state.span,
    nearest: state.nearest,
    source: state.source,
    labels: Object.fromEntries(FACES.map((f) => [f, state.faces[f]?.label ?? null])),
  };
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(payload));
  } catch { /* 隐私模式等场景下静默失败 */ }
}

function restore() {
  let config = null;
  try {
    config = JSON.parse(localStorage.getItem(STORAGE_KEY) || 'null');
  } catch { config = null; }
  if (!config) return;
  Object.assign(state.rotations, config.rotations || {});
  Object.assign(state.camera, config.camera || {});
  state.span = clamp(Number(config.span) || 1, 0.1, 1);
  state.nearest = Boolean(config.nearest);
  $('chk-nearest').checked = state.nearest;
  syncFovUI();
  if (config.source?.preset) {
    loadPreset(config.source.preset, { silent: true });
  } else if (config.labels) {
    setStatus('已恢复朝向配置；文件需重新选择（浏览器不保存文件内容）。');
  }
}

// ---------- 面表格 ----------

function buildFaceTable() {
  const tbody = $('face-table').querySelector('tbody');
  for (const face of FACES) {
    const tr = document.createElement('tr');

    const tdFace = document.createElement('td');
    tdFace.innerHTML = `<strong>${face}</strong><br><span class="mono" id="label-${face}">（未载入）</span>`;

    const tdFile = document.createElement('td');
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = 'image/png';
    input.addEventListener('change', () => loadFaceFile(face, input.files[0]));
    tdFile.append(input);

    const tdRot = document.createElement('td');
    const select = document.createElement('select');
    ['0°', '90°', '180°', '270°'].forEach((text, r) => {
      const opt = document.createElement('option');
      opt.value = String(r);
      opt.textContent = text;
      select.append(opt);
    });
    select.value = String(state.rotations[face] || 0);
    select.addEventListener('change', () => {
      state.rotations[face] = Number(select.value);
      persist();
      refreshAll();
    });
    select.id = `rot-${face}`;
    tdRot.append(select);

    const tdThumb = document.createElement('td');
    const thumb = document.createElement('canvas');
    thumb.width = 96;
    thumb.height = 96;
    thumb.id = `thumb-${face}`;
    tdThumb.append(thumb);

    tr.append(tdFace, tdFile, tdRot, tdThumb);
    tbody.append(tr);
  }
}

function loadFaceFile(face, file) {
  if (!file) return;
  const url = URL.createObjectURL(file);
  const img = new Image();
  img.onload = () => {
    URL.revokeObjectURL(url);
    if (img.width !== img.height) {
      setStatus(`${face}：${file.name} 不是正方形（${img.width}×${img.height}）。`, true);
      return;
    }
    if (state.size && state.size !== img.width) {
      setStatus(`${face}：尺寸 ${img.width} 与其余面 ${state.size} 不一致。`, true);
      return;
    }
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = img.width;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(img, 0, 0);
    state.faces[face] = {
      canvas,
      data: ctx.getImageData(0, 0, img.width, img.width).data,
      label: file.name,
    };
    state.size = img.width;
    state.source = { files: true };
    $(`label-${face}`).textContent = file.name;
    setStatus(`已载入 ${face} ← ${file.name}`);
    persist();
    refreshAll();
  };
  img.onerror = () => {
    URL.revokeObjectURL(url);
    setStatus(`${face}：无法解码 ${file.name}，需要 PNG。`, true);
  };
  img.src = url;
}

// ---------- 样张 ----------

function drawOrientationMarkers(ctx, face, n) {
  const c = n / 2;
  ctx.lineJoin = 'round';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  // 中央面名
  ctx.font = `bold ${Math.round(n * 0.22)}px sans-serif`;
  ctx.lineWidth = n * 0.02;
  ctx.strokeStyle = '#000';
  ctx.fillStyle = '#fff';
  ctx.strokeText(face, c, c);
  ctx.fillText(face, c, c);
  // 指向图像上方的箭头（随图像一起旋转，用于肉眼辨认朝向）
  ctx.beginPath();
  ctx.moveTo(c, c + n * 0.14);
  ctx.lineTo(c, c - n * 0.22);
  ctx.moveTo(c - n * 0.05, c - n * 0.16);
  ctx.lineTo(c, c - n * 0.22);
  ctx.lineTo(c + n * 0.05, c - n * 0.16);
  ctx.lineWidth = n * 0.018;
  ctx.strokeStyle = '#000';
  ctx.stroke();
  ctx.lineWidth = n * 0.008;
  ctx.strokeStyle = '#fff';
  ctx.stroke();
  // 四侧邻面标注（保持距边 18% 以上，不干扰接缝逐像素比较）
  ctx.font = `bold ${Math.round(n * 0.07)}px sans-serif`;
  const labels = [
    ['top', c, c - n * 0.32],
    ['bottom', c, c + n * 0.32],
    ['left', c - n * 0.32, c],
    ['right', c + n * 0.32, c],
  ];
  for (const [side, x, y] of labels) {
    const text = `→${neighborAcross(face, side)}`;
    ctx.lineWidth = n * 0.012;
    ctx.strokeStyle = '#000';
    ctx.fillStyle = '#ff0';
    ctx.strokeText(text, x, y);
    ctx.fillText(text, x, y);
  }
}

function loadPreset(which, { silent = false } = {}) {
  const n = PRESET_SIZE;
  const generated = generateFaces(n);
  for (const face of FACES) {
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = n;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.putImageData(new ImageData(new Uint8ClampedArray(generated[face]), n, n), 0, 0);
    drawOrientationMarkers(ctx, face, n);
    state.faces[face] = {
      canvas,
      data: ctx.getImageData(0, 0, n, n).data,
      label: `生成样张 ${face}`,
    };
    $(`label-${face}`).textContent = `生成样张 ${face}`;
  }
  state.size = n;
  state.rotations = Object.fromEntries(FACES.map((f) => [f, 0]));
  if (which === 'bad') state.rotations['+Y'] = 1;
  state.source = { preset: which };
  state.selection = null;
  state.focusEdge = null;
  state.focusCorner = null;
  state.focusFace = null;
  for (const face of FACES) $(`rot-${face}`).value = String(state.rotations[face]);
  persist();
  refreshAll();
  if (!silent) {
    setStatus(which === 'bad'
      ? '已载入连续样张，并把 +Y 面朝向旋错 90°——报告应定位到 +Y。'
      : '已载入方向连续的样张（六面朝向可辨）。');
  }
}

function downloadAll() {
  const nameOf = { '+X': 'posX', '-X': 'negX', '+Y': 'posY', '-Y': 'negY', '+Z': 'posZ', '-Z': 'negZ' };
  FACES.forEach((face, i) => {
    const entry = state.faces[face];
    if (!entry) return;
    const a = document.createElement('a');
    a.href = entry.canvas.toDataURL('image/png');
    a.download = `cube_${nameOf[face]}.png`;
    setTimeout(() => a.click(), i * 150);
  });
}

// ---------- 全景预览 ----------

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

function panoDir(x, y, w, h) {
  const yaw = state.camera.yaw + (x / w - 0.5) * 2 * Math.PI * state.span;
  const pitch = clamp(state.camera.pitch + (0.5 - y / h) * Math.PI * state.span, -Math.PI / 2, Math.PI / 2);
  const cp = Math.cos(pitch);
  return [cp * Math.sin(yaw), Math.sin(pitch), cp * Math.cos(yaw)];
}

function dirToPanoXY(dir, w, h) {
  let rel = Math.atan2(dir[0], dir[2]) - state.camera.yaw;
  while (rel > Math.PI) rel -= 2 * Math.PI;
  while (rel < -Math.PI) rel += 2 * Math.PI;
  const pitch = Math.asin(clamp(dir[1], -1, 1));
  return [
    (rel / (2 * Math.PI * state.span) + 0.5) * w,
    (0.5 - (pitch - state.camera.pitch) / (Math.PI * state.span)) * h,
  ];
}

function allFacesReady() {
  return state.size > 0 && FACES.every((f) => state.faces[f]);
}

function faceDataMap() {
  return Object.fromEntries(FACES.map((f) => [f, state.faces[f].data]));
}

function renderPano(canvas, mode) {
  const ctx = canvas.getContext('2d');
  const w = canvas.width;
  const h = canvas.height;
  const img = ctx.createImageData(w, h);
  if (allFacesReady()) {
    const sampler = createSampler(faceDataMap(), state.size, state.rotations, mode);
    for (let y = 0; y < h; y += 1) {
      for (let x = 0; x < w; x += 1) {
        const [r, g, b] = sampler(panoDir(x, y, w, h));
        const i = (y * w + x) * 4;
        img.data[i] = r;
        img.data[i + 1] = g;
        img.data[i + 2] = b;
        img.data[i + 3] = 255;
      }
    }
  }
  ctx.putImageData(img, 0, 0);
  drawPanoMarkers(ctx, w, h);
}

function drawMarker(ctx, x, y, color, ring = false) {
  if (x < -8 || y < -8 || x > ctx.canvas.width + 8 || y > ctx.canvas.height + 8) return;
  ctx.beginPath();
  ctx.arc(x, y, ring ? 7 : 5, 0, Math.PI * 2);
  if (ring) {
    ctx.lineWidth = 2;
    ctx.strokeStyle = color;
    ctx.stroke();
  } else {
    ctx.fillStyle = color;
    ctx.fill();
    ctx.lineWidth = 1;
    ctx.strokeStyle = '#000';
    ctx.stroke();
  }
}

function drawPanoMarkers(ctx, w, h) {
  if (state.selection) {
    const sel = state.selection;
    drawMarker(ctx, ...dirToPanoXY(faceUVToDir(sel.face, sel.s, sel.t), w, h), '#f0f');
    if (sel.partner) {
      const p = sel.partner;
      drawMarker(ctx, ...dirToPanoXY(faceUVToDir(p.face, p.s, p.t), w, h), '#0cc');
    }
  }
  if (state.focusEdge) {
    const [A, B] = state.focusEdge.faces;
    const mid = normalize(BASIS[A].n.map((v, i) => v + BASIS[B].n[i]));
    drawMarker(ctx, ...dirToPanoXY(mid, w, h), '#ea580c', true);
  }
  if (state.focusCorner) {
    drawMarker(ctx, ...dirToPanoXY(normalize(state.focusCorner.corner), w, h), '#ea580c', true);
  }
}

let panoRaf = 0;
function renderPanos() {
  if (panoRaf) return;
  panoRaf = requestAnimationFrame(() => {
    panoRaf = 0;
    renderPano($('pano-a'), state.nearest ? 'nearest' : 'bilinear-clamp');
    renderPano($('pano-b'), 'bilinear-cross');
  });
}

function setupPanoInteraction(canvas) {
  let drag = null;
  canvas.addEventListener('pointerdown', (ev) => {
    drag = { x: ev.clientX, y: ev.clientY, yaw: state.camera.yaw, pitch: state.camera.pitch, moved: 0 };
    canvas.setPointerCapture(ev.pointerId);
  });
  canvas.addEventListener('pointermove', (ev) => {
    if (!drag) return;
    const dx = ev.clientX - drag.x;
    const dy = ev.clientY - drag.y;
    drag.moved = Math.max(drag.moved, Math.abs(dx) + Math.abs(dy));
    state.camera.yaw = drag.yaw - (dx / canvas.width) * 2 * Math.PI * state.span;
    state.camera.pitch = clamp(drag.pitch + (dy / canvas.height) * Math.PI * state.span, -Math.PI / 2, Math.PI / 2);
    renderPanos();
  });
  canvas.addEventListener('pointerup', (ev) => {
    if (drag && drag.moved < 4 && allFacesReady()) {
      const rect = canvas.getBoundingClientRect();
      const x = ((ev.clientX - rect.left) / rect.width) * canvas.width;
      const y = ((ev.clientY - rect.top) / rect.height) * canvas.height;
      selectDirection(panoDir(x, y, canvas.width, canvas.height));
    }
    if (drag) persist();
    drag = null;
  });
}

function uvToImagePixel(face, s, t) {
  const n = state.size;
  const [si, ti] = faceUVToImageUV(s, t, state.rotations[face] || 0);
  return [Math.min(n - 1, Math.floor(si * n)), Math.min(n - 1, Math.floor(ti * n))];
}

function selectDirection(dir) {
  const { face, s, t } = dirToFaceUV(dir);
  const n = state.size;
  const margin = 1.5 / n;
  let partner = null;
  // 靠近边时，取边界另一侧的镜像点，标出接缝另一侧的对应像素
  const dists = [
    { d: s, make: () => [-s, t] },
    { d: 1 - s, make: () => [2 - s, t] },
    { d: t, make: () => [s, -t] },
    { d: 1 - t, make: () => [s, 2 - t] },
  ].sort((a, b) => a.d - b.d);
  if (dists[0].d < margin) {
    const [ps, pt] = dists[0].make();
    const proj = dirToFaceUV(faceUVToDir(face, ps, pt));
    partner = { ...proj, img: uvToImagePixel(proj.face, proj.s, proj.t) };
  }
  state.selection = { face, s, t, img: uvToImagePixel(face, s, t), partner };
  const fmt = (sel) => `${sel.face} 像素(${sel.img[0]}, ${sel.img[1]})`;
  $('selection-readout').textContent = partner
    ? `选中 ${fmt(state.selection)} ｜ 接缝另一侧 ${fmt(partner)}`
    : `选中 ${fmt(state.selection)}（距边较远，无接缝对侧）`;
  renderNet();
  renderPanos();
}

// ---------- 展开图 ----------

function netCellOrigin(face) {
  const [px, py] = NET_POS[face];
  return [NET_ORIGIN[0] + px * NET_FACE, NET_ORIGIN[1] + py * NET_FACE];
}

function netPoint(face, s, t) {
  const [ox, oy] = netCellOrigin(face);
  return [ox + s * NET_FACE, oy + t * NET_FACE];
}

function renderNet() {
  const canvas = $('net');
  const ctx = canvas.getContext('2d');
  const F = NET_FACE;
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  ctx.font = '12px sans-serif';
  ctx.textBaseline = 'top';
  for (const face of FACES) {
    const [ox, oy] = netCellOrigin(face);
    const entry = state.faces[face];
    ctx.save();
    ctx.translate(ox + F / 2, oy + F / 2);
    ctx.rotate((state.rotations[face] || 0) * (Math.PI / 2));
    if (entry) {
      ctx.drawImage(entry.canvas, -F / 2, -F / 2, F, F);
    } else {
      ctx.fillStyle = '#222';
      ctx.fillRect(-F / 2, -F / 2, F, F);
    }
    ctx.restore();
    // 边框与基准朝向标记（屏幕空间，不随旋转）
    ctx.lineWidth = face === state.focusFace ? 3 : 1;
    ctx.strokeStyle = face === state.focusFace ? '#dc2626' : '#888';
    ctx.strokeRect(ox + 0.5, oy + 0.5, F - 1, F - 1);
    ctx.fillStyle = '#fff';
    ctx.fillText(face, ox + 4, oy + 3);
    // u（红，向右）/ v（绿，向下）轴
    drawAxis(ctx, ox + F / 2, oy + F / 2, F * 0.3, 0, '#ef4444', 'u');
    drawAxis(ctx, ox + F / 2, oy + F / 2, 0, F * 0.3, '#22c55e', 'v');
    // 四侧邻面
    ctx.fillStyle = '#ff0';
    ctx.textAlign = 'center';
    ctx.fillText(neighborAcross(face, 'top'), ox + F / 2, oy + 2);
    ctx.fillText(neighborAcross(face, 'bottom'), ox + F / 2, oy + F - 14);
    ctx.fillText(neighborAcross(face, 'left'), ox + 14, oy + F / 2 - 6);
    ctx.fillText(neighborAcross(face, 'right'), ox + F - 14, oy + F / 2 - 6);
    ctx.textAlign = 'left';
  }
  drawNetSelection(ctx);
  drawNetFocus(ctx);
}

function drawAxis(ctx, cx, cy, dx, dy, color, label) {
  ctx.beginPath();
  ctx.moveTo(cx, cy);
  ctx.lineTo(cx + dx, cy + dy);
  ctx.lineWidth = 2;
  ctx.strokeStyle = color;
  ctx.stroke();
  ctx.fillStyle = color;
  ctx.fillText(label, cx + dx + 3, cy + dy - 4);
}

function drawNetSelection(ctx) {
  const sel = state.selection;
  if (!sel) return;
  const draw = (s, color) => {
    const [x, y] = netPoint(s.face, s.s, s.t);
    ctx.beginPath();
    ctx.arc(x, y, 6, 0, Math.PI * 2);
    ctx.lineWidth = 2;
    ctx.strokeStyle = color;
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(x - 9, y);
    ctx.lineTo(x + 9, y);
    ctx.moveTo(x, y - 9);
    ctx.lineTo(x, y + 9);
    ctx.lineWidth = 1;
    ctx.stroke();
  };
  draw(sel, '#f0f');
  if (sel.partner) draw(sel.partner, '#0cc');
}

function drawNetFocus(ctx) {
  if (state.focusEdge) {
    const edge = EDGES.find((e) => e.key === state.focusEdge.key);
    ctx.lineWidth = 2.5;
    ctx.strokeStyle = '#ea580c';
    for (const face of edge.faces) {
      ctx.beginPath();
      for (let k = 0; k <= 24; k += 1) {
        const tau = -1 + (2 * k) / 24;
        const [s, t] = projectPointToFaceUV(face, edgePoint(edge, tau));
        const [x, y] = netPoint(face, s, t);
        if (k === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.stroke();
    }
    const { a, b } = state.focusEdge.maxAt;
    for (const [face, p] of [[edge.faces[0], a], [edge.faces[1], b]]) {
      const [x, y] = netPoint(face, p.s, p.t);
      ctx.beginPath();
      ctx.arc(x, y, 5, 0, Math.PI * 2);
      ctx.fillStyle = '#ea580c';
      ctx.fill();
    }
  }
  if (state.focusCorner) {
    for (const src of state.focusCorner.sources) {
      const [s, t] = projectPointToFaceUV(src.face, state.focusCorner.corner);
      const [x, y] = netPoint(src.face, s, t);
      ctx.beginPath();
      ctx.arc(x, y, 7, 0, Math.PI * 2);
      ctx.lineWidth = 2.5;
      ctx.strokeStyle = '#ea580c';
      ctx.stroke();
    }
  }
}

// ---------- 报告 ----------

const fmtCorner = (c) => `(${c.map((v) => (v > 0 ? '+' : '−')).join(',')})`;
const fmtRGB = (c) => `rgb(${c.map((v) => Math.round(v)).join(',')})`;

function swatch(color) {
  const span = document.createElement('span');
  span.className = 'swatch';
  span.style.background = fmtRGB(color);
  return span;
}

function lookAt(dir) {
  state.camera.yaw = Math.atan2(dir[0], dir[2]);
  state.camera.pitch = Math.asin(clamp(dir[1], -1, 1));
  persist();
  renderPanos();
  renderNet();
}

function buildReport() {
  const edgeBody = $('edge-table').querySelector('tbody');
  const cornerBody = $('corner-table').querySelector('tbody');
  const summaryBody = $('face-summary').querySelector('tbody');
  edgeBody.textContent = '';
  cornerBody.textContent = '';
  summaryBody.textContent = '';
  if (!allFacesReady()) return;

  const data = faceDataMap();
  const edges = compareEdges(data, state.size, state.rotations);
  const corners = compareCorners(data, state.size, state.rotations);
  const summary = summarizeFaces(edges);
  // 边级阈值：12 条边的中位数为基线。若只有一个面被旋错，它的 4 条边越限，
  // 相邻面各只有 1 条边越限——按“越限边数 ≥ 2”判定异常面即可定位到它。
  const edgeMedian = [...edges.map((e) => e.maxDiff)].sort((a, b) => a - b)[6];
  const threshold = Math.max(30, edgeMedian * 3);
  const badEdgeCount = Object.fromEntries(FACES.map((f) => [f, 0]));
  for (const edge of edges) {
    if (edge.maxDiff > threshold) {
      for (const face of edge.faces) badEdgeCount[face] += 1;
    }
  }

  for (const entry of summary) {
    const bad = badEdgeCount[entry.face] >= 2;
    const tr = document.createElement('tr');
    tr.className = `clickable${bad ? ' bad' : ''}`;
    const verdict = bad
      ? `疑似异常：${badEdgeCount[entry.face]}/4 条边越限，检查该面旋转或内容`
      : '正常';
    tr.innerHTML = `<td>${entry.face}</td><td>${entry.maxDiff}</td><td>${entry.meanDiff.toFixed(1)}</td><td>${verdict}</td>`;
    tr.addEventListener('click', () => {
      state.focusFace = entry.face;
      state.focusEdge = null;
      state.focusCorner = null;
      lookAt(BASIS[entry.face].n);
    });
    summaryBody.append(tr);
  }

  for (const result of edges) {
    const bad = result.maxDiff > threshold;
    const tr = document.createElement('tr');
    tr.className = `clickable${bad ? ' bad' : ''}`;
    const reversed = [
      result.reversedA ? result.faces[0] : null,
      result.reversedB ? result.faces[1] : null,
    ].filter(Boolean).join('、') || '—';
    const { a, b, k, tau } = result.maxAt;
    tr.innerHTML = [
      `<td>${result.faces[0]}–${result.faces[1]}</td>`,
      `<td class="mono">${fmtCorner(result.cornerFrom)} → ${fmtCorner(result.cornerTo)}</td>`,
      `<td>${reversed}</td>`,
      `<td>${result.maxDiff}</td>`,
      `<td class="mono">k=${k} τ=${tau.toFixed(2)} ${result.faces[0]}(${a.x},${a.y}) ${result.faces[1]}(${b.x},${b.y})</td>`,
      `<td></td>`,
      `<td>${result.meanDiff.toFixed(1)}</td>`,
    ].join('');
    const colorCell = tr.cells[5];
    colorCell.append(swatch(a.color), document.createTextNode(fmtRGB(a.color)), document.createElement('br'),
      swatch(b.color), document.createTextNode(fmtRGB(b.color)));
    tr.addEventListener('click', () => {
      state.focusEdge = result;
      state.focusCorner = null;
      state.focusFace = null;
      const [A, B] = result.faces;
      lookAt(normalize(BASIS[A].n.map((v, i) => v + BASIS[B].n[i])));
    });
    edgeBody.append(tr);
  }

  for (const corner of corners) {
    const bad = corner.maxPair > threshold;
    const tr = document.createElement('tr');
    tr.className = `clickable${bad ? ' bad' : ''}`;
    const tdCorner = document.createElement('td');
    tdCorner.className = 'mono';
    tdCorner.textContent = fmtCorner(corner.corner);
    tr.append(tdCorner);
    for (const src of corner.sources) {
      const td = document.createElement('td');
      td.append(swatch(src.color), document.createTextNode(`${src.face} (${src.x},${src.y}) ${fmtRGB(src.color)}`));
      tr.append(td);
    }
    const tdDiff = document.createElement('td');
    tdDiff.textContent = String(corner.maxPair);
    tr.append(tdDiff);
    tr.addEventListener('click', () => {
      state.focusCorner = corner;
      state.focusEdge = null;
      state.focusFace = null;
      lookAt(normalize(corner.corner));
    });
    cornerBody.append(tr);
  }
}

// ---------- 缩略图与整体刷新 ----------

function renderThumbs() {
  for (const face of FACES) {
    const thumb = $(`thumb-${face}`);
    const ctx = thumb.getContext('2d');
    const S = thumb.width;
    ctx.clearRect(0, 0, S, S);
    const entry = state.faces[face];
    ctx.save();
    ctx.translate(S / 2, S / 2);
    ctx.rotate((state.rotations[face] || 0) * (Math.PI / 2));
    if (entry) ctx.drawImage(entry.canvas, -S / 2 + 4, -S / 2 + 4, S - 8, S - 8);
    ctx.restore();
    ctx.strokeStyle = '#888';
    ctx.strokeRect(0.5, 0.5, S - 1, S - 1);
    drawAxis(ctx, S / 2, S / 2, S * 0.32, 0, '#ef4444', 'u');
    drawAxis(ctx, S / 2, S / 2, 0, S * 0.32, '#22c55e', 'v');
  }
}

function refreshAll() {
  renderThumbs();
  renderNet();
  renderPanos();
  buildReport();
  $('btn-download').disabled = !allFacesReady();
}

// ---------- 启动 ----------

buildFaceTable();
$('btn-sample-good').addEventListener('click', () => loadPreset('good'));
$('btn-sample-bad').addEventListener('click', () => loadPreset('bad'));
$('btn-download').addEventListener('click', downloadAll);
$('btn-reset').addEventListener('click', () => {
  try { localStorage.removeItem(STORAGE_KEY); } catch { /* ignore */ }
  location.reload();
});
$('chk-nearest').addEventListener('change', (ev) => {
  state.nearest = ev.target.checked;
  persist();
  renderPanos();
});
function syncFovUI() {
  $('fov-slider').value = String(Math.round(state.span * 100));
  $('fov-label').textContent = `${Math.round(360 * state.span)}°×${Math.round(180 * state.span)}°`;
}

$('fov-slider').addEventListener('input', (ev) => {
  state.span = clamp(Number(ev.target.value) / 100, 0.1, 1);
  syncFovUI();
  persist();
  renderPanos();
});

setupPanoInteraction($('pano-a'));
setupPanoInteraction($('pano-b'));
restore();
// 支持 #preset=good|bad 直接载入样张，&yaw=&pitch=&span= 指定初始视角（度，span 为 0.1–1）
const hashParams = new URLSearchParams(location.hash.slice(1));
const hashPreset = hashParams.get('preset');
if (hashPreset === 'good' || hashPreset === 'bad') loadPreset(hashPreset, { silent: true });
if (hashParams.has('yaw')) state.camera.yaw = (Number(hashParams.get('yaw')) || 0) * (Math.PI / 180);
if (hashParams.has('pitch')) state.camera.pitch = clamp((Number(hashParams.get('pitch')) || 0) * (Math.PI / 180), -Math.PI / 2, Math.PI / 2);
if (hashParams.has('span')) {
  state.span = clamp(Number(hashParams.get('span')) || 1, 0.1, 1);
  syncFovUI();
}
refreshAll();

window.addEventListener('error', (ev) => {
  setStatus(`运行错误：${ev.message}`, true);
});
