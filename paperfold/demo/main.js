import { parseModel } from '../src/model.js';
import { FoldPreview } from '../src/app.js';

const canvas = document.querySelector('#canvas');
const context = canvas.getContext('2d');
const progressInput = document.querySelector('#progress');
const progressLabel = document.querySelector('#progress-label');
const playButton = document.querySelector('#play-button');
const contactList = document.querySelector('#contact-list');
const selectionPanel = document.querySelector('#selection');
const seamPanel = document.querySelector('#seam-panel');
const validationPanel = document.querySelector('#validation');
const modelName = document.querySelector('#model-name');

const COLORS = {
  faceFill: '#2a4d63',
  faceSelected: '#3f7a9c',
  faceCrossing: '#7a3540',
  faceTouch: '#6b5826',
  edge: '#9fc3d8',
  crease: '#58a6ff',
  touch: '#e3b341',
  crossing: '#ff5d5d',
  seam: '#7ee2a8',
  seamOpen: '#e3b341',
  text: '#e6eef5',
};

let preview = null;
let playTimer = null;
let playDirection = 1;

async function loadSample(name) {
  const response = await fetch(`../samples/${name}.json`);
  const json = await response.json();
  loadModel(json, `samples/${name}.json`);
}

function loadModel(json, sourceLabel) {
  const { model, issues } = parseModel(json);
  validationPanel.innerHTML = '';
  if (!model) {
    validationPanel.classList.remove('hidden');
    validationPanel.innerHTML = `<h2>导入失败：${sourceLabel} 存在 ${issues.length} 个问题</h2><ul>${
      issues.map((it) => `<li><code>${it.code}</code> ${escapeHtml(it.message)}</li>`).join('')
    }</ul>`;
    modelName.textContent = `导入失败：${sourceLabel}`;
    return;
  }
  validationPanel.classList.add('hidden');
  modelName.textContent = `${model.name}（${sourceLabel}）`;
  preview = new FoldPreview(model, { width: canvas.width, height: canvas.height });
  preview.setProgress(Number(progressInput.value) / 1000);
  render();
}

function escapeHtml(text) {
  return String(text).replace(/[&<>"']/g, (ch) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]
  ));
}

// ---------- 绘制 ----------

function render() {
  if (!preview) return;
  const frame = preview.frame();
  context.clearRect(0, 0, canvas.width, canvas.height);
  drawGrid(frame);

  const crossingFaces = new Set();
  const touchFaces = new Set();
  for (const contact of frame.contacts) {
    if (contact.type === 'crossing') {
      crossingFaces.add(contact.faceA);
      crossingFaces.add(contact.faceB);
    } else if (contact.type === 'touch') {
      touchFaces.add(contact.faceA);
      touchFaces.add(contact.faceB);
    }
  }

  // 远的先画，近的覆盖。
  const ordered = [...frame.faces].sort((a, b) => b.depth - a.depth);
  for (const face of ordered) {
    let fill = COLORS.faceFill;
    if (crossingFaces.has(face.id)) fill = COLORS.faceCrossing;
    else if (touchFaces.has(face.id)) fill = COLORS.faceTouch;
    if (face.id === frame.selectedFace) fill = COLORS.faceSelected;
    context.beginPath();
    face.projected.forEach((p, i) => {
      if (i === 0) context.moveTo(p.x, p.y);
      else context.lineTo(p.x, p.y);
    });
    context.closePath();
    context.fillStyle = fill;
    context.globalAlpha = 0.92;
    context.fill();
    context.globalAlpha = 1;
    context.strokeStyle = COLORS.edge;
    context.lineWidth = 1.2;
    context.stroke();

    const center = face.projected.reduce(
      (acc, p) => ({ x: acc.x + p.x / face.projected.length, y: acc.y + p.y / face.projected.length }),
      { x: 0, y: 0 },
    );
    context.fillStyle = COLORS.text;
    context.font = '13px ui-sans-serif, system-ui';
    context.textAlign = 'center';
    context.fillText(face.id, center.x, center.y);
  }

  drawCreases(frame);
  drawSeam(frame);
  renderSidePanel(frame);
}

