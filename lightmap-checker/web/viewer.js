// 光照图排布预览器（自包含，无第三方依赖）。
// 纯函数（相机/命中/配色/drawScene）可被 Node 测试直接导入；
// mountViewer 负责 DOM 与交互。生成的 preview.html 会把本文件内联进单个 script。

export const MIN_SCALE = 0.08;
export const MAX_SCALE = 24;

export const PALETTE = [
  '#5eb1ff', '#7ee787', '#d2a8ff', '#ffa657', '#79c0ff',
  '#ff7b72', '#56d4dd', '#e3b341', '#bc8cff', '#6eeb83',
  '#f0883e', '#39c5cf',
];

export function stableHash01(text) {
  let h = 2166136261;
  const s = String(text);
  for (let i = 0; i < s.length; i += 1) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return ((h >>> 0) % 100000) / 100000;
}

export function moduleColor(moduleId) {
  return PALETTE[Math.floor(stableHash01(moduleId) * PALETTE.length) % PALETTE.length];
}

export function hexToRgba(hex, alpha) {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex);
  if (!m) return `rgba(94,177,255,${alpha})`;
  const n = parseInt(m[1], 16);
  const r = (n >> 16) & 255;
  const g = (n >> 8) & 255;
  const b = n & 255;
  return `rgba(${r},${g},${b},${alpha})`;
}

export function clamp(v, lo, hi) {
  return Math.min(hi, Math.max(lo, v));
}

export function createCamera() {
  return { scale: 1, tx: 0, ty: 0 };
}

/** 把整张图幅适配到视口（留 8% 边距）。 */
export function fitCamera(cam, width, height, atlasW, atlasH, margin = 0.92) {
  if (width <= 0 || height <= 0 || atlasW <= 0 || atlasH <= 0) return cam;
  cam.scale = Math.min(width / atlasW, height / atlasH) * margin;
  cam.tx = (width - atlasW * cam.scale) / 2;
  cam.ty = (height - atlasH * cam.scale) / 2;
  return cam;
}

/** 以屏幕点 (mx,my) 为锚点缩放，保持锚点下的图集坐标不动。 */
export function zoomAt(cam, mx, my, factor) {
  const ax = (mx - cam.tx) / cam.scale;
  const ay = (my - cam.ty) / cam.scale;
  cam.scale = clamp(cam.scale * factor, MIN_SCALE, MAX_SCALE);
  cam.tx = mx - ax * cam.scale;
  cam.ty = my - ay * cam.scale;
  return cam;
}

/** 让某个内容盒居中并放到合适放大倍数（小块也能放大到看见像素格）。 */
export function focusRect(cam, width, height, rect, { maxScale = 14, pad = 110 } = {}) {
  const scale = clamp(Math.min((width - pad) / rect.width, (height - pad) / rect.height), 0.25, maxScale);
  cam.scale = scale;
  cam.tx = width / 2 - (rect.x + rect.width / 2) * scale;
  cam.ty = height / 2 - (rect.y + rect.height / 2) * scale;
  return cam;
}

export function screenToAtlas(cam, sx, sy) {
  return [(sx - cam.tx) / cam.scale, (sy - cam.ty) / cam.scale];
}

export function atlasToScreen(cam, ax, ay) {
  return [ax * cam.scale + cam.tx, ay * cam.scale + cam.ty];
}

/** 点击命中：先命中实际斜边多边形，再退化为内容盒。 */
export function hitTestIsland(atlasX, atlasY, islands) {
  for (let i = islands.length - 1; i >= 0; i -= 1) {
    const island = islands[i];
    if (pointInPolygon(atlasX, atlasY, island.contour)) return island;
  }
  for (let i = islands.length - 1; i >= 0; i -= 1) {
    const r = islands[i].contentRect;
    if (atlasX >= r.x && atlasX <= r.x + r.width && atlasY >= r.y && atlasY <= r.y + r.height) {
      return islands[i];
    }
  }
  return null;
}

