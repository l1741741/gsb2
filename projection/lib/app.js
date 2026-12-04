/*!
 * Projection Blend Studio — 浏览器 UI 控制器（无依赖经典脚本）
 * 依赖全局 ProjCore（lib/core.js）。
 */
(function () {
  'use strict';
  const C = window.ProjCore;
  if (!C) {
    document.body.innerHTML = '<p style="padding:40px;color:#ff9aa4">核心库 lib/core.js 加载失败，请确认文件完整且通过本地服务器或直接打开 index.html。</p>';
    return;
  }
  const $ = (id) => document.getElementById(id);
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const clone = (o) => JSON.parse(JSON.stringify(o));

  // ---------------------------------------------------------------------------
  // 全局状态
  // ---------------------------------------------------------------------------
  const state = {
    mural: C.createSampleMural(),
    muralName: '内置样例：棋盘 + 灰条',
    rect: { ...C.SAMPLE_CALIBRATION.artwork.rectMm },
    lockAspect: true,
    projectors: clone(C.SAMPLE_CALIBRATION.projectors),
    mode: 'composite', // composite | A | B
    opts: { grid: true, overlap: true, scan: true, marks: true, thumbAlpha: false },
    scanY: 1200,
  };

  let committed = null;           // 最近一次通过校验的标定（渲染/导出唯一数据源）
  let committedValidation = null;
  let draftValidation = null;    // 当前编辑中的校验结果（用于红框/横幅）
  const parseErrors = new Set();  // 正在输入但无法解析的字段 key

  const view = { w: 0, h: 0, dpr: 1 };
  const cam = { ox: 0, oy: 0, k: 0.2 }; // 世界 mm → CSS px：sx=(wx-ox)*k

  let previewImages = null;
  let wallDual = null;           // 双机合成墙面缓冲（剖面用）
  let wallActive = null;         // 当前模式墙面缓冲（主画布用）
  let wallRaster = { w: 1100, h: 550 };
  const wallOff = document.createElement('canvas');
  const wallOffCtx = wallOff.getContext('2d');
  const thumbOff = { A: document.createElement('canvas'), B: document.createElement('canvas') };

  let handleHits = [];
  let drag = null;

  const lastExports = {}; // pid -> { blob }

  // ---------------------------------------------------------------------------
  // 小工具
  // ---------------------------------------------------------------------------
  let toastTimer = 0;
  function toast(msg) {
    const t = $('toast');
    t.textContent = msg;
    t.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => t.classList.remove('show'), 2600);
  }
  function setStatus(msg, kind) {
    $('statusText').textContent = msg;
    const pill = $('statusPill');
    pill.classList.toggle('busy', kind === 'busy');
    pill.classList.toggle('bad', kind === 'bad');
  }

  function workingCalib() {
    return {
      artwork: {
        widthPx: state.mural.width,
        heightPx: state.mural.height,
        rectMm: { ...state.rect },
        lockAspect: state.lockAspect,
      },
      projectors: state.projectors.map((p) => ({
        id: p.id, name: p.name, width: p.width, height: p.height,
        corners: p.corners.map((c) => ({ x: c.x, y: c.y })),
      })),
    };
  }

  function commitIfValid() {
    const calib = workingCalib();
    const v = C.validateCalibration(calib);
    draftValidation = v;
    if (v.ok && parseErrors.size === 0) {
      committed = C.cloneCalibration(calib);
      committedValidation = C.validateCalibration(committed);
      return true;
    }
    return false;
  }

  // ---------------------------------------------------------------------------
  // 表单构建与同步
  // ---------------------------------------------------------------------------
  function buildCornerForms() {
    ['A', 'B'].forEach((pid) => {
      const host = $('corners' + pid);
      host.innerHTML = '';
      C.CORNER_LABELS.forEach((label, i) => {
        const row = document.createElement('div');
        row.className = 'corner-row';
        row.innerHTML =
          `<span class="clabel">${C.CORNER_SHORT[i]}<small>${label.split(' ')[0]}</small></span>` +
          `<input type="number" step="1" data-pid="${pid}" data-idx="${i}" data-axis="x" data-key="${pid}-c${i}-x" aria-label="${pid} 角 ${C.CORNER_SHORT[i]} X（mm）">` +
          `<input type="number" step="1" data-pid="${pid}" data-idx="${i}" data-axis="y" data-key="${pid}-c${i}-y" aria-label="${pid} 角 ${C.CORNER_SHORT[i]} Y（mm）">`;
        host.appendChild(row);
      });
      host.querySelectorAll('input').forEach((inp) => {
        inp.addEventListener('input', () => {
          const key = inp.dataset.key;
          const val = Number(inp.value);
          if (inp.value.trim() === '' || !Number.isFinite(val)) {
            parseErrors.add(key);
            inp.classList.add('invalid');
            refresh();
            return;
          }
          parseErrors.delete(key);
          inp.classList.remove('invalid');
          const p = state.projectors.find((q) => q.id === inp.dataset.pid);
          p.corners[+inp.dataset.idx][inp.dataset.axis] = val;
          refresh();
        });
      });
    });
  }

  function fillFormFromCalib(calib) {
    $('rectX').value = Math.round(calib.artwork.rectMm.x * 10) / 10;
    $('rectY').value = Math.round(calib.artwork.rectMm.y * 10) / 10;
    $('rectW').value = Math.round(calib.artwork.rectMm.w * 10) / 10;
    $('rectH').value = Math.round(calib.artwork.rectMm.h * 10) / 10;
    $('lockAspect').checked = calib.artwork.lockAspect !== false;
    state.lockAspect = calib.artwork.lockAspect !== false;
    calib.projectors.forEach((p) => {
      $(p.id + '-w').value = p.width;
      $(p.id + '-h').value = p.height;
      p.corners.forEach((c, i) => {
        document.querySelector(`input[data-key="${p.id}-c${i}-x"]`).value = Math.round(c.x * 10) / 10;
        document.querySelector(`input[data-key="${p.id}-c${i}-y"]`).value = Math.round(c.y * 10) / 10;
      });
      $('thumb' + p.id + 'Cap').textContent = `${p.id} · ${p.width}×${p.height}`;
    });
    syncScanRange();
  }

  function syncScanRange() {
    const r = state.rect;
    const sl = $('scanY');
    sl.min = String(Math.round(r.y));
    sl.max = String(Math.round(r.y + r.h));
    state.scanY = C.clamp(state.scanY, r.y, r.y + r.h);
    sl.value = String(Math.round(state.scanY));
    $('scanYVal').textContent = `${Math.round(state.scanY)} mm`;
  }

  // ---------------------------------------------------------------------------
  // 渲染调度
  // ---------------------------------------------------------------------------
  let frameQueued = false;
  let rebuildNeeded = true;
  function schedule(rebuild) {
    if (rebuild !== false) rebuildNeeded = true;
    if (!frameQueued) {
      frameQueued = true;
      requestAnimationFrame(() => {
        frameQueued = false;
        if (rebuildNeeded) {
          rebuildCaches();
          rebuildNeeded = false;
        }
        drawStage();
        drawProfile();
      });
    }
  }
  function refresh() {
    const committedNow = commitIfValid();
    renderValidationPanels();
    renderStats();
    schedule(true);
    if (!committedNow) {
      setStatus('存在无效标定，预览仍使用上一次可用结果', 'bad');
    } else {
      setStatus('标定已更新，预览与导出同步', 'ok');
    }
  }

  // ---------------------------------------------------------------------------
  // 画布尺寸 / 相机
  // ---------------------------------------------------------------------------
  const wrap = $('stageWrap');
  const canvas = $('wallCanvas');
  const ctx = canvas.getContext('2d');

  function resizeCanvas() {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    view.w = wrap.clientWidth;
    view.h = wrap.clientHeight;
    view.dpr = dpr;
    canvas.width = Math.max(1, Math.round(view.w * dpr));
    canvas.height = Math.max(1, Math.round(view.h * dpr));
  }

  function worldBounds() {
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    const add = (x, y) => { minX = Math.min(minX, x); minY = Math.min(minY, y); maxX = Math.max(maxX, x); maxY = Math.max(maxY, y); };
    const r = state.rect;
    [[r.x, r.y], [r.x + r.w, r.y], [r.x + r.w, r.y + r.h], [r.x, r.y + r.h]].forEach(([x, y]) => add(x, y));
    state.projectors.forEach((p) => p.corners.forEach((c) => add(c.x, c.y)));
    return { minX, minY, maxX, maxY };
  }

  function fitCamera() {
    resizeCanvas();
    const b = worldBounds();
    const pad = 160;
    const bw = Math.max(1, b.maxX - b.minX + pad * 2);
    const bh = Math.max(1, b.maxY - b.minY + pad * 2);
    cam.k = Math.min(view.w / bw, view.h / bh);
    const cx = (b.minX + b.maxX) / 2;
    const cy = (b.minY + b.maxY) / 2;
    cam.ox = cx - view.w / (2 * cam.k);
    cam.oy = cy - view.h / (2 * cam.k);
  }

  const w2s = (x, y) => ({ x: (x - cam.ox) * cam.k, y: (y - cam.oy) * cam.k });
  function s2w(sx, sy) { return { x: cam.ox + sx / cam.k, y: cam.oy + sy / cam.k }; }
  function eventCssPos(e) {
    const r = canvas.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  }

  // ---------------------------------------------------------------------------
  // 缓存重建：预览分辨率投影机图 + 墙面合成
  // ---------------------------------------------------------------------------
  function rebuildCaches() {
    const calib = committed || workingCalib();
    const maxDim = 720;
    previewImages = calib.projectors.map((p) => {
      const scale = Math.min(1, maxDim / Math.max(p.width, p.height));
      const w = Math.max(1, Math.round(p.width * scale));
      const h = Math.max(1, Math.round(p.height * scale));
      return { pid: p.id, image: C.renderProjectorImage(state.mural, calib, p.id, { width: w, height: h }) };
    });

    const r = calib.artwork.rectMm;
    wallRaster.w = 1100;
    wallRaster.h = Math.max(1, Math.round((wallRaster.w * r.h) / r.w));
    const common = { markUncovered: state.opts.marks };
    wallDual = C.compositeWall(calib, r, wallRaster.w, wallRaster.h, previewImages, common);
    if (state.mode === 'composite') {
      wallActive = wallDual;
    } else {
      wallActive = C.compositeWall(calib, r, wallRaster.w, wallRaster.h, previewImages,
        { activeIds: [state.mode], markUncovered: state.opts.marks });
    }
    drawThumbs();
  }

  // ---------------------------------------------------------------------------
  // 主舞台绘制
  // ---------------------------------------------------------------------------
  function drawStage() {
    if (!view.w) resizeCanvas();
    ctx.setTransform(view.dpr, 0, 0, view.dpr, 0, 0);
    ctx.fillStyle = '#1b222c';
    ctx.fillRect(0, 0, view.w, view.h);

    if (state.opts.grid) drawGrid();
    drawWallImage();
    drawMuralRect();
    if (state.opts.overlap && committedValidation && committedValidation.intersection.length >= 3) {
      drawPolygonWorld(committedValidation.intersection, 'rgba(87,230,255,0.10)', 'rgba(87,230,255,0.75)', 1.4, [6, 5]);
      const area = committedValidation.overlapArea;
      const c = polygonCentroid(committedValidation.intersection);
      if (c) drawWorldLabel(c.x, c.y, `重叠 ${(area / 1e6).toFixed(2)} m²`, '#9ff3ff', 11);
    }
    drawProjectorQuads();
    if (state.opts.scan) drawScanline();
    drawHandles();
    drawInvalidDraftOverlay();
  }

  function drawGrid() {
    const x0 = cam.ox, y0 = cam.oy;
    const x1 = cam.ox + view.w / cam.k, y1 = cam.oy + view.h / cam.k;
    ctx.lineWidth = 1;
    if (cam.k * 100 >= 5) {
      ctx.strokeStyle = 'rgba(150,185,220,0.055)';
      ctx.beginPath();
      for (let x = Math.ceil(x0 / 100) * 100; x <= x1; x += 100) {
        if (Math.round(x) % 500 === 0) continue;
        const sx = Math.round(w2s(x, 0).x) + 0.5;
        ctx.moveTo(sx, 0); ctx.lineTo(sx, view.h);
      }
      for (let y = Math.ceil(y0 / 100) * 100; y <= y1; y += 100) {
        if (Math.round(y) % 500 === 0) continue;
        const sy = Math.round(w2s(0, y).y) + 0.5;
        ctx.moveTo(0, sy); ctx.lineTo(view.w, sy);
      }
      ctx.stroke();
    }
    ctx.strokeStyle = 'rgba(150,185,220,0.13)';
    ctx.beginPath();
    for (let x = Math.ceil(x0 / 500) * 500; x <= x1; x += 500) {
      const sx = Math.round(w2s(x, 0).x) + 0.5;
      ctx.moveTo(sx, 0); ctx.lineTo(sx, view.h);
    }
    for (let y = Math.ceil(y0 / 500) * 500; y <= y1; y += 500) {
      const sy = Math.round(w2s(0, y).y) + 0.5;
      ctx.moveTo(0, sy); ctx.lineTo(view.w, sy);
    }
    ctx.stroke();
    ctx.font = '10px ' + getMono();
    ctx.fillStyle = 'rgba(165,190,215,0.6)';
    for (let x = Math.ceil(x0 / 1000) * 1000; x <= x1; x += 1000) {
      const s = w2s(x, y0);
      ctx.fillText(`${x}`, s.x + 3, view.h - 6);
    }
  }
  function getMono() { return 'ui-monospace, Menlo, Consolas, monospace'; }

  function drawWallImage() {
    if (!wallActive) return;
    if (wallOff.width !== wallActive.width || wallOff.height !== wallActive.height) {
      wallOff.width = wallActive.width;
      wallOff.height = wallActive.height;
    }
    wallOffCtx.putImageData(new ImageData(wallActive.data, wallActive.width, wallActive.height), 0, 0);
    const r = committed.artwork.rectMm;
    const p0 = w2s(r.x, r.y);
    const dw = r.w * cam.k, dh = r.h * cam.k;
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(wallOff, p0.x, p0.y, dw, dh);
  }

  function drawMuralRect() {
    const r = committed.artwork.rectMm;
    const p0 = w2s(r.x, r.y);
    ctx.save();
    ctx.strokeStyle = 'rgba(255,255,255,0.55)';
    ctx.lineWidth = 1.5;
    ctx.setLineDash([]);
    ctx.strokeRect(p0.x, p0.y, r.w * cam.k, r.h * cam.k);
    ctx.restore();
    drawWorldLabel(r.x, r.y, `壁画墙面 ${Math.round(r.w)}×${Math.round(r.h)} mm`, 'rgba(230,240,250,0.92)', 11, true);
  }

  function drawPolygonWorld(poly, fill, stroke, lineWidth, dash) {
    if (!poly || poly.length < 3) return;
    ctx.beginPath();
    poly.forEach((p, i) => {
      const s = w2s(p.x, p.y);
      if (i === 0) ctx.moveTo(s.x, s.y); else ctx.lineTo(s.x, s.y);
    });
    ctx.closePath();
    if (fill) { ctx.fillStyle = fill; ctx.fill(); }
    if (stroke) {
      ctx.save();
      ctx.strokeStyle = stroke; ctx.lineWidth = lineWidth;
      if (dash) ctx.setLineDash(dash);
      ctx.stroke();
      ctx.restore();
    }
  }

  function polygonCentroid(poly) {
    if (!poly || !poly.length) return null;
    let x = 0, y = 0;
    poly.forEach((p) => { x += p.x; y += p.y; });
    return { x: x / poly.length, y: y / poly.length };
  }

  function drawWorldLabel(wx, wy, text, color, size, bg) {
    const s = w2s(wx, wy);
    ctx.save();
    ctx.font = `600 ${size}px ui-sans-serif, "PingFang SC", system-ui, sans-serif`;
    const w = ctx.measureText(text).width;
    let tx = s.x + 8, ty = s.y - 8;
    if (tx + w + 12 > view.w) tx = s.x - w - 12;
    if (ty < 14) ty = s.y + 18;
    if (bg) {
      ctx.fillStyle = 'rgba(10,16,24,0.72)';
      roundRect(tx - 6, ty - size - 3, w + 12, size + 9, 6);
      ctx.fill();
    }
    ctx.lineWidth = 3;
    ctx.strokeStyle = 'rgba(0,0,0,0.55)';
    ctx.strokeText(text, tx, ty);
    ctx.fillStyle = color;
    ctx.fillText(text, tx, ty);
    ctx.restore();
  }

  function roundRect(x, y, w, h, r) {
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.arcTo(x + w, y, x + w, y + h, r);
    ctx.arcTo(x + w, y + h, x, y + h, r);
    ctx.arcTo(x, y + h, x, y, r);
    ctx.arcTo(x, y, x + w, y, r);
    ctx.closePath();
  }

  const PID_COLOR = { A: '#4da3ff', B: '#ff9d3c' };

  function drawProjectorQuads() {
    committed.projectors.forEach((p) => {
      const inactive = state.mode !== 'composite' && state.mode !== p.id;
      const color = PID_COLOR[p.id];
      drawPolygonWorld(p.corners,
        inactive ? 'rgba(255,255,255,0.02)' : hexA(color, 0.09),
        inactive ? 'rgba(180,200,220,0.30)' : color,
        inactive ? 1.4 : 2.4,
        inactive ? [5, 5] : null);
    });
  }

  function hexA(hex, a) {
    const n = parseInt(hex.slice(1), 16);
    return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a})`;
  }

  function drawScanline() {
    const r = committed.artwork.rectMm;
    const y = C.clamp(state.scanY, r.y, r.y + r.h);
    const a = w2s(r.x, y);
    const b = w2s(r.x + r.w, y);
    ctx.save();
    ctx.strokeStyle = 'rgba(255,228,94,0.95)';
    ctx.lineWidth = 2;
    ctx.setLineDash([9, 6]);
    ctx.beginPath(); ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y); ctx.stroke();
    ctx.setLineDash([]);
    ctx.fillStyle = '#ffe45e';
    [a, b].forEach((p) => { ctx.beginPath(); ctx.arc(p.x, p.y, 4, 0, Math.PI * 2); ctx.fill(); });
    ctx.restore();
    drawWorldLabel(r.x + r.w, y, `剖面 Y=${Math.round(y)} mm（可拖动）`, '#ffe45e', 11, true);
  }

  function drawHandles() {
    handleHits = [];
    state.projectors.forEach((p) => {
      const per = draftValidation && draftValidation.per.find((q) => q.id === p.id);
      const invalid = draftValidation && !draftValidation.ok && per && per.errors.length > 0;
      p.corners.forEach((c, i) => {
        const s = w2s(c.x, c.y);
        const color = invalid ? '#ff5d6c' : PID_COLOR[p.id];
        handleHits.push({ pid: p.id, idx: i, x: s.x, y: s.y });
        ctx.save();
        ctx.beginPath(); ctx.arc(s.x, s.y, 7.5, 0, Math.PI * 2);
        ctx.fillStyle = color; ctx.fill();
        ctx.lineWidth = 2; ctx.strokeStyle = 'rgba(255,255,255,0.92)'; ctx.stroke();
        ctx.beginPath(); ctx.arc(s.x, s.y, 2.4, 0, Math.PI * 2);
        ctx.fillStyle = 'rgba(10,16,24,0.85)'; ctx.fill();
        ctx.restore();
        ctx.save();
        ctx.font = '700 10.5px ' + getMono();
        const txt = `${p.id}${C.CORNER_SHORT[i]}`;
        const tx = s.x + 10, ty = s.y - 10;
        ctx.lineWidth = 3; ctx.strokeStyle = 'rgba(0,0,0,0.7)';
        ctx.strokeText(txt, tx, ty);
        ctx.fillStyle = invalid ? '#ffb3ba' : '#ffffff';
        ctx.fillText(txt, tx, ty);
        ctx.restore();
      });
    });
  }

  function drawInvalidDraftOverlay() {
    if (!draftValidation || draftValidation.ok) return;
    draftValidation.per.forEach((v) => {
      if (!v.errors.length) return;
      const p = state.projectors.find((q) => q.id === v.id);
      if (!p) return;
      drawPolygonWorld(p.corners, 'rgba(255,93,108,0.06)', '#ff5d6c', 3, [10, 6]);
    });
  }

  // ---------------------------------------------------------------------------
  // 缩略图
  // ---------------------------------------------------------------------------
  function drawThumbs() {
    if (!previewImages) return;
    const checker = makeCheckerPattern();
    ['A', 'B'].forEach((pid) => {
      const entry = previewImages.find((e) => e.pid === pid);
      if (!entry) return;
      const img = entry.image;
      const tc = $('thumb' + pid);
      if (tc.width !== img.width) { tc.width = img.width; tc.height = img.height; }
      const tctx = tc.getContext('2d');
      tctx.clearRect(0, 0, tc.width, tc.height);
      if (state.opts.thumbAlpha) {
        const id = tctx.createImageData(img.width, img.height);
        for (let i = 0; i < img.data.length; i += 4) {
          const v = img.data[i + 3];
          id.data[i] = v; id.data[i + 1] = v; id.data[i + 2] = v; id.data[i + 3] = 255;
        }
        tctx.putImageData(id, 0, 0);
      } else {
        tctx.fillStyle = checker;
        tctx.fillRect(0, 0, tc.width, tc.height);
        const off = thumbOff[pid];
        if (off.width !== img.width) { off.width = img.width; off.height = img.height; }
        thumbOff[pid].getContext('2d').putImageData(new ImageData(img.data, img.width, img.height), 0, 0);
        tctx.drawImage(off, 0, 0);
      }
    });
  }
  let checkerPattern = null;
  function makeCheckerPattern() {
    if (checkerPattern) return checkerPattern;
    const c = document.createElement('canvas');
    c.width = 16; c.height = 16;
    const x = c.getContext('2d');
    x.fillStyle = '#2b3542'; x.fillRect(0, 0, 16, 16);
    x.fillStyle = '#3a4757';
    x.fillRect(0, 0, 8, 8); x.fillRect(8, 8, 8, 8);
    checkerPattern = ctx.createPattern(c, 'repeat');
    return checkerPattern;
  }

  // ---------------------------------------------------------------------------
  // 亮度剖面曲线
  // ---------------------------------------------------------------------------
  function drawProfile() {
    const pc = $('profileCanvas');
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const cw = pc.clientWidth || 600;
    const ch = 132;
    if (pc.width !== Math.round(cw * dpr)) { pc.width = Math.round(cw * dpr); pc.height = Math.round(ch * dpr); }
    const pctx = pc.getContext('2d');
    pctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    pctx.clearRect(0, 0, cw, ch);
    pctx.fillStyle = '#0e1620'; pctx.fillRect(0, 0, cw, ch);

    const L = 38, R = 12, T = 10, B = 20;
    const pw = cw - L - R, ph = ch - T - B;
    const r = committed.artwork.rectMm;
    const yMm = C.clamp(state.scanY, r.y, r.y + r.h);
    const N = 520;

    // 区域底色
    const zoneColors = { A: 'rgba(77,163,255,0.16)', overlap: 'rgba(87,230,255,0.20)', B: 'rgba(255,157,60,0.16)', none: 'rgba(255,93,108,0.13)' };
    for (let k = 0; k < N; k++) {
      const xMm = r.x + ((k + 0.5) / N) * r.w;
      const z = C.zoneAt(xMm, yMm, committed);
      pctx.fillStyle = zoneColors[z] || zoneColors.none;
      pctx.fillRect(L + (k / N) * pw, T, pw / N + 1, ph);
    }

    // 网格与纵轴
    pctx.font = '10px ' + getMono();
    pctx.textAlign = 'right';
    [0, 64, 128, 192, 255].forEach((v) => {
      const y = T + ph - (v / 255) * ph;
      pctx.strokeStyle = 'rgba(160,190,220,0.12)';
      pctx.beginPath(); pctx.moveTo(L, y + 0.5); pctx.lineTo(L + pw, y + 0.5); pctx.stroke();
      pctx.fillStyle = 'rgba(160,185,210,0.7)';
      pctx.fillText(String(v), L - 6, y + 3);
    });
    pctx.textAlign = 'center';
    [0, 0.25, 0.5, 0.75, 1].forEach((t) => {
      const x = L + t * pw;
      pctx.fillStyle = 'rgba(160,185,210,0.6)';
      pctx.fillText(`${Math.round(r.x + t * r.w)}`, x, ch - 6);
    });
    pctx.textAlign = 'left';

    if (!wallDual) return;
    const rowJ = C.clamp(Math.round(((yMm - r.y) / r.h) * wallDual.height - 0.5), 0, wallDual.height - 1);
    const compRow = C.rowLuminance(wallDual, rowJ);
    const refRow = C.muralRowLuminance(state.mural, committed, yMm, N);

    const plotLine = (values, color, width, dash) => {
      pctx.save();
      pctx.strokeStyle = color; pctx.lineWidth = width;
      if (dash) pctx.setLineDash(dash);
      pctx.beginPath();
      for (let k = 0; k < N; k++) {
        const ri = Math.min(compRow.length - 1, Math.floor((k / (N - 1)) * (compRow.length - 1)));
        const v = values === 'comp' ? compRow[ri] : refRow[k];
        if (!Number.isFinite(v)) continue;
        const x = L + (k / (N - 1)) * pw;
        const y = T + ph - C.clamp(v, 0, 255) / 255 * ph;
        if (k === 0) pctx.moveTo(x, y); else pctx.lineTo(x, y);
      }
      pctx.stroke();
      pctx.restore();
    };
    plotLine('ref', 'rgba(255,255,255,0.65)', 1.2, [5, 4]);
    plotLine('comp', '#5ef2a0', 2);

    // 统计
    let sum = 0, max = 0, n = 0, ovSum = 0, ovN = 0, ovMax = 0;
    for (let k = 0; k < N; k++) {
      const ri = Math.min(compRow.length - 1, Math.floor((k / (N - 1)) * (compRow.length - 1)));
      const cv = compRow[ri], rv = refRow[k];
      if (!Number.isFinite(cv) || !Number.isFinite(rv)) continue;
      const xMm = r.x + ((k + 0.5) / N) * r.w;
      const z = C.zoneAt(xMm, yMm, committed);
      const d = Math.abs(cv - rv);
      sum += d; max = Math.max(max, d); n++;
      if (z === 'overlap') { ovSum += d; ovN++; ovMax = Math.max(ovMax, d); }
    }
    $('profileStats').textContent =
      `Y=${Math.round(yMm)} mm：合成 vs 原壁画 平均偏差 ${(sum / Math.max(1, n)).toFixed(2)} 级 / 最大 ${max.toFixed(1)} 级` +
      `　｜　重叠带内平均偏差 ${(ovSum / Math.max(1, ovN)).toFixed(2)} 级 / 最大 ${ovMax.toFixed(1)} 级` +
      `　｜　曲线应与白色虚线重合：重叠带不应出现整体抬升（亮一截）`;
  }

  // ---------------------------------------------------------------------------
  // 校验面板 / 统计
  // ---------------------------------------------------------------------------
  function renderValidationPanels() {
    const v = draftValidation;
    const banner = $('validBanner');
    const lines = [];
    ['A', 'B'].forEach((pid) => {
      const cv = v.per.find((q) => q.id === pid);
      const card = $('card' + pid);
      const errEl = $('err' + pid);
      const okEl = $('ok' + pid);
      card.classList.toggle('invalid', !!(cv && cv.errors.length));
      errEl.innerHTML = (cv && cv.errors.length)
        ? cv.errors.map((e) => `<li>${escapeHtml(e)}</li>`).join('') : '';
      okEl.textContent = cv && !cv.errors.length
        ? `✓ 有效：面积 ${(cv.area / 1e6).toFixed(3)} m²，最近角距 ${cv.minGap.toFixed(0)} mm` : '';
      if (cv && cv.errors.length) lines.push(`<b>投影机 ${pid}</b>：${cv.errors.map(escapeHtml).join('；')}`);
    });
    if (parseErrors.size) {
      lines.push(`<b>输入</b>：存在无法解析的坐标/分辨率数值，请补全为数字`);
    }
    const summary = $('validationSummary');
    const warns = v.warnings.length
      ? v.warnings.map((w) => `<div class="warn-line">⚠ ${escapeHtml(w)}</div>`).join('') : '';
    if (v.ok && parseErrors.size === 0) {
      summary.innerHTML =
        `<div class="vrow"><span class="vchip pass">有效</span><span>两台四边形均为合法凸四边形；重叠面积 ` +
        `<b style="color:var(--cyan);font-family:var(--mono)">${(v.overlapArea / 1e6).toFixed(3)} m²</b>，交接权重已生成。</span></div>${warns}`;
      banner.classList.remove('show');
    } else {
      summary.innerHTML =
        `<div class="vrow"><span class="vchip fail">无效</span><span>以下设置未被采用，预览与导出继续使用上一次可用标定。</span></div>` +
        lines.map((l) => `<div class="warn-line" style="color:#ff9aa4">${l}</div>`).join('') + warns;
      banner.innerHTML = lines.join('<br>') + '<br><span style="color:#ffc9cf">已保住上一次可用结果；把红色角点拖回合法位置或修正数值即可恢复。</span>';
      banner.classList.add('show');
    }
  }
  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
  }

  function renderStats() {
    if (!committed) return;
    const st = C.coverageStats(committed, 240, 120);
    const v = committedValidation;
    const aArea = v.per[0].area / 1e6;
    const bArea = v.per[1].area / 1e6;
    const covPct = (st.coverageFraction * 100).toFixed(1);
    const unCov = (st.uncoveredAreaMm2 / 1e6).toFixed(2);
    const cls = st.coverageFraction < 0.98 ? 'warn' : 'good';
    $('statsBox').innerHTML = `
      <div class="stat"><div class="k">壁画被覆盖</div><div class="v ${cls}">${covPct}%</div></div>
      <div class="stat"><div class="k">未覆盖墙面</div><div class="v ${st.none > 0 ? 'bad' : 'good'}">${unCov} m²</div></div>
      <div class="stat"><div class="k">重叠带面积</div><div class="v" style="color:var(--cyan)">${(v.overlapArea / 1e6).toFixed(3)} m²</div></div>
      <div class="stat"><div class="k">A / B 四边形面积</div><div class="v" style="font-size:12.5px">${aArea.toFixed(2)} / ${bArea.toFixed(2)} m²</div></div>`;
  }

  // ---------------------------------------------------------------------------
  // 指针交互
  // ---------------------------------------------------------------------------
  canvas.addEventListener('pointerdown', (e) => {
    canvas.setPointerCapture(e.pointerId);
    const css = eventCssPos(e);
    // 1) 角点
    let best = null, bestD = 13;
    handleHits.forEach((h) => {
      const d = Math.hypot(h.x - css.x, h.y - css.y);
      if (d < bestD) { bestD = d; best = h; }
    });
    if (best) {
      drag = { type: 'corner', pid: best.pid, idx: best.idx, pointerId: e.pointerId };
      canvas.style.cursor = 'grabbing';
      return;
    }
    // 2) 剖面线
    if (state.opts.scan && committed) {
      const r = committed.artwork.rectMm;
      const sy = w2s(0, state.scanY).y;
      const x0 = w2s(r.x, 0).x, x1 = w2s(r.x + r.w, 0).x;
      if (Math.abs(css.y - sy) <= 10 && css.x >= x0 - 6 && css.x <= x1 + 6) {
        drag = { type: 'scan', pointerId: e.pointerId };
        canvas.style.cursor = 'ns-resize';
        updateScanFromCss(css);
        return;
      }
    }
    // 3) 平移
    drag = { type: 'pan', startX: e.clientX, startY: e.clientY, ox: cam.ox, oy: cam.oy, pointerId: e.pointerId };
    canvas.style.cursor = 'grabbing';
  });

  canvas.addEventListener('pointermove', (e) => {
    const css = eventCssPos(e);
    if (!drag) {
      let over = false;
      for (const h of handleHits) if (Math.hypot(h.x - css.x, h.y - css.y) < 13) { over = true; break; }
      if (over) canvas.style.cursor = 'pointer';
      else if (state.opts.scan && committed) {
        const sy = w2s(0, state.scanY).y;
        canvas.style.cursor = Math.abs(css.y - sy) <= 10 ? 'ns-resize' : 'grab';
      } else canvas.style.cursor = 'grab';
      return;
    }
    if (drag.type === 'corner') {
      const w = s2w(css.x, css.y);
      const p = state.projectors.find((q) => q.id === drag.pid);
      const c = p.corners[drag.idx];
      c.x = Math.round(w.x); c.y = Math.round(w.y);
      const ix = document.querySelector(`input[data-key="${drag.pid}-c${drag.idx}-x"]`);
      const iy = document.querySelector(`input[data-key="${drag.pid}-c${drag.idx}-y"]`);
      if (ix) ix.value = c.x;
      if (iy) iy.value = c.y;
      parseErrors.delete(`${drag.pid}-c${drag.idx}-x`);
      parseErrors.delete(`${drag.pid}-c${drag.idx}-y`);
      refresh();
    } else if (drag.type === 'scan') {
      updateScanFromCss(css);
      schedule(false);
    } else if (drag.type === 'pan') {
      cam.ox = drag.ox - (e.clientX - drag.startX) / cam.k;
      cam.oy = drag.oy - (e.clientY - drag.startY) / cam.k;
      schedule(false);
    }
  });

  function endDrag(e) {
    if (drag && drag.type === 'corner') refresh(); // 结束时再提交一次
    drag = null;
    canvas.style.cursor = 'grab';
    try { canvas.releasePointerCapture(e.pointerId); } catch (_) {}
  }
  canvas.addEventListener('pointerup', endDrag);
  canvas.addEventListener('pointercancel', endDrag);

  function updateScanFromCss(css) {
    const w = s2w(css.x, css.y);
    const r = state.rect;
    state.scanY = Math.round(C.clamp(w.y, r.y, r.y + r.h));
    $('scanY').value = String(state.scanY);
    $('scanYVal').textContent = `${state.scanY} mm`;
    drawProfile();
  }

  canvas.addEventListener('wheel', (e) => {
    e.preventDefault();
    const css = eventCssPos(e);
    const before = s2w(css.x, css.y);
    const f = Math.exp(-e.deltaY * 0.0012);
    cam.k = C.clamp(cam.k * f, 0.02, 5);
    cam.ox = before.x - css.x / cam.k;
    cam.oy = before.y - css.y / cam.k;
    schedule(false);
  }, { passive: false });

  canvas.addEventListener('dblclick', () => { fitCamera(); schedule(false); });

  function zoomBy(f) {
    const cx = view.w / 2, cy = view.h / 2;
    const before = s2w(cx, cy);
    cam.k = C.clamp(cam.k * f, 0.02, 5);
    cam.ox = before.x - cx / cam.k;
    cam.oy = before.y - cy / cam.k;
    schedule(false);
  }

  new ResizeObserver(() => { resizeCanvas(); fitCamera(); schedule(false); }).observe(wrap);

  // ---------------------------------------------------------------------------
  // 控件绑定
  // ---------------------------------------------------------------------------
  function bindUi() {
    // 模式
    document.querySelectorAll('#modeSeg button').forEach((b) => {
      b.addEventListener('click', () => {
        state.mode = b.dataset.mode;
        document.querySelectorAll('#modeSeg button').forEach((x) => x.classList.toggle('active', x === b));
        schedule(true);
      });
    });
    // 显示开关
    $('tgGrid').addEventListener('change', (e) => { state.opts.grid = e.target.checked; schedule(false); });
    $('tgOverlap').addEventListener('change', (e) => { state.opts.overlap = e.target.checked; schedule(false); });
    $('tgScan').addEventListener('change', (e) => { state.opts.scan = e.target.checked; schedule(false); });
    $('tgMarks').addEventListener('change', (e) => { state.opts.marks = e.target.checked; schedule(true); });
    const syncThumbAlpha = (v) => {
      state.opts.thumbAlpha = v;
      $('thumbAlpha').checked = v; $('thumbAlpha2').checked = v;
      drawThumbs();
    };
    $('thumbAlpha').addEventListener('change', (e) => syncThumbAlpha(e.target.checked));
    $('thumbAlpha2').addEventListener('change', (e) => syncThumbAlpha(e.target.checked));

    $('fitBtn').addEventListener('click', () => { fitCamera(); schedule(false); });
    $('zoomInBtn').addEventListener('click', () => zoomBy(1.25));
    $('zoomOutBtn').addEventListener('click', () => zoomBy(1 / 1.25));

    // 剖面滑块
    $('scanY').addEventListener('input', (e) => {
      state.scanY = Number(e.target.value);
      $('scanYVal').textContent = `${state.scanY} mm`;
      schedule(false);
    });

    // 壁画矩形
    const bindRect = (id, axis) => {
      $(id).addEventListener('input', () => {
        const v = Number($(id).value);
        if (!Number.isFinite(v) || $(id).value.trim() === '') { $(id).classList.add('invalid'); return; }
        $(id).classList.remove('invalid');
        if (axis === 'x') state.rect.x = v;
        if (axis === 'y') state.rect.y = v;
        if (axis === 'w') {
          state.rect.w = Math.max(1, v);
          if (state.lockAspect) {
            state.rect.h = Math.round(state.rect.w * state.mural.height / state.mural.width);
            $('rectH').value = state.rect.h;
          }
        }
        if (axis === 'h') {
          state.rect.h = Math.max(1, v);
          if (state.lockAspect) {
            state.rect.w = Math.round(state.rect.h * state.mural.width / state.mural.height);
            $('rectW').value = state.rect.w;
          }
        }
        syncScanRange();
        refresh();
      });
    };
    bindRect('rectX', 'x'); bindRect('rectY', 'y'); bindRect('rectW', 'w'); bindRect('rectH', 'h');
    $('lockAspect').addEventListener('change', (e) => { state.lockAspect = e.target.checked; });

    // 分辨率
    ['A', 'B'].forEach((pid) => {
      $(pid + '-w').addEventListener('input', () => {
        const v = Number($(pid + '-w').value);
        const p = state.projectors.find((q) => q.id === pid);
        p.width = v;
        $(pid + '-w').classList.toggle('invalid', !Number.isInteger(v) || v < 16 || v > 8192);
        refresh();
      });
      $(pid + '-h').addEventListener('input', () => {
        const v = Number($(pid + '-h').value);
        const p = state.projectors.find((q) => q.id === pid);
        p.height = v;
        $(pid + '-h').classList.toggle('invalid', !Number.isInteger(v) || v < 16 || v > 8192);
        refresh();
      });
      $(pid + '-reset').addEventListener('click', () => {
        const s = C.SAMPLE_CALIBRATION.projectors.find((q) => q.id === pid);
        const p = state.projectors.find((q) => q.id === pid);
        p.width = s.width; p.height = s.height; p.corners = clone(s.corners);
        parseErrors.clear();
        fillFormFromCalib(workingCalib());
        refresh(); fitCamera();
        toast(`投影机 ${pid} 已恢复样例参数`);
      });
    });

    // 壁画载入 / 图案
    $('muralFile').addEventListener('change', (e) => {
      const file = e.target.files && e.target.files[0];
      if (file) loadMuralFile(file);
      e.target.value = '';
    });
    $('sampleBtn').addEventListener('click', () => setMural(C.createSampleMural(), '内置样例：棋盘 + 灰条 + 红色探针（2400×1200）'));
    $('rampBtn').addEventListener('click', () => setMural(C.createGrayRampMural(), '内置测试图：24 级灰梯 + 平滑灰带（2400×1200）'));
    $('flatBtn').addEventListener('click', () => setMural(C.createFlatGrayMural(128), '内置测试图：纯灰 128（2400×1200）'));
    $('flatWhiteBtn').addEventListener('click', () => setMural(C.createFlatGrayMural(255), '内置测试图：纯白（2400×1200）'));
    $('downloadSampleBtn').addEventListener('click', () => {
      const m = C.createSampleMural();
      const c = bufferToCanvas(m);
      c.toBlob((blob) => { downloadBlob(blob, 'sample-mural-checker-gray.png'); toast('样例 PNG 已下载'); }, 'image/png');
    });
    $('resetSampleBtn').addEventListener('click', resetAllSample);

    // 导出 / 导入
    $('exportA').addEventListener('click', () => exportProjector('A'));
    $('exportB').addEventListener('click', () => exportProjector('B'));
    $('exportAll').addEventListener('click', exportAll);
    $('exportCalib').addEventListener('click', exportCalibration);
    $('calibFile').addEventListener('change', (e) => {
      const file = e.target.files && e.target.files[0];
      if (file) importCalibrationFile(file);
      e.target.value = '';
    });

    // 复验
    $('rereadLastBtn').addEventListener('click', () => verifyFromLast());
    $('rereadFiles').addEventListener('change', async (e) => {
      const files = Array.from(e.target.files || []);
      e.target.value = '';
      if (!files.length) return;
      try {
        const decoded = [];
        for (const f of files) decoded.push({ name: f.name, image: await decodeImageFile(f) });
        const entries = matchReadEntries(decoded);
        await runVerify(entries, files.map((f) => f.name).join(', '));
      } catch (err) {
        setStatus('复验失败：' + err.message, 'bad');
        toast('复验失败：' + err.message);
      }
    });
  }

  function setMural(buf, name) {
    state.mural = buf;
    state.muralName = name;
    $('muralInfo').textContent = `${name} · ${buf.width}×${buf.height} px`;
    if (state.lockAspect) {
      state.rect.h = Math.round(state.rect.w * buf.height / buf.width);
      $('rectH').value = state.rect.h;
    }
    syncScanRange();
    refresh();
    fitCamera();
    schedule(false);
    toast('已切换测试图：' + name);
  }

  async function loadMuralFile(file) {
    try {
      setStatus('正在载入壁画：' + file.name, 'busy');
      const img = await decodeImageFile(file);
      state.mural = { width: img.width, height: img.height, data: img.data };
      state.muralName = file.name;
      $('muralInfo').textContent = `${file.name} · ${img.width}×${img.height} px`;
      if (state.lockAspect) {
        state.rect.h = Math.round(state.rect.w * img.height / img.width);
        $('rectH').value = state.rect.h;
      }
      syncScanRange();
      refresh();
      fitCamera();
      setStatus(`壁画已载入：${file.name}（${img.width}×${img.height}）`);
      toast('壁画 PNG 已载入');
    } catch (err) {
      setStatus('壁画载入失败：' + err.message, 'bad');
      toast('壁画载入失败：' + err.message);
    }
  }

  function resetAllSample() {
    state.mural = C.createSampleMural();
    state.muralName = '内置样例：棋盘 + 灰条';
    state.rect = { ...C.SAMPLE_CALIBRATION.artwork.rectMm };
    state.lockAspect = true;
    state.projectors = clone(C.SAMPLE_CALIBRATION.projectors);
    state.scanY = 1200;
    parseErrors.clear();
    $('muralInfo').textContent = '内置样例：棋盘（左）+ 十级灰条（右）+ 红色对齐探针 · 2400×1200 px';
    fillFormFromCalib(workingCalib());
    refresh();
    fitCamera();
    toast('已重置为内置样例标定与图案');
  }

  // ---------------------------------------------------------------------------
  // 图片编解码 / 下载
  // ---------------------------------------------------------------------------
  function bufferToCanvas(img) {
    const c = document.createElement('canvas');
    c.width = img.width; c.height = img.height;
    c.getContext('2d').putImageData(new ImageData(img.data, img.width, img.height), 0, 0);
    return c;
  }

  function decodeImageFile(file) {
    return new Promise((resolve, reject) => {
      const url = URL.createObjectURL(file);
      const img = new Image();
      img.onload = () => {
        try {
          const c = document.createElement('canvas');
          c.width = img.naturalWidth; c.height = img.naturalHeight;
          const x = c.getContext('2d');
          x.drawImage(img, 0, 0);
          const data = x.getImageData(0, 0, c.width, c.height).data;
          URL.revokeObjectURL(url);
          resolve({ width: c.width, height: c.height, data });
        } catch (e) { URL.revokeObjectURL(url); reject(e); }
      };
      img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('图片解码失败')); };
      img.src = url;
    });
  }

  function decodeBlobImage(blob, name) {
    return new Promise((resolve, reject) => {
      const url = URL.createObjectURL(blob);
      const img = new Image();
      img.onload = () => {
        const c = document.createElement('canvas');
        c.width = img.naturalWidth; c.height = img.naturalHeight;
        const x = c.getContext('2d');
        x.drawImage(img, 0, 0);
        const data = x.getImageData(0, 0, c.width, c.height).data;
        URL.revokeObjectURL(url);
        resolve({ name: name || 'exported.png', width: c.width, height: c.height, data });
      };
      img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('导出 PNG 解码失败')); };
      img.src = url;
    });
  }

  function downloadBlob(blob, filename) {
    const a = document.createElement('a');
    const url = URL.createObjectURL(blob);
    a.href = url; a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
  }

  // ---------------------------------------------------------------------------
  // 导出
  // ---------------------------------------------------------------------------
  async function exportProjector(pid) {
    if (!committed) throw new Error('尚无有效标定');
    const p = committed.projectors.find((q) => q.id === pid);
    setStatus(`正在生成投影机 ${pid} 的 ${p.width}×${p.height} PNG…`, 'busy');
    await wait(30);
    const img = C.renderProjectorImage(state.mural, committed, pid);
    const canvas = bufferToCanvas(img);
    const blob = await new Promise((res) => canvas.toBlob(res, 'image/png'));
    if (!blob) throw new Error('PNG 编码失败');
    lastExports[pid] = { blob };
    downloadBlob(blob, `projection-${pid}-${p.width}x${p.height}.png`);
    if ($('exportPremul').checked) {
      const pm = C.premultipliedCopy(img);
      const pmBlob = await new Promise((res) => bufferToCanvas(pm).toBlob(res, 'image/png'));
      downloadBlob(pmBlob, `projection-${pid}-${p.width}x${p.height}-premultiplied.png`);
    }
    setStatus(`已导出 ${pid}：${p.width}×${p.height} PNG（RGBA，Alpha=交接权重）`);
    toast(`投影机 ${pid} PNG 已导出`);
    return blob;
  }

  function exportCalibration() {
    if (!committed) throw new Error('尚无有效标定');
    setStatus('正在生成标定 JSON（内嵌壁画）…', 'busy');
    const dataUrl = bufferToCanvas(state.mural).toDataURL('image/png');
    const json = C.serializeCalibration(committed, { sourceName: state.muralName, imageDataUrl: dataUrl });
    const blob = new Blob([JSON.stringify(json, null, 2)], { type: 'application/json' });
    downloadBlob(blob, 'dual-projection-calibration.json');
    setStatus('标定文件已导出：dual-projection-calibration.json（含壁画，可重新打开）');
    toast('标定 JSON 已导出');
  }

  async function exportAll() {
    try {
      await exportProjector('A');
      await wait(300);
      await exportProjector('B');
      await wait(300);
      exportCalibration();
      await wait(200);
      toast('全部导出完成，正在自动回读复验…');
      await verifyFromLast(true);
    } catch (err) {
      setStatus('导出失败：' + err.message, 'bad');
      toast('导出失败：' + err.message);
    }
  }

  async function importCalibrationFile(file) {
    try {
      setStatus('正在读取标定文件…', 'busy');
      const text = await file.text();
      const parsed = C.parseCalibration(JSON.parse(text));
      await applyParsedCalibration(parsed);
      $('importNote').textContent = `已重开标定：${file.name}` + (parsed.imageDataUrl ? '（壁画已内嵌恢复）' : '（未内嵌壁画，请另行载入对应 PNG）');
      toast('标定文件已重开');
    } catch (err) {
      setStatus('标定导入失败：' + err.message, 'bad');
      toast('标定导入失败：' + err.message);
    }
  }

  async function applyParsedCalibration(parsed) {
    const calib = parsed.calib;
    state.rect = { ...calib.artwork.rectMm };
    state.lockAspect = calib.artwork.lockAspect !== false;
    state.projectors = clone(calib.projectors);
    parseErrors.clear();
    if (parsed.imageDataUrl) {
      const img = await loadImageDataUrl(parsed.imageDataUrl);
      state.mural = { width: img.width, height: img.height, data: img.data };
      state.muralName = parsed.sourceName || '标定内嵌壁画';
      $('muralInfo').textContent = `${state.muralName} · ${img.width}×${img.height} px（来自标定文件内嵌）`;
    }
    fillFormFromCalib(workingCalib());
    state.scanY = state.rect.y + state.rect.h / 2;
    syncScanRange();
    refresh();
    fitCamera();
  }

  function loadImageDataUrl(url) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => {
        const c = document.createElement('canvas');
        c.width = img.naturalWidth; c.height = img.naturalHeight;
        const x = c.getContext('2d');
        x.drawImage(img, 0, 0);
        resolve({ width: c.width, height: c.height, data: x.getImageData(0, 0, c.width, c.height).data });
      };
      img.onerror = () => reject(new Error('内嵌壁画解码失败'));
      img.src = url;
    });
  }

  // ---------------------------------------------------------------------------
  // 回读复验
  // ---------------------------------------------------------------------------
  function matchReadEntries(decoded) {
    const ps = committed.projectors;
    const assigned = {}; // pid -> entry
    const used = new Set();
    const nameHas = (name, pid) => new RegExp(`(^|[^A-Za-z])${pid}([^A-Za-z]|$)`).test(name || '');
    // 第一轮：文件名 A/B 标记 + 分辨率
    decoded.forEach((d) => {
      for (const p of ps) {
        if (used.has(d.name + p.id)) continue;
        const nameHit = nameHas(d.name, p.id);
        const resHit = d.width === p.width && d.height === p.height;
        if (!assigned[p.id] && (nameHit || resHit)) {
          assigned[p.id] = d;
          used.add(d.name + p.id);
          break;
        }
      }
    });
    // 第二轮：按分辨率补
    decoded.forEach((d) => {
      if (Object.values(assigned).includes(d)) return;
      for (const p of ps) {
        if (!assigned[p.id] && d.width === p.width && d.height === p.height) { assigned[p.id] = d; break; }
      }
    });
    // 第三轮：按顺序补
    const rest = decoded.filter((d) => !Object.values(assigned).includes(d));
    ps.forEach((p, i) => { if (!assigned[p.id] && rest[i]) assigned[p.id] = rest[i]; });
    return ps.map((p) => ({ pid: p.id, image: assigned[p.id] })).filter((e) => e.image);
  }

  async function verifyFromLast(silent) {
    if (!lastExports.A || !lastExports.B) {
      const msg = '还没有本次会话导出的 PNG，请先点“导出 A/B PNG”或“一键导出”，或用右侧选择框载入导出的两张 PNG。';
      if (!silent) { toast(msg); setStatus('请先导出两张 PNG 再复验'); }
      return;
    }
    const entries = [
      { pid: 'A', image: await decodeBlobImage(lastExports.A.blob, 'projection-A.png') },
      { pid: 'B', image: await decodeBlobImage(lastExports.B.blob, 'projection-B.png') },
    ];
    await runVerify(entries, '本次导出的两张 PNG（内存 Blob 回读）');
  }

  async function runVerify(entries, sourceLabel) {
    setStatus('正在按同一标定回读合成并比对…', 'busy');
    await wait(20);
    const calib = committed;
    const r = calib.artwork.rectMm;
    const RW = 1100;
    const RH = Math.max(1, Math.round((RW * r.h) / r.w));

    const nativeImgs = calib.projectors.map((p) => ({
      pid: p.id, image: C.renderProjectorImage(state.mural, calib, p.id),
    }));
    const readMap = new Map(entries.map((e) => [e.pid, e.image]));
    const readImgs = calib.projectors.map((p) => ({ pid: p.id, image: readMap.get(p.id) }));
    if (readImgs.some((e) => !e.image)) throw new Error('两张 PNG 未能与 A/B 对应（分辨率需分别为 ' +
      calib.projectors.map((p) => `${p.id}=${p.width}×${p.height}`).join('，') + '）');

    const wNat = C.compositeWall(calib, r, RW, RH, nativeImgs, { markUncovered: false });
    const wRead = C.compositeWall(calib, r, RW, RH, readImgs, { markUncovered: false });
    const cmp = C.compareRgba(wNat, wRead, RW, RH);

    let aMax = 0, aSum = 0, aN = 0;
    nativeImgs.forEach((ne, k) => {
      const re = readImgs[k].image;
      const n = Math.min(ne.image.data.length, re.data.length);
      for (let i = 3; i < n; i += 4) {
        const d = Math.abs(ne.image.data[i] - re.data[i]);
        aMax = Math.max(aMax, d); aSum += d; aN++;
      }
    });
    const muralCmp = C.compareWallToMural(wNat, calib, state.mural);

    // 差异热图
    const dc = $('diffCanvas');
    dc.hidden = false;
    dc.width = RW; dc.height = RH;
    const dctx = dc.getContext('2d');
    const diffImg = dctx.createImageData(RW, RH);
    let dMax = 0;
    for (let i = 0; i < wNat.data.length; i += 4) {
      const m = Math.max(Math.abs(wNat.data[i] - wRead.data[i]),
        Math.abs(wNat.data[i + 1] - wRead.data[i + 1]),
        Math.abs(wNat.data[i + 2] - wRead.data[i + 2]));
      dMax = Math.max(dMax, m);
      const v = Math.min(255, m * 6);
      diffImg.data[i] = v; diffImg.data[i + 1] = v; diffImg.data[i + 2] = v; diffImg.data[i + 3] = 255;
    }
    dctx.putImageData(diffImg, 0, 0);

    const row = (ok, chip, title, detail) =>
      `<div class="vrow"><span class="vchip ${ok ? 'pass' : 'fail'}">${chip}</span><span><b>${title}</b><br><span style="color:var(--muted)">${detail}</span></span></div>`;
    const okRound = cmp.maxAbs <= 2;
    const okAlpha = aMax <= 1;
    const okMural = muralCmp.meanLumDiff != null && muralCmp.meanLumDiff < 8;
    $('verifyResult').innerHTML =
      row(okRound, okRound ? '一致' : '偏差', '导出图回读合成 = 内存链路合成',
        `栅格 ${RW}×${RH}；RGB 平均绝对差 ${cmp.meanAbs.toFixed(4)}，最大通道差 ${cmp.maxAbs}（PNG 无损往返应≈0）`) +
      row(okAlpha, okAlpha ? '一致' : '偏差', '重叠权重 Alpha 通道',
        `两张 PNG 的 α 与重新渲染值最大差 ${aMax} / 平均 ${(aSum / Math.max(1, aN)).toFixed(3)}（8bit）`) +
      row(okMural, okMural ? '通过' : '关注', '合成墙面 vs 原壁画（覆盖区）',
        `亮度平均偏差 ${muralCmp.meanLumDiff == null ? '—' : muralCmp.meanLumDiff.toFixed(2)} 级，最大 ${muralCmp.maxLumDiff.toFixed(1)} 级（含探针线重采样边缘）`) +
      `<div class="vrow"><span class="vchip info">来源</span><span style="color:var(--muted)">${escapeHtml(sourceLabel)}<br>复验使用与主预览完全相同的 <code>compositeWall</code> 路径与同一标定。</span></div>`;
    setStatus(okRound && okAlpha ? '回读复验通过：图案、权重与预览链路一致' : '复验发现偏差，请查看面板');
    if (okRound && okAlpha) toast('回读复验通过 ✓');
  }

  // ---------------------------------------------------------------------------
  // 启动
  // ---------------------------------------------------------------------------
  function init() {
    buildCornerForms();
    bindUi();
    fillFormFromCalib(workingCalib());
    resizeCanvas();
    fitCamera();
    commitIfValid();
    committedValidation = C.validateCalibration(committed);
    renderValidationPanels();
    renderStats();
    schedule(true);
    setStatus('就绪：内置棋盘+灰条样例已载入，可直接拖动角点或导出');
    // 供无头冒烟 / 高级用户调试
    window.ProjectionStudio = {
      C, state,
      get committed() { return committed; },
      get wallDual() { return wallDual; },
      get wallActive() { return wallActive; },
      get previewImages() { return previewImages; },
      fitCamera, schedule, refresh,
      exportProjector, exportAll, verifyFromLast, runVerify,
      resetAllSample, setMural,
    };
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