function drawGrid(frame) {
  const { camera: cam } = frame;
  context.strokeStyle = '#1d3142';
  context.lineWidth = 1;
  const step = 1;
  for (let gx = -8; gx <= 8; gx += step) {
    const a = cam.project([gx, -4, 0]);
    const b = cam.project([gx, 4, 0]);
    context.beginPath();
    context.moveTo(a.x, a.y);
    context.lineTo(b.x, b.y);
    context.stroke();
  }
  for (let gy = -4; gy <= 4; gy += step) {
    const a = cam.project([-8, gy, 0]);
    const b = cam.project([8, gy, 0]);
    context.beginPath();
    context.moveTo(a.x, a.y);
    context.lineTo(b.x, b.y);
    context.stroke();
  }
}

function drawCreases(frame) {
  for (const crease of frame.creases) {
    context.beginPath();
    context.moveTo(crease.pa.x, crease.pa.y);
    context.lineTo(crease.pb.x, crease.pb.y);
    context.strokeStyle = COLORS.crease;
    context.lineWidth = 3;
    context.stroke();
  }
}

function drawSeam(frame) {
  const gap = frame.gap;
  if (!gap) return;
  const drawSeg = (seg, color) => {
    const a = frame.camera.project(seg[0]);
    const b = frame.camera.project(seg[1]);
    context.beginPath();
    context.moveTo(a.x, a.y);
    context.lineTo(b.x, b.y);
    context.strokeStyle = color;
    context.lineWidth = 2.5;
    context.setLineDash([7, 5]);
    context.stroke();
    context.setLineDash([]);
  };
  const color = gap.maxGap < 1e-6 ? COLORS.seam : COLORS.seamOpen;
  drawSeg(gap.segments.from, color);
  drawSeg(gap.segments.to, color);
  // 端点未合拢连线。
  for (let i = 0; i < 2; i += 1) {
    const a = frame.camera.project(gap.segments.from[i]);
    const b = frame.camera.project(gap.segments.to[i]);
    context.beginPath();
    context.moveTo(a.x, a.y);
    context.lineTo(b.x, b.y);
    context.strokeStyle = COLORS.crossing;
    context.lineWidth = 1.2;
    context.setLineDash([3, 4]);
    context.stroke();
    context.setLineDash([]);
  }
}

// ---------- 侧栏 ----------

const TYPE_LABEL = { adjacent: '折缝邻接', touch: '仅贴合', crossing: '真穿过' };

function renderSidePanel(frame) {
  contactList.innerHTML = '';
  const sorted = [...frame.contacts].sort((a, b) => {
    const rank = { crossing: 0, touch: 1, adjacent: 2 };
    return rank[a.type] - rank[b.type];
  });
  for (const contact of sorted) {
    const key = [contact.faceA, contact.faceB].sort().join('|');
    const li = document.createElement('li');
    li.className = contact.type === 'crossing' ? 'crossing-row' : '';
    if (key === frame.selectedContactKey) li.classList.add('selected');
    li.innerHTML = `<span>面 ${contact.faceA} ↔ 面 ${contact.faceB}</span>
      <span class="tag ${contact.type}">${TYPE_LABEL[contact.type]}</span>`;
    li.addEventListener('click', () => {
      preview.selectContact(key);
      render();
    });
    contactList.appendChild(li);
  }

  if (frame.selectedFace) {
    const involved = frame.contacts.filter((c) =>
      c.faceA === frame.selectedFace || c.faceB === frame.selectedFace);
    selectionPanel.innerHTML = `<strong>选中面：${frame.selectedFace}</strong><br>涉及 ${involved.length} 条面间关系：
      <ul>${involved.map((c) => {
        const other = c.faceA === frame.selectedFace ? c.faceB : c.faceA;
        return `<li>与面 ${other}：${TYPE_LABEL[c.type]}</li>`;
      }).join('')}</ul>`;
  } else {
    selectionPanel.textContent = '点击画布中的面或右侧关系行查看涉及哪些面';
  }

  if (frame.gap) {
    const g = frame.gap;
    const closed = g.maxGap < 1e-6;
    seamPanel.innerHTML = `
      <div class="metric"><span>接缝</span><b>${escapeHtml(g.seamId)}（${g.faceA} ↔ ${g.faceB}）</b></div>
      <div class="metric"><span>端点 1 间隙</span><b>${g.endpointGaps[0].toFixed(4)}</b></div>
      <div class="metric"><span>端点 2 间隙</span><b>${g.endpointGaps[1].toFixed(4)}</b></div>
      <div class="metric"><span>最大未合拢距离</span><b>${g.maxGap.toFixed(4)}</b></div>
      <div class="metric"><span>边中点间隙</span><b>${g.midGap.toFixed(4)}</b></div>
      <div class="metric"><span>自由边长度</span><b>${g.edgeLength.toFixed(4)}</b></div>
      <div class="${closed ? 'closed' : 'open'}">${closed ? '✓ 已完全合拢' : '○ 尚未合拢'}</div>`;
  } else {
    seamPanel.textContent = '该模型未指定 targetSeam';
  }
}