function pointInPolygon(px, py, polygon) {
  if (!Array.isArray(polygon) || polygon.length < 3) return false;
  let inside = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i, i += 1) {
    const [xi, yi] = polygon[i];
    const [xj, yj] = polygon[j];
    const dy = yj - yi === 0 ? Number.EPSILON : yj - yi;
    const intersect = yi > py !== yj > py && px < ((xj - xi) * (py - yi)) / dy + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

function drawGrid(ctx, sheet, cam, width, height, showGrid) {
  const X = (ax) => ax * cam.scale + cam.tx;
  const Y = (ay) => ay * cam.scale + cam.ty;
  const AW = sheet.width;
  const AH = sheet.height;

  // 主网格：每 64 纹素
  ctx.lineWidth = 1;
  ctx.strokeStyle = 'rgba(94,177,255,0.20)';
  ctx.beginPath();
  for (let x = 0; x <= AW; x += 64) {
    const sx = Math.round(X(x)) + 0.5;
    ctx.moveTo(sx, Y(0));
    ctx.lineTo(sx, Y(AH));
  }
  for (let y = 0; y <= AH; y += 64) {
    const sy = Math.round(Y(y)) + 0.5;
    ctx.moveTo(X(0), sy);
    ctx.lineTo(X(AW), sy);
  }
  ctx.stroke();

  if (!showGrid) return;

  // 次级网格：每 8 纹素，且屏幕间距足够时
  if (8 * cam.scale >= 10) {
    ctx.strokeStyle = 'rgba(160,190,235,0.10)';
    ctx.beginPath();
    for (let x = 0; x <= AW; x += 8) {
      if (x % 64 === 0) continue;
      const sx = Math.round(X(x)) + 0.5;
      ctx.moveTo(sx, Y(0));
      ctx.lineTo(sx, Y(AH));
    }
    for (let y = 0; y <= AH; y += 8) {
      if (y % 64 === 0) continue;
      const sy = Math.round(Y(y)) + 0.5;
      ctx.moveTo(X(0), sy);
      ctx.lineTo(X(AW), sy);
    }
    ctx.stroke();
  }

  // 逐纹素像素格：放大到每个纹素至少约 5 屏幕像素
  if (cam.scale >= 5) {
    const ax0 = Math.max(0, Math.floor((0 - cam.tx) / cam.scale));
    const ax1 = Math.min(AW, Math.ceil((width - cam.tx) / cam.scale));
    const ay0 = Math.max(0, Math.floor((0 - cam.ty) / cam.scale));
    const ay1 = Math.min(AH, Math.ceil((height - cam.ty) / cam.scale));
    ctx.strokeStyle = 'rgba(255,255,255,0.10)';
    ctx.beginPath();
    for (let x = ax0; x <= ax1; x += 1) {
      const sx = Math.round(X(x)) + 0.5;
      ctx.moveTo(sx, Y(ay0));
      ctx.lineTo(sx, Y(ay1));
    }
    for (let y = ay0; y <= ay1; y += 1) {
      const sy = Math.round(Y(y)) + 0.5;
      ctx.moveTo(X(ax0), sy);
      ctx.lineTo(X(ax1), sy);
    }
    ctx.stroke();
  }

  // 主网格坐标标签
  if (64 * cam.scale >= 46) {
    ctx.font = '10px ui-monospace, Menlo, monospace';
    ctx.fillStyle = 'rgba(190,205,230,0.6)';
    ctx.textBaseline = 'top';
    for (let x = 0; x <= AW; x += 64) {
      ctx.fillText(String(x), X(x) + 3, Y(0) + 2);
    }
    ctx.textBaseline = 'alphabetic';
  }
}

function traceContour(ctx, island, X, Y) {
  const pts = island.contour;
  if (!pts.length) return;
  ctx.beginPath();
  ctx.moveTo(X(pts[0][0]), Y(pts[0][1]));
  for (let i = 1; i < pts.length; i += 1) ctx.lineTo(X(pts[i][0]), Y(pts[i][1]));
  ctx.closePath();
}

function drawIsland(ctx, island, state, X, Y) {
  const { cam, selectedId, hoverId, opts } = state;
  const color = moduleColor(island.moduleId);
  const selected = island.instanceId === selectedId;
  const hovered = island.instanceId === hoverId;
  const fail = island.density?.status === 'fail';
  const rect = island.contentRect;
  const P = state.result.config.paddingTexels;

  // 间隔带（内容盒外扩 P 的约定净距区；相邻岛的间隔带恰好相接）
  if (opts.padding) {
    const bx = X(rect.x - P);
    const by = Y(rect.y - P);
    const bw = (rect.width + 2 * P) * cam.scale;
    const bh = (rect.height + 2 * P) * cam.scale;
    ctx.fillStyle = 'rgba(210,153,34,0.07)';
    ctx.fillRect(bx, by, bw, bh);
    ctx.save();
    ctx.setLineDash([5, 4]);
    ctx.strokeStyle = 'rgba(210,153,34,0.38)';
    ctx.lineWidth = 1;
    ctx.strokeRect(bx + 0.5, by + 0.5, bw - 1, bh - 1);
    ctx.restore();
  }

  // 整数内容盒虚线
  ctx.save();
  ctx.setLineDash([6, 4]);
  ctx.strokeStyle = 'rgba(255,255,255,0.45)';
  ctx.lineWidth = 1;
  ctx.strokeRect(X(rect.x) + 0.5, Y(rect.y) + 0.5, rect.width * cam.scale - 1, rect.height * cam.scale - 1);
  ctx.restore();

  if (opts.contour && island.contour.length >= 3) {
    traceContour(ctx, island, X, Y);
    ctx.fillStyle = hexToRgba(color, selected ? 0.42 : hovered ? 0.34 : 0.22);
    ctx.fill();

    if (selected) {
      ctx.save();
      ctx.shadowColor = 'rgba(255,211,61,0.8)';
      ctx.shadowBlur = 14;
      ctx.strokeStyle = '#ffd33d';
      ctx.lineWidth = 3;
      ctx.lineJoin = 'round';
      ctx.stroke();
      ctx.restore();
    } else {
      ctx.strokeStyle = fail ? '#ff6b63' : hexToRgba(color, 0.95);
      ctx.lineWidth = fail ? 2.2 : 1.7;
      ctx.lineJoin = 'round';
      ctx.stroke();
    }
  }

  // 顶点与对应 id（放大或选中时显示，直观核对旋转后的顶点对应）
  const showVertices = opts.contour && (cam.scale >= 2.4 || selected);
  if (showVertices) {
    const radius = clamp(cam.scale * 0.32, 2.2, 4.5);
    ctx.font = '10px ui-monospace, Menlo, monospace';
    ctx.textBaseline = 'bottom';
    for (const v of island.vertices) {
      const sx = X(v.atlasPixel[0]);
      const sy = Y(v.atlasPixel[1]);
      ctx.beginPath();
      ctx.arc(sx, sy, radius, 0, Math.PI * 2);
      ctx.fillStyle = selected ? '#ffd33d' : '#ffffff';
      ctx.fill();
      ctx.lineWidth = 1;
      ctx.strokeStyle = 'rgba(0,0,0,0.65)';
      ctx.stroke();
      if (cam.scale >= 5 || selected) {
        ctx.lineWidth = 3;
        ctx.strokeStyle = 'rgba(5,8,14,0.85)';
        ctx.strokeText(v.vertexId, sx + 6, sy - 4);
        ctx.fillStyle = selected ? '#ffe9a3' : 'rgba(235,242,255,0.92)';
        ctx.fillText(v.vertexId, sx + 6, sy - 4);
      }
    }
    ctx.textBaseline = 'alphabetic';
  }

  // 实例标签芯片
  if (opts.contour && cam.scale >= 0.45) {
    const label = island.instanceId;
    ctx.font = '10px ui-monospace, Menlo, monospace';
    const textW = ctx.measureText ? ctx.measureText(label).width : label.length * 6;
    const chipH = 17;
    const chipW = textW + 22;
    let cx = X(rect.x) + 5;
    let cy = Y(rect.y) + 5;
    if (cy + chipH > Y(rect.y + rect.height)) cy = Y(rect.y + rect.height) - chipH - 4;
    ctx.fillStyle = 'rgba(8,11,18,0.82)';
    ctx.strokeStyle = selected ? 'rgba(255,211,61,0.8)' : 'rgba(255,255,255,0.14)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.roundRect ? ctx.roundRect(cx, cy, chipW, chipH, 5) : ctx.rect(cx, cy, chipW, chipH);
    ctx.fill();
    ctx.stroke();
    ctx.beginPath();
    ctx.arc(cx + 9, cy + chipH / 2, 3.2, 0, Math.PI * 2);
    ctx.fillStyle = fail ? '#f85149' : color;
    ctx.fill();
    ctx.fillStyle = fail ? '#ffb4b0' : '#dbe4f2';
    ctx.textBaseline = 'middle';
    ctx.fillText(label, cx + 16, cy + chipH / 2 + 0.5);
    ctx.textBaseline = 'alphabetic';
  }
}

/** 纯绘制入口：给任意 Canvas 2D context（测试可用记录式假上下文）。 */
export function drawScene(ctx, state) {
  const { result, sheetIndex, cam, width, height } = state;
  ctx.fillStyle = '#0b0e14';
  ctx.fillRect(0, 0, width, height);

  const sheet = result.sheets?.[sheetIndex];
  if (!sheet) {
    ctx.fillStyle = '#93a0b8';
    ctx.font = '14px var(--sans), sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText('没有可显示的图幅（可能所有实例都未通过输入校验）', width / 2, height / 2);
    ctx.textAlign = 'left';
    return;
  }

  const X = (ax) => ax * cam.scale + cam.tx;
  const Y = (ay) => ay * cam.scale + cam.ty;

  // 图集底板
  ctx.fillStyle = '#10141d';
  ctx.fillRect(X(0), Y(0), sheet.width * cam.scale, sheet.height * cam.scale);

  ctx.save();
  ctx.beginPath();
  ctx.rect(X(0), Y(0), sheet.width * cam.scale, sheet.height * cam.scale);
  ctx.clip();

  drawGrid(ctx, sheet, cam, width, height, state.opts?.grid !== false);

  const islands = [...sheet.islands].sort((a, b) => {
    const sa = a.instanceId === state.selectedId ? 1 : 0;
    const sb = b.instanceId === state.selectedId ? 1 : 0;
    return sa - sb;
  });
  for (const island of islands) drawIsland(ctx, island, state, X, Y);

  ctx.restore();

  // 图幅外框
  ctx.strokeStyle = '#3a465c';
  ctx.lineWidth = 2;
  ctx.strokeRect(X(0) + 1, Y(0) + 1, sheet.width * cam.scale - 2, sheet.height * cam.scale - 2);
}

function el(html) {
  const wrapper = document.createElement('div');
  wrapper.innerHTML = html.trim();
  return wrapper.firstElementChild;
}

function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
  ));
}

/** 挂载完整预览应用到 root 元素。 */
export function mountViewer(root, result) {
  if (!root) throw new Error('mountViewer: root element required');
  const state = {
    result,
    sheetIndex: 0,
    cam: createCamera(),
    opts: { contour: true, padding: true, grid: true },
    selectedId: null,
    hoverId: null,
    width: 900,
    height: 600,
    fitted: false,
  };

  root.innerHTML = `
  <div class="lm-app">
    <header class="lm-header">
      <div class="lm-title">光照图排布检查预览<span class="lm-sub">${escapeHtml(result.inputName)} · ${result.config.atlasWidth}×${result.config.atlasHeight} · ${result.config.texelsPerMeter} t/m</span></div>
      <div class="lm-chips" id="lm-chips"></div>
    </header>
    <div class="lm-body">
      <section class="lm-stage">
        <div class="lm-toolbar">
          <div class="lm-sheet-tabs" id="lm-sheet-tabs"></div>
          <span class="lm-tool-sep"></span>
          <button class="lm-btn" id="lm-zoom-out" title="缩小 (-)">−</button>
          <button class="lm-btn" id="lm-zoom-in" title="放大 (+)">+</button>
          <button class="lm-btn" id="lm-fit" title="适配窗口 (0)">适配</button>
          <span class="lm-tool-sep"></span>
          <label class="lm-check"><input type="checkbox" id="lm-opt-contour" checked>轮廓/顶点</label>
          <label class="lm-check"><input type="checkbox" id="lm-opt-padding" checked>间隔带</label>
          <label class="lm-check"><input type="checkbox" id="lm-opt-grid" checked>像素格</label>
          <span class="lm-zoom-readout" id="lm-zoom-readout">100%</span>
        </div>
        <div class="lm-canvas-wrap" id="lm-canvas-wrap">
          <canvas class="lm-canvas" id="lm-canvas" tabindex="0" aria-label="光照图预览画布"></canvas>
          <div class="lm-canvas-hint">滚轮缩放 · 拖拽平移 · 点击/双击图块定位 · 键盘 +/−/0</div>
          <div class="lm-legend">
            <span><i style="background:#5eb1ff"></i>模块轮廓</span>
            <span><i style="background:#ffd33d"></i>选中</span>
            <span><i style="background:#f85149"></i>密度超差</span>
            <span><i style="background:rgba(210,153,34,.7)"></i>间隔带</span>
            <span><i style="background:rgba(255,255,255,.6)"></i>内容盒虚线</span>
          </div>
        </div>
      </section>
      <aside class="lm-side" id="lm-side">
        <section class="lm-section" id="lm-sec-detail">
          <h2>选中实例 <span class="lm-count" id="lm-detail-count"></span></h2>
          <div id="lm-detail"><div class="lm-empty">点击画布中的图块，或点击下方密度表行，查看图幅编号与逐顶点新 UV（原始 UV 原值保留）。</div></div>
        </section>
        <section class="lm-section" id="lm-sec-density">
          <h2>密度检查 <span class="lm-count" id="lm-density-count"></span></h2>
          <div id="lm-density"></div>
        </section>
        <section class="lm-section" id="lm-sec-unplaced">
          <h2>未排下图块 <span class="lm-count" id="lm-unplaced-count"></span></h2>
          <div id="lm-unplaced"></div>
        </section>
        <section class="lm-section" id="lm-sec-issues">
          <h2>输入校验问题 <span class="lm-count" id="lm-issues-count"></span></h2>
          <div id="lm-issues"></div>
        </section>
      </aside>
    </div>
  </div>`;

  const canvas = root.querySelector('#lm-canvas');
  const wrap = root.querySelector('#lm-canvas-wrap');
  const ctx = canvas.getContext('2d');
  const zoomReadout = root.querySelector('#lm-zoom-readout');

  // ---------- 头部 chips ----------
  const s = result.summary;
  const chips = [
    { text: `图幅 ${s.sheetUsedCount}/${s.maxSheets}`, cls: s.sheetUsedCount >= s.maxSheets ? 'is-warn' : 'is-ok', target: null },
    { text: `已排下 ${s.placedCount}`, cls: 'is-ok', target: null },
    { text: `未排下 ${s.unplacedCount}`, cls: s.unplacedCount ? 'is-bad' : '', target: 'lm-sec-unplaced' },
    { text: `密度超差 ${s.densityFailCount}`, cls: s.densityFailCount ? 'is-bad' : 'is-ok', target: 'lm-sec-density' },
    { text: `输入错误 ${s.errorIssueCount}`, cls: s.errorIssueCount ? 'is-bad' : 'is-ok', target: 'lm-sec-issues' },
    { text: `警告 ${s.warningIssueCount}`, cls: s.warningIssueCount ? 'is-warn' : '', target: 'lm-sec-issues' },
  ];
  root.querySelector('#lm-chips').innerHTML = chips.map((c) =>
    `<button class="lm-chip ${c.cls}" data-scroll="${c.target ?? ''}">${c.text}</button>`).join('');
  root.querySelector('#lm-chips').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-scroll]');
    if (!btn || !btn.dataset.scroll) return;
    root.querySelector(`#${btn.dataset.scroll}`)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  });

  // ---------- 图幅标签 ----------
  const tabsEl = root.querySelector('#lm-sheet-tabs');
  function syncTabs() {
    tabsEl.innerHTML = result.sheets.map((sheet, i) =>
      `<button class="lm-tab ${i === state.sheetIndex ? 'is-active' : ''}" data-sheet="${i}">图幅 #${sheet.sheetNumber}` +
      `<span class="lm-tab-count">${sheet.summary.islandCount}</span></button>`).join('');
  }
  tabsEl.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-sheet]');
    if (!btn) return;
    state.sheetIndex = Number(btn.dataset.sheet);
    state.selectedId = null;
    syncTabs();
    fitCurrent();
    renderDetail();
    updateDensitySelection();
    render();
  });
  syncTabs();

  // ---------- 渲染 ----------
  function resizeCanvas() {
    const dpr = window.devicePixelRatio || 1;
    const w = wrap.clientWidth;
    const h = wrap.clientHeight;
    if (w === 0 || h === 0) return;
    state.width = w;
    state.height = h;
    const bw = Math.round(w * dpr);
    const bh = Math.round(h * dpr);
    if (canvas.width !== bw || canvas.height !== bh) {
      canvas.width = bw;
      canvas.height = bh;
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }

  function render() {
    resizeCanvas();
    const sheet = result.sheets[state.sheetIndex];
    drawScene(ctx, state);
    zoomReadout.textContent = `${Math.round(state.cam.scale * 100)}%`;
    if (!state.fitted && sheet) {
      fitCamera(state.cam, state.width, state.height, sheet.width, sheet.height);
      state.fitted = true;
      drawScene(ctx, state);
      zoomReadout.textContent = `${Math.round(state.cam.scale * 100)}%`;
    }
  }

  function fitCurrent() {
    const sheet = result.sheets[state.sheetIndex];
    if (!sheet) return;
    resizeCanvas();
    fitCamera(state.cam, state.width, state.height, sheet.width, sheet.height);
    render();
  }

  const ro = new ResizeObserver(() => render());
  ro.observe(wrap);

  // ---------- 工具按钮 / 开关 ----------
  root.querySelector('#lm-zoom-in').addEventListener('click', () => {
    zoomAt(state.cam, state.width / 2, state.height / 2, 1.25); render();
  });
  root.querySelector('#lm-zoom-out').addEventListener('click', () => {
    zoomAt(state.cam, state.width / 2, state.height / 2, 0.8); render();
  });
  root.querySelector('#lm-fit').addEventListener('click', fitCurrent);
  for (const [key, id] of [['contour', 'lm-opt-contour'], ['padding', 'lm-opt-padding'], ['grid', 'lm-opt-grid']]) {
    root.querySelector(`#${id}`).addEventListener('change', (e) => {
      state.opts[key] = e.target.checked;
      render();
    });
  }

  // ---------- 画布交互 ----------
  function eventPos(e) {
    const r = canvas.getBoundingClientRect();
    return [e.clientX - r.left, e.clientY - r.top];
  }

  let drag = null;
  canvas.addEventListener('pointerdown', (e) => {
    canvas.focus({ preventScroll: true });
    canvas.setPointerCapture(e.pointerId);
    drag = { x: e.clientX, y: e.clientY, tx: state.cam.tx, ty: state.cam.ty, moved: false };
    canvas.classList.add('is-dragging');
  });
  canvas.addEventListener('pointermove', (e) => {
    const [mx, my] = eventPos(e);
    if (drag) {
      const dx = e.clientX - drag.x;
      const dy = e.clientY - drag.y;
      if (Math.abs(dx) + Math.abs(dy) > 4) drag.moved = true;
      state.cam.tx = drag.tx + dx;
      state.cam.ty = drag.ty + dy;
      render();
      return;
    }
    const sheet = result.sheets[state.sheetIndex];
    if (!sheet) return;
    const [ax, ay] = screenToAtlas(state.cam, mx, my);
    const hit = hitTestIsland(ax, ay, sheet.islands);
    const id = hit?.instanceId ?? null;
    if (id !== state.hoverId) {
      state.hoverId = id;
      canvas.classList.toggle('is-hover', !!id);
      render();
    }
  });
  function endDrag(e) {
    if (!drag) return;
    const wasClick = !drag.moved;
    drag = null;
    canvas.classList.remove('is-dragging');
    if (wasClick) {
      const [mx, my] = eventPos(e);
      selectAt(mx, my);
    }
  }
  canvas.addEventListener('pointerup', endDrag);
  canvas.addEventListener('pointercancel', () => { drag = null; canvas.classList.remove('is-dragging'); });
  canvas.addEventListener('pointerleave', () => {
    if (state.hoverId) { state.hoverId = null; canvas.classList.remove('is-hover'); render(); }
  });
  canvas.addEventListener('wheel', (e) => {
    e.preventDefault();
    const [mx, my] = eventPos(e);
    const factor = Math.exp(-e.deltaY * 0.0014);
    zoomAt(state.cam, mx, my, factor);
    render();
  }, { passive: false });
  canvas.addEventListener('dblclick', (e) => {
    const [mx, my] = eventPos(e);
    const [ax, ay] = screenToAtlas(state.cam, mx, my);
    const sheet = result.sheets[state.sheetIndex];
    const hit = sheet && hitTestIsland(ax, ay, sheet.islands);
    if (hit) focusInstance(hit.instanceId);
  });
  canvas.addEventListener('keydown', (e) => {
    const step = 48;
    if (e.key === '+' || e.key === '=') { zoomAt(state.cam, state.width / 2, state.height / 2, 1.25); render(); e.preventDefault(); }
    else if (e.key === '-') { zoomAt(state.cam, state.width / 2, state.height / 2, 0.8); render(); e.preventDefault(); }
    else if (e.key === '0') { fitCurrent(); e.preventDefault(); }
    else if (e.key === 'ArrowLeft') { state.cam.tx += step; render(); e.preventDefault(); }
    else if (e.key === 'ArrowRight') { state.cam.tx -= step; render(); e.preventDefault(); }
    else if (e.key === 'ArrowUp') { state.cam.ty += step; render(); e.preventDefault(); }
    else if (e.key === 'ArrowDown') { state.cam.ty -= step; render(); e.preventDefault(); }
    else if (e.key === 'Escape') { selectInstance(null); }
  });

  function selectAt(mx, my) {
    const sheet = result.sheets[state.sheetIndex];
    if (!sheet) return;
    const [ax, ay] = screenToAtlas(state.cam, mx, my);
    const hit = hitTestIsland(ax, ay, sheet.islands);
    selectInstance(hit ? hit.instanceId : null);
  }

  function selectInstance(id) {
    state.selectedId = id;
    render();
    renderDetail();
    updateDensitySelection();
  }

  function focusInstance(id) {
    const rec = result.instances.find((r) => r.instanceId === id && r.status === 'placed');
    if (!rec) return;
    state.sheetIndex = rec.sheetNumber - 1;
    state.selectedId = id;
    syncTabs();
    resizeCanvas();
    const island = result.sheets[state.sheetIndex].islands.find((i) => i.instanceId === id);
    if (island) focusRect(state.cam, state.width, state.height, island.contentRect);
    render();
    renderDetail();
    updateDensitySelection();
  }

  // ---------- 侧栏：密度表 ----------
  const densityEl = root.querySelector('#lm-density');
  root.querySelector('#lm-density-count').textContent =
    `${result.density.filter((d) => d.status === 'pass').length} 合格 / ${result.density.filter((d) => d.status === 'fail').length} 超差`;
  root.querySelector('#lm-density-count').classList.toggle('is-bad', result.summary.densityFailCount > 0);
  densityEl.innerHTML = result.density.length ? `
    <table class="lm-table">
      <thead><tr><th>实例 / 模块</th><th style="text-align:right">实测密度 / 偏差</th></tr></thead>
      <tbody>
        ${result.density.map((d) => `
          <tr class="lm-dens-row ${d.status === 'fail' ? 'is-fail' : ''}" data-id="${escapeHtml(d.instanceId)}"
              title="${escapeHtml(d.cause ?? `目标 ${d.targetTpm} t/m，实测 ${d.measuredTpm} t/m`)}"
              tabindex="0" role="button" aria-label="定位 ${escapeHtml(d.instanceId)}">
            <td>
              <div class="lm-dens-id">${escapeHtml(d.instanceId)}</div>
              <div class="lm-dens-mod">${escapeHtml(d.moduleId)} · ${escapeHtml(d.label ?? '')}</div>
            </td>
            <td style="text-align:right;white-space:nowrap">
              <span class="lm-badge ${d.status}">${d.measuredTpm} t/m</span>
              <div style="font-family:var(--mono);font-size:11px;color:${d.status === 'fail' ? 'var(--fail)' : 'var(--text-faint)'}">
                ${d.deviationPct > 0 ? '+' : ''}${d.deviationPct}%
              </div>
            </td>
          </tr>`).join('')}
      </tbody>
    </table>` : '<div class="lm-empty">没有可核算密度的有效实例。</div>';
  densityEl.addEventListener('click', (e) => {
    const row = e.target.closest('.lm-dens-row');
    if (row) focusInstance(row.dataset.id);
  });
  densityEl.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    const row = e.target.closest('.lm-dens-row');
    if (row) { e.preventDefault(); focusInstance(row.dataset.id); }
  });
  function updateDensitySelection() {
    densityEl.querySelectorAll('.lm-dens-row').forEach((row) => {
      row.classList.toggle('is-selected', row.dataset.id === state.selectedId);
    });
  }

  // ---------- 侧栏：未排下 ----------
  const unplacedEl = root.querySelector('#lm-unplaced');
  const unplacedCount = root.querySelector('#lm-unplaced-count');
  unplacedCount.textContent = String(result.unplaced.length);
  unplacedCount.classList.toggle('is-bad', result.unplaced.length > 0);
  unplacedEl.innerHTML = result.unplaced.length
    ? result.unplaced.map((u) => `
      <div class="lm-card is-bad">
        <div class="lm-card-head">
          <span class="lm-card-title">${escapeHtml(u.instanceId)}</span>
          <span class="lm-badge cap">${u.reason === 'sheet-capacity' ? '超出张数容量' : '图块超出图幅'}</span>
        </div>
        <div class="lm-card-body">模块 <span class="lm-reason">${escapeHtml(u.moduleId)}</span>${u.label ? ` · ${escapeHtml(u.label)}` : ''}<br>${escapeHtml(u.detail)}</div>
        <div class="lm-card-advice">建议：${u.reason === 'sheet-capacity'
          ? '提高 maxSheets / 图幅尺寸，或降低 texelsPerMeter、拆分批次后重新运行检查。'
          : '增大图幅或降低该模块的每米纹素数。'}</div>
      </div>`).join('')
    : '<div class="lm-empty">所有有效实例均在图幅容量内排下。</div>';

  // ---------- 侧栏：输入问题 ----------
  const issuesEl = root.querySelector('#lm-issues');
  root.querySelector('#lm-issues-count').textContent = String(result.issues.length);
  root.querySelector('#lm-issues-count').classList.toggle('is-bad', result.summary.errorIssueCount > 0);
  issuesEl.innerHTML = result.issues.length
    ? result.issues.map((i) => `
      <div class="lm-card ${i.level === 'error' ? 'is-bad' : 'is-warn'}">
        <div class="lm-card-head">
          <span class="lm-badge ${i.level === 'error' ? 'err' : 'warn'}">${i.level === 'error' ? '错误' : '警告'}</span>
          <span class="lm-badge info">${escapeHtml(i.code)}</span>
          <span class="lm-card-title">${escapeHtml(i.target)}</span>
        </div>
        <div class="lm-card-body">${escapeHtml(i.message)}</div>
        ${i.reason ? `<div class="lm-card-body" style="margin-top:3px">原因：${escapeHtml(i.reason)}</div>` : ''}
        ${i.suggestion ? `<div class="lm-card-advice">建议：${escapeHtml(i.suggestion)}</div>` : ''}
      </div>`).join('')
    : '<div class="lm-empty">输入校验未发现问题。</div>';

  // ---------- 侧栏：选中详情 + 顶点 UV ----------
  const detailEl = root.querySelector('#lm-detail');
  const detailCount = root.querySelector('#lm-detail-count');
  function renderDetail() {
    const rec = result.instances.find((r) => r.instanceId === state.selectedId);
    if (!rec || rec.status !== 'placed') {
      detailCount.textContent = '';
      detailEl.innerHTML = '<div class="lm-empty">点击画布中的图块，或点击下方密度表行，查看图幅编号与逐顶点新 UV（原始 UV 原值保留）。</div>';
      return;
    }
    detailCount.textContent = `图幅 #${rec.sheetNumber}`;
    const d = rec.density;
    detailEl.innerHTML = `
      <div class="lm-detail-head">
        <div>
          <div class="lm-detail-title">${escapeHtml(rec.label ?? rec.instanceId)}</div>
          <div class="lm-detail-id">${escapeHtml(rec.instanceId)} · 模块 ${escapeHtml(rec.moduleId)}</div>
        </div>
        <button class="lm-detail-close" id="lm-detail-close" title="取消选中 (Esc)">×</button>
      </div>
      <dl class="lm-meta-grid">
        <dt>图幅编号</dt><dd>#${rec.sheetNumber} / 上限 ${result.config.maxSheets}</dd>
        <dt>排样旋转</dt><dd>${rec.packRotationDeg}°（顶点随同一刚体变换对应）</dd>
        <dt>内容盒</dt><dd>x=${rec.contentRect.x}, y=${rec.contentRect.y}, ${rec.contentRect.width}×${rec.contentRect.height} px</dd>
        <dt>密度</dt><dd><span class="lm-badge ${d.status}">${d.measuredTpm} t/m</span> ${d.deviationPct > 0 ? '+' : ''}${d.deviationPct}%（目标 ${d.targetTpm}）</dd>
        ${rec.world ? `<dt>摆放位置</dt><dd>[${rec.world.position.map((n) => Number(n).toFixed(2)).join(', ')}]${rec.world.rotationDeg ? ` · 朝向 ${rec.world.rotationDeg}°` : ''}</dd>` : ''}
      </dl>
      <div class="lm-uv-wrap">
        <table class="lm-uv-table">
          <thead><tr><th>顶点</th><th>原始 UV（保留）</th><th>新光照 UV</th></tr></thead>
          <tbody>
            ${rec.vertices.map((v) => `
              <tr>
                <td>${escapeHtml(v.vertexId)}</td>
                <td class="lm-uv-old">${v.originalUv ? `${v.originalUv[0]}, ${v.originalUv[1]}` : '缺失'}</td>
                <td class="lm-uv-new">${v.lightmapUv ? `${v.lightmapUv[0]}, ${v.lightmapUv[1]}` : '—'}</td>
              </tr>`).join('')}
          </tbody>
        </table>
      </div>`;
    root.querySelector('#lm-detail-close')?.addEventListener('click', () => selectInstance(null));
  }

  // 首次绘制（fit 一次）
  render();
  renderDetail();
  updateDensitySelection();

  // 支持 location.hash 初始定位，例如 preview.html#focus=inst-gate-entry
  // （方便在评审/截图时直接跳到某个图块；file:// 下同样可用）
  try {
    const params = new URLSearchParams(location.hash.replace(/^#/, ''));
    const focusId = params.get('focus');
    if (focusId) focusInstance(focusId);
  } catch {
    /* hash 非法时忽略，停留在适配总览 */
  }
}

// 浏览器自动启动：优先使用内嵌数据（生成的 preview.html），否则从 out/pack-result.json 拉取（npm run serve）。
function boot() {
  const root = document.getElementById('lm-app');
  if (!root) return;
  const embedded = window.__PACK_RESULT__;
  if (embedded) {
    mountViewer(root, embedded);
    return;
  }
  fetch('../out/pack-result.json')
    .then((r) => {
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return r.json();
    })
    .then((result) => mountViewer(root, result))
    .catch((err) => {
      root.innerHTML = `<div class="lm-fatal">预览数据加载失败：${escapeHtml(err.message)}\n\n请先运行：node src/cli.js\n或直接打开生成的 out/preview.html（数据已内嵌，无需服务器）。</div>`;
    });
}

if (typeof document !== 'undefined') {
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
}