// ---------- 事件 ----------

progressInput.addEventListener('input', () => {
  if (!preview) return;
  const t = Number(progressInput.value) / 1000;
  preview.setProgress(t);
  progressLabel.textContent = `${(t * 100).toFixed(1)}%`;
  render();
});

playButton.addEventListener('click', () => {
  if (playTimer) {
    clearInterval(playTimer);
    playTimer = null;
    playButton.textContent = '▶';
    return;
  }
  playButton.textContent = '⏸';
  playTimer = setInterval(() => {
    if (!preview) return;
    let t = Number(progressInput.value) / 1000 + playDirection * 0.01;
    if (t >= 1) { t = 1; playDirection = -1; }
    if (t <= 0) { t = 0; playDirection = 1; }
    progressInput.value = Math.round(t * 1000);
    progressInput.dispatchEvent(new Event('input'));
  }, 30);
});

document.querySelectorAll('[data-sample]').forEach((button) => {
  button.addEventListener('click', () => loadSample(button.dataset.sample));
});

document.querySelector('#file-input').addEventListener('change', async (event) => {
  const file = event.target.files[0];
  if (!file) return;
  let json;
  try {
    json = JSON.parse(await file.text());
  } catch (error) {
    validationPanel.classList.remove('hidden');
    validationPanel.innerHTML = `<h2>导入失败</h2><ul><li>JSON 解析错误：${escapeHtml(error.message)}</li></ul>`;
    return;
  }
  loadModel(json, file.name);
});

// 相机轨道旋转与缩放。
let dragging = null;
canvas.addEventListener('pointerdown', (event) => {
  dragging = { x: event.clientX, y: event.clientY, yaw: preview?.view.yaw ?? 0, pitch: preview?.view.pitch ?? 0 };
  canvas.classList.add('dragging');
  canvas.setPointerCapture(event.pointerId);
});
canvas.addEventListener('pointermove', (event) => {
  if (!dragging || !preview) return;
  const dx = event.clientX - dragging.x;
  const dy = event.clientY - dragging.y;
  preview.setCamera({
    yaw: dragging.yaw + dx * 0.01,
    pitch: Math.min(1.4, Math.max(-1.4, dragging.pitch + dy * 0.01)),
  });
  render();
});
canvas.addEventListener('pointerup', (event) => {
  if (!dragging) return;
  const moved = Math.hypot(event.clientX - dragging.x, event.clientY - dragging.y);
  dragging = null;
  canvas.classList.remove('dragging');
  if (moved < 4 && preview) {
    const rect = canvas.getBoundingClientRect();
    const x = ((event.clientX - rect.left) / rect.width) * canvas.width;
    const y = ((event.clientY - rect.top) / rect.height) * canvas.height;
    const faceId = preview.pickFace(x, y);
    preview.selectFace(faceId);
    preview.selectContact(null);
    render();
  }
});
canvas.addEventListener('wheel', (event) => {
  if (!preview) return;
  event.preventDefault();
  const factor = event.deltaY > 0 ? 0.92 : 1.08;
  preview.setCamera({ zoom: Math.min(600, Math.max(20, preview.view.zoom * factor)) });
  render();
}, { passive: false });

// 默认载入正常合拢样例。
loadSample('clean-tube');
