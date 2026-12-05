/*!
 * app.js —— 校样页 UI 装配（浏览器经典脚本，无依赖）。
 * 依赖全局：AlphaProof（pipeline.js）、ProofTextures（textures.js）、
 *           AlphaCodec（codec.js）、ProofViewer（viewer.js）。
 */
(function () {
  'use strict';

  const $ = (id) => document.getElementById(id);

  const els = {
    canvas: $('glcanvas'),
    webglError: $('webglError'),
    checkPill: $('checkPill'),
    checkList: $('checkList'),
    btnRunCheck: $('btnRunCheck'),
    btnLoadPng: $('btnLoadPng'),
    pngFile: $('pngFile'),
    btnStrip: $('btnStrip'),
    btnSample95: $('btnSample95'),
    btnLoadZip: $('btnLoadZip'),
    zipFile: $('zipFile'),
    btnLoadSampleFile: $('btnLoadSampleFile'),
    sourceInfo: $('sourceInfo'),
    exportBanner: $('exportBanner'),
    exportBannerTitle: $('exportBannerTitle'),
    exportBannerText: $('exportBannerText'),
    exportIssues: $('exportIssues'),
    threshold: $('threshold'),
    thresholdVal: $('thresholdVal'),
    refInfo: $('refInfo'),
    levelChips: $('levelChips'),
    distance: $('distance'),
    btnResetCamera: $('btnResetCamera'),
    filterMode: $('filterMode'),
    viewMode: $('viewMode'),
    gridToggle: $('gridToggle'),
    plainLevelInfo: $('plainLevelInfo'),
    corrLevelInfo: $('corrLevelInfo'),
    hudText: $('hudText'),
    cardRef: $('cardRef'),
    cardRefDetail: $('cardRefDetail'),
    cardRefBar: $('cardRefBar'),
    cardThreshold: $('cardThreshold'),
    cardLevels: $('cardLevels'),
    cardSizes: $('cardSizes'),
    cardMin: $('cardMin'),
    cardHit: $('cardHit'),
    tbodyPlain: $('tbodyPlain'),
    tbodyCorrected: $('tbodyCorrected'),
    btnExportZip: $('btnExportZip'),
    exportStatus: $('exportStatus'),
    toast: $('toast')
  };

  const state = {
    source: null,
    sourceName: '',
    sourceKind: '',
    threshold: 128,
    lock: 'auto', // 'auto' | 级别下标
    dist: 3.2,
    proof: null,
    exportPack: null
  };

  let viewer = null;
  let thresholdTimer = 0;
  let toastTimer = 0;
  const lastText = new WeakMap();

  // ---------- 小工具 ----------
  function pct(x, digits) {
    return (x * 100).toFixed(digits === undefined ? 2 : digits) + '%';
  }
  function setText(el, text) {
    if (el && lastText.get(el) !== text) {
      lastText.set(el, text);
      el.textContent = text;
    }
  }
  function toast(message, isError) {
    els.toast.textContent = message;
    els.toast.classList.toggle('error', !!isError);
    els.toast.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => els.toast.classList.remove('show'), 3600);
  }
  function paintRange(el) {
    const min = Number(el.min);
    const max = Number(el.max);
    const v = Number(el.value);
    const p = ((v - min) / (max - min)) * 100;
    el.style.setProperty('--fill', p + '%');
  }
  function downloadBytes(filename, bytes, mime) {
    const blob = new Blob([bytes], { type: mime || 'application/octet-stream' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
  }
  function safeName(name) {
    return String(name || 'texture').replace(/[^\w.\-]+/g, '_').slice(0, 80);
  }

  // 距离滑块是对数映射：0..1000 -> 0.5..40 世界单位
  const DIST_MIN = 0.5;
  const DIST_MAX = 40;
  function distToSlider(d) {
    return Math.round((1000 * Math.log(d / DIST_MIN)) / Math.log(DIST_MAX / DIST_MIN));
  }
  function sliderToDist(v) {
    return DIST_MIN * Math.pow(DIST_MAX / DIST_MIN, Number(v) / 1000);
  }
  function fitDistance(aspect) {
    const rect = els.canvas.getBoundingClientRect();
    const paneAspect = (rect.width / 2) / Math.max(1, rect.height);
    const tan = Math.tan(((42 * Math.PI) / 180) / 2);
    const dH = 1 / (2 * tan * 0.8); // 卡片高占视口高约 80%
    const dW = aspect / (2 * tan * paneAspect * 0.92); // 卡片宽不超过 92%
    return Math.max(dH, dW);
  }
  function syncDistanceSlider() {
    els.distance.value = String(distToSlider(state.dist));
    paintRange(els.distance);
  }
  function setDist(d, sync) {
    state.dist = Math.max(DIST_MIN, Math.min(DIST_MAX, d));
    if (viewer) viewer.setState({ dist: state.dist });
    if (sync !== false) syncDistanceSlider();
  }

  // ---------- 图像解码 ----------
  async function decodeBufferToImage(buffer, mime, name) {
    const blob = new Blob([buffer], { type: mime || 'image/png' });
    const bmp = await createImageBitmap(blob);
    const canvas = document.createElement('canvas');
    canvas.width = bmp.width;
    canvas.height = bmp.height;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(bmp, 0, 0);
    const id = ctx.getImageData(0, 0, bmp.width, bmp.height);
    if (bmp.close) bmp.close();
    const img = AlphaProof.normalizeImage({
      width: bmp.width || id.width,
      height: bmp.height || id.height,
      data: new Uint8Array(id.data)
    });
    img.name = name;
    return img;
  }

  // ---------- 渲染：摘要 / 芯片 / 表格 / HUD ----------
  function renderSummary(proof) {
    const r = proof.reference;
    setText(els.cardRef, pct(r.ratio, 2));
    setText(els.cardRefDetail, r.passCount + ' / ' + r.total + ' 像素通过（T=' + proof.threshold + '）');
    els.cardRefBar.style.width = Math.max(0, Math.min(100, r.ratio * 100)) + '%';
    setText(els.cardThreshold, String(proof.threshold));
    setText(els.cardLevels, proof.plain.length + ' 级');
    setText(els.cardSizes, proof.sizes.map((s) => s.width + '×' + s.height).join(' → '));
    const last = proof.sizes[proof.sizes.length - 1];
    setText(els.cardMin, last.width + '×' + last.height);
    const hits = proof.stats.corrected.filter((rep) => rep.passCount === rep.closestCount).length;
    setText(els.cardHit, hits + '/' + proof.plain.length);
    setText(
      els.refInfo,
      '参照比例 r₀ = ' + r.passCount + '/' + r.total + ' = ' + r.ratio.toFixed(6) +
        '（' + pct(r.ratio, 3) + '）· 阈值 T=' + proof.threshold + '，alpha ≥ T 通过'
    );
  }

  function renderChips(proof) {
    const chips = [
      '<button class="chip' + (state.lock === 'auto' ? ' active' : '') +
        '" data-lock-level="auto" type="button">自动镜头</button>'
    ];
    proof.sizes.forEach((s, i) => {
      chips.push(
        '<button class="chip' + (state.lock === i ? ' active' : '') +
          '" data-lock-level="' + i + '" type="button">L' + i +
          ' <span>' + s.width + '×' + s.height + '</span></button>'
      );
    });
    els.levelChips.innerHTML = chips.join('');
  }

  function ratioBar(rep) {
    const w = Math.max(0, Math.min(100, rep.ratio * 100));
    return '<span class="ratio-cell"><span class="bar"><i style="width:' + w.toFixed(2) + '%"></i></span>' +
      '<b>' + pct(rep.ratio) + '</b></span>';
  }

  function renderTable(chain, tbody) {
    const reps = state.proof.stats[chain];
    tbody.innerHTML = reps
      .map((r) => {
        const active = state.lock === r.level ? ' row-active' : '';
        const errCls = r.errorPixels > 0.5 ? ' class="warn"' : '';
        const ratioErrCls = r.errorRatio > 1e-9 ? ' class="warn"' : '';
        return (
          '<tr data-level="' + r.level + '" class="' + active.trim() + '">' +
          '<td><button class="level-link" data-lock="' + r.level + '" type="button">L' + r.level + '</button></td>' +
          '<td class="num">' + r.width + '×' + r.height + '</td>' +
          '<td class="num muted">' + r.pixels + '</td>' +
          '<td class="num strong">' + r.passCount + '</td>' +
          '<td>' + ratioBar(r) + '</td>' +
          '<td class="num muted">' + r.targetCount.toFixed(3) + '</td>' +
          '<td class="num">' + r.closestCount + '</td>' +
          '<td class="num' + errCls + '">' + r.errorPixels.toFixed(3) + '</td>' +
          '<td class="num' + ratioErrCls + '">' + pct(r.errorRatio, 3) + '</td>' +
          '<td><button class="dl" data-dl-chain="' + chain + '" data-dl-level="' + r.level +
            '" type="button" title="单独下载该级 PNG">PNG</button></td>' +
          '</tr>'
        );
      })
      .join('');
  }

  function renderTables() {
    renderTable('plain', els.tbodyPlain);
    renderTable('corrected', els.tbodyCorrected);
  }

  function updateHud(h) {
    const p = state.proof;
    if (!p) return;
    const li = h.locked ? h.level : h.i0;
    const rp = p.stats.plain[li];
    const rc = p.stats.corrected[li];
    if (rp) {
      setText(
        els.plainLevelInfo,
        'L' + li + ' ' + rp.width + '×' + rp.height + ' · 通过 ' + rp.passCount +
          '/' + rp.pixels + ' = ' + pct(rp.ratio)
      );
    }
    if (rc) {
      setText(
        els.corrLevelInfo,
        'L' + li + ' ' + rc.width + '×' + rc.height + ' · 通过 ' + rc.passCount +
          '/' + rc.pixels + ' = ' + pct(rc.ratio)
      );
    }
    let text;
    if (h.locked) {
      text = '锁定 L' + h.level + '（' + p.sizes[h.level].width + '×' + p.sizes[h.level].height +
        '）· 左右同机位同阈值 · 滚轮/滑块只改变放大倍率';
    } else {
      text = '连续远近 LOD t=' + h.lodF.toFixed(2) + ' → L' + h.i0 +
        (h.i1 !== h.i0 ? ' + L' + h.i1 + '（混合 ' + Math.round(h.mix * 100) + '%）' : '') +
        ' · ' + h.k.toFixed(2) + ' 设备像素/基像素 · 距离 ' + state.dist.toFixed(2);
    }
    setText(els.hudText, text);
  }

  // ----------  proof 装载 ----------
  function loadProof(proof) {
    state.proof = proof;
    state.threshold = proof.threshold;
    els.threshold.value = String(proof.threshold);
    els.thresholdVal.textContent = String(proof.threshold);
    paintRange(els.threshold);
    if (viewer) {
      viewer.setPlain(proof.plain);
      viewer.setCorrected(proof.corrected);
      viewer.setState({ threshold: proof.threshold, lock: state.lock === 'auto' ? null : state.lock });
    }
    renderSummary(proof);
    renderChips(proof);
    renderTables();
  }

  function loadSourceImage(img, name, kind) {
    state.lock = 'auto'; // 新素材的级别链长度可能不同，复位锁定
    state.source = img;
    state.sourceName = name || img.name || 'untitled';
    state.sourceKind = kind || 'local-png';
    state.exportPack = null;
    els.exportBanner.hidden = true;
    const proof = AlphaProof.buildProof(img, state.threshold);
    loadProof(proof);
    els.sourceInfo.textContent =
      state.sourceName + ' · ' + img.width + '×' + img.height +
      ' · ' + proof.plain.length + ' 级链（直至 1×1）· 参照 ' + pct(proof.reference.ratio, 3);
    // 等布局完成后按宽高比复位机位
    requestAnimationFrame(() => {
      state.dist = fitDistance(img.width / img.height);
      syncDistanceSlider();
      if (viewer) viewer.setState({ dist: state.dist });
    });
  }

  function setLock(value) {
    state.lock = value; // 'auto' 或数字
    if (viewer) viewer.setState({ lock: value === 'auto' ? null : value });
    document.querySelectorAll('#levelChips .chip').forEach((c) => {
      c.classList.toggle('active', c.dataset.lockLevel === String(value));
    });
    [els.tbodyPlain, els.tbodyCorrected].forEach((tb) => {
      tb.querySelectorAll('tr[data-level]').forEach((tr) => {
        tr.classList.toggle('row-active', Number(tr.dataset.level) === value);
      });
    });
  }

  function showExportBanner(title, text, issues, warn) {
    els.exportBanner.hidden = false;
    els.exportBanner.classList.toggle('warn', !!warn);
    els.exportBannerTitle.textContent = title;
    els.exportBannerText.textContent = text;
    els.exportIssues.innerHTML = (issues || [])
      .map((i) => '<li>' + escapeHtml(i) + '</li>')
      .join('');
  }
  function escapeHtml(s) {
    return String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  }

  // ---------- 导出 / 载入 ----------
  function exportZip() {
    if (!state.proof) {
      toast('请先载入贴图', true);
      return;
    }
    try {
      const proof = state.proof;
      const manifest = AlphaProof.buildManifest(proof, {
        name: state.sourceName || 'texture.png',
        kind: state.sourceKind || 'local-png'
      });
      const files = [];
      ['plain', 'corrected'].forEach((chain) => {
        proof[chain].forEach((img, i) => {
          const entry = manifest.chains[chain][i];
          files.push({ name: entry.png, bytes: AlphaCodec.encodePNG(img) });
        });
      });
      files.push({
        name: 'manifest.json',
        bytes: new TextEncoder().encode(JSON.stringify(manifest, null, 2))
      });
      const zip = AlphaCodec.createZip(files, { date: new Date() });
      const filename = 'alpha-mip-' + safeName(state.sourceName.replace(/\.png$/i, '')) +
        '-T' + proof.threshold + '.zip';
      downloadBytes(filename, zip, 'application/zip');
      const pngCount = files.length - 1;
      els.exportStatus.textContent =
        '已导出 ' + filename + '：' + pngCount + ' 张 PNG（plain/corrected 各 ' +
        proof.plain.length + ' 级）+ manifest.json（' + (zip.length / 1024).toFixed(1) + ' KB）。';
      toast('导出完成：' + pngCount + ' 张级别 PNG + 清单');
    } catch (err) {
      console.error(err);
      toast('导出失败：' + err.message, true);
    }
  }

  async function importZipFile(file) {
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      const entries = AlphaCodec.readZip(bytes);
      const manifestEntry = entries.find((e) => e.name === 'manifest.json');
      if (!manifestEntry) throw new Error('ZIP 中缺少 manifest.json');
      const manifest = JSON.parse(new TextDecoder().decode(manifestEntry.data));
      if (manifest.format !== 'alpha-coverage-mip-manifest/1') {
        throw new Error('不是本工具导出的清单（format=' + manifest.format + '）');
      }
      const byName = new Map();
      for (const en of entries) {
        if (!/\.png$/i.test(en.name)) continue;
        const img = await decodeBufferToImage(en.data, 'image/png', en.name);
        byName.set(en.name, img);
      }
      const { proof, issues } = AlphaProof.proofFromExport(manifest, byName);
      state.exportPack = { manifest, issues };
      state.lock = 'auto';
      state.source = proof.source;
      state.sourceName = manifest.source && manifest.source.name ? manifest.source.name : file.name;
      state.sourceKind = 'export-zip';
      loadProof(proof);
      els.sourceInfo.textContent = '导出包：' + file.name + ' · ' + manifest.source.width + '×' +
        manifest.source.height + ' · 阈值 T=' + manifest.threshold + ' · ' +
        proof.plain.length + ' 级（预览直接使用导出的 PNG）';
      showExportBanner(
        issues.length ? '导出包已载入，但有 ' + issues.length + ' 项核对差异' : '导出包载入并核对一致 ✓',
        '清单阈值 T=' + manifest.threshold + '，参照 r₀=' + manifest.reference.ratio.toFixed(6) +
          '；共 ' + (manifest.chains.plain.length + manifest.chains.corrected.length) +
          ' 张级别 PNG 已重新解码进预览。拖动阈值滑块可基于包内 L0 原图重新计算。',
        issues,
        issues.length > 0
      );
      requestAnimationFrame(() => {
        state.dist = fitDistance(proof.source.width / proof.source.height);
        syncDistanceSlider();
        if (viewer) viewer.setState({ dist: state.dist });
      });
      toast(issues.length ? '载入完成，存在核对差异（见横幅）' : '导出包载入成功，清单核对一致');
    } catch (err) {
      console.error(err);
      toast('载入导出包失败：' + err.message, true);
    }
  }

  function downloadLevel(chain, level) {
    const proof = state.proof;
    if (!proof) return;
    const img = proof[chain][level];
    const rep = proof.stats[chain][level];
    try {
      const png = AlphaCodec.encodePNG(img);
      const name = chain + '_L' + level + '_' + rep.width + 'x' + rep.height + '.png';
      downloadBytes(name, png, 'image/png');
      toast('已下载 ' + name);
    } catch (err) {
      toast('PNG 导出失败：' + err.message, true);
    }
  }

  // ---------- 页内验收自检（与 tools/selftest.cjs 同一组断言） ----------
  function naiveFloorPassCount(img, T) {
    // 故意的朴素 floor 对半：新尺寸 floor(W/2)、只取 2x/2x+1，奇数尾列/尾行被丢弃
    const W = img.width, H = img.height;
    const ow = Math.floor(W / 2), oh = Math.floor(H / 2);
    let pass = 0;
    const d = img.data;
    for (let oy = 0; oy < oh; oy++) {
      for (let ox = 0; ox < ow; ox++) {
        for (let sy = oy * 2; sy < oy * 2 + 2; sy++) {
          for (let sx = ox * 2; sx < ox * 2 + 2; sx++) {
            if (d[(sy * W + sx) * 4 + 3] >= T) pass++;
          }
        }
      }
    }
    return { ow, oh, pass };
  }

  async function runSelfCheck() {
    els.checkPill.dataset.state = 'running';
    els.checkPill.textContent = '自检运行中…';
    const results = [];
    const add = (name, ok, detail) => results.push({ name, ok: !!ok, detail: String(detail || '') });

    try {
      if (!window.AlphaProof || !window.ProofTextures || !window.AlphaCodec || !window.ProofViewer) {
        throw new Error('核心脚本未加载（AlphaProof/ProofTextures/AlphaCodec/ProofViewer）');
      }

      // 1) 9×5 末列样张
      const samp = ProofTextures.makeLastColumnSample();
      const proof95 = AlphaProof.buildProof(samp, 128);
      const p0 = proof95.stats.plain[0];
      const p1 = proof95.stats.plain[1];
      const pLast = proof95.stats.plain[proof95.plain.length - 1];
      add(
        '9×5 原图：最后一列是唯一通过区',
        p0.width === 9 && p0.height === 5 && p0.passCount === 5,
        'L0 ' + p0.width + '×' + p0.height + '，通过 ' + p0.passCount + '/45 = ' + pct(p0.ratio)
      );

      const l1 = proof95.plain[1];
      let lastColPass = 0;
      for (let y = 0; y < l1.height; y++) {
        if (l1.data[(y * l1.width + (l1.width - 1)) * 4 + 3] >= 128) lastColPass++;
      }
      add(
        '5×3 级：最后一列计入覆盖率且完整保留',
        l1.width === 5 && l1.height === 3 && lastColPass === 3 && p1.passCount === 3,
        'L1 ' + l1.width + '×' + l1.height + '，最右列通过 ' + lastColPass + '/3，全级通过 ' + p1.passCount
      );

      const naive = naiveFloorPassCount(samp, 128);
      add(
        '对照：floor 对半会丢掉末列（本工具不会）',
        naive.pass === 0 && naive.ow === 4 && naive.oh === 2,
        '朴素 floor 链 L1 仅 ' + naive.ow + '×' + naive.oh + '，通过 ' + naive.pass + '（末列 x=8 被丢弃）'
      );

      add(
        '退到最小一级：尺寸 1×1 且与报告/清单一致',
        pLast.width === 1 && pLast.height === 1 && pLast.level === proof95.plain.length - 1,
        '链尺寸 ' + proof95.sizes.map((s) => s.width + '×' + s.height).join(' → ') +
          '；末级报告 ' + pLast.width + '×' + pLast.height + '，通过 ' + pLast.passCount
      );

      const man95 = AlphaProof.buildManifest(proof95, {
        name: 'last-column-9x5.png',
        kind: 'builtin-9x5',
        exportedAt: '2026-01-01T00:00:00.000Z'
      });
      const manLast = man95.chains.plain[man95.chains.plain.length - 1];
      add(
        '清单标明尺寸/阈值/通过比例',
        man95.threshold === 128 && Math.abs(man95.reference.ratio - 5 / 45) < 1e-12 &&
          manLast.width === 1 && manLast.height === 1 && manLast.passCount === pLast.passCount,
        'manifest threshold=' + man95.threshold + '，r₀=' + man95.reference.ratio.toFixed(6) +
          '，末级条目 ' + manLast.png + ' ratio=' + manLast.ratio.toFixed(3)
      );

      const corrAllHit = proof95.stats.corrected.every((r) => r.passCount === r.closestCount);
      const cLast = proof95.stats.corrected[proof95.stats.corrected.length - 1];
      add(
        '校正版每级命中“最接近通过数”并报告剩余误差',
        corrAllHit && cLast.passCount === 0 && cLast.closestCount === 0,
        '末级 1×1：理论目标 r₀·N=' + cLast.targetCount.toFixed(4) + '，最近通过数 ' +
          cLast.closestCount + '，剩余误差 ' + cLast.errorPixels.toFixed(4) + ' 像素 / ' +
          pct(cLast.errorRatio, 3)
      );

      // 2) 透明区脏 RGB 不染边（2×1：左红不透明，右全透明但 RGB=洋红）
      const bleed = AlphaProof.createImage(2, 1);
      bleed.data.set([255, 0, 0, 255, 255, 0, 255, 0], 0);
      const ds = AlphaProof.downsampleStep(bleed);
      add(
        '颜色降采样：透明区任意 RGB 不染网丝边',
        ds.width === 1 && ds.height === 1 &&
          ds.data[0] === 255 && ds.data[1] === 0 && ds.data[2] === 0 && ds.data[3] === 128,
        '2×1 → 1×1 输出 RGBA=(' + ds.data[0] + ',' + ds.data[1] + ',' + ds.data[2] + ',' + ds.data[3] +
          ')；朴素直平均会得到蓝色通道污染'
      );

      // 3) 细条+圆孔内置贴图可重建、无洋红污染、级数合理
      const strip = ProofTextures.makeStripHoleTexture();
      const proofStrip = AlphaProof.buildProof(strip, 128);
      let contamination = 0;
      proofStrip.plain.concat(proofStrip.corrected).forEach((img) => {
        for (let p = 0; p < img.width * img.height; p++) {
          const i = p * 4;
          if (img.data[i + 3] > 0 && img.data[i] > 200 && img.data[i + 1] < 80 && img.data[i + 2] > 200) {
            contamination++;
          }
        }
      });
      add(
        '内置细条+圆孔贴图可重建且无洋红染边',
        strip.width === 512 && strip.height === 128 && proofStrip.plain.length >= 6 &&
          contamination === 0 && proofStrip.reference.ratio > 0.1 && proofStrip.reference.ratio < 0.6,
        '512×128，链 ' + proofStrip.plain.length + ' 级，参照 r₀=' + pct(proofStrip.reference.ratio, 2) +
          '，洋红污染像素 ' + contamination
      );

      // 4) 9×5 全量导出 ZIP → 浏览器解码 PNG → proofFromExport 闭环
      const files = [];
      ['plain', 'corrected'].forEach((chain) => {
        proof95[chain].forEach((img, i) => {
          files.push({ name: man95.chains[chain][i].png, bytes: AlphaCodec.encodePNG(img) });
        });
      });
      files.push({ name: 'manifest.json', bytes: new TextEncoder().encode(JSON.stringify(man95)) });
      const zipBytes = AlphaCodec.createZip(files, { date: new Date(Date.UTC(2026, 0, 1)) });
      const entries = AlphaCodec.readZip(zipBytes);
      const zipCrcOk = entries.every((e) => e.crcOk);
      const byName = new Map();
      let pixelMismatch = 0;
      for (const en of entries) {
        if (!/\.png$/i.test(en.name)) continue;
        const decoded = await decodeBufferToImage(en.data, 'image/png', en.name);
        byName.set(en.name, decoded);
        const chainName = en.name.split('_')[0];
        const level = Number(en.name.match(/_L(\d+)_/)[1]);
        const original = proof95[chainName][level];
        for (let i = 0; i < original.data.length; i++) {
          if (decoded.data[i] !== original.data[i]) { pixelMismatch++; break; }
        }
      }
      const rebuilt = AlphaProof.proofFromExport(man95, byName);
      add(
        '导出物闭环：ZIP/PNG 可载入，像素一致且清单核对无差异',
        entries.length === files.length && zipCrcOk && pixelMismatch === 0 && rebuilt.issues.length === 0,
        'ZIP ' + zipBytes.length + ' 字节 / ' + entries.length + ' 条目 CRC 全对；PNG 解码像素差异级别数 ' +
          pixelMismatch + '；清单核对问题 ' + rebuilt.issues.length +
          (rebuilt.issues.length ? '：' + rebuilt.issues.join('；') : '')
      );
    } catch (err) {
      console.error('self-check error', err);
      add('自检执行异常', false, err && err.stack ? err.stack.split('\n').slice(0, 3).join(' / ') : String(err));
    }

    const passed = results.filter((r) => r.ok).length;
    renderChecks(results);
    const allOk = passed === results.length;
    els.checkPill.dataset.state = allOk ? 'pass' : 'fail';
    els.checkPill.textContent = (allOk ? '✓ 自检全部通过 ' : '✗ 自检有失败 ') + passed + '/' + results.length;
    return results;
  }

  function renderChecks(results) {
    els.checkList.innerHTML = results
      .map(
        (r) =>
          '<li class="' + (r.ok ? 'check-ok' : 'check-bad') + '">' +
          '<span class="mark">' + (r.ok ? '✓' : '✗') + '</span>' +
          '<div><b>' + escapeHtml(r.name) + '</b><span class="detail">' + escapeHtml(r.detail) + '</span></div></li>'
      )
      .join('');
  }

  // ---------- 事件绑定 ----------
  function wire() {
    els.btnLoadPng.addEventListener('click', () => els.pngFile.click());
    els.pngFile.addEventListener('change', async (e) => {
      const file = e.target.files && e.target.files[0];
      if (!file) return;
      try {
        const img = await decodeBufferToImage(await file.arrayBuffer(), file.type || 'image/png', file.name);
        loadSourceImage(img, file.name, 'local-png');
        toast('已载入 ' + file.name + '（' + img.width + '×' + img.height + '）');
      } catch (err) {
        console.error(err);
        toast('PNG 解码失败：' + err.message, true);
      }
      e.target.value = '';
    });

    els.btnStrip.addEventListener('click', () => {
      loadSourceImage(ProofTextures.makeStripHoleTexture(), 'strip-holes-512x128.png（内置可重建）', 'builtin-strip');
    });
    els.btnSample95.addEventListener('click', () => {
      setLock('auto');
      loadSourceImage(ProofTextures.makeLastColumnSample(), 'last-column-9x5.png（内置 9×5 验收样张）', 'builtin-95');
      toast('已载入 9×5 末列样张：点击 L1 芯片可查看 5×3 级最右列保留情况');
    });

    els.btnLoadZip.addEventListener('click', () => els.zipFile.click());
    els.zipFile.addEventListener('change', (e) => {
      const file = e.target.files && e.target.files[0];
      if (file) importZipFile(file);
      e.target.value = '';
    });

    els.btnLoadSampleFile.addEventListener('click', async () => {
      try {
        const resp = await fetch('samples/last-column-9x5.png', { cache: 'no-store' });
        if (!resp.ok) throw new Error('HTTP ' + resp.status);
        const buf = await resp.arrayBuffer();
        const img = await decodeBufferToImage(buf, 'image/png', 'samples/last-column-9x5.png');
        loadSourceImage(img, 'samples/last-column-9x5.png（附带样例文件）', 'sample-file');
        toast('已载入仓库附带的 samples/last-column-9x5.png');
      } catch (err) {
        toast('无法读取 samples 文件（用本地服务器打开本页，或用「选择本地 RGBA PNG」选择 proof/samples/ 下的文件）', true);
      }
    });

    els.threshold.addEventListener('input', () => {
      state.threshold = Number(els.threshold.value);
      els.thresholdVal.textContent = String(state.threshold);
      paintRange(els.threshold);
      els.cardThreshold.textContent = String(state.threshold);
      clearTimeout(thresholdTimer);
      thresholdTimer = setTimeout(() => {
        if (!state.source) return;
        state.exportPack = null;
        els.exportBanner.hidden = true;
        const proof = AlphaProof.buildProof(state.source, state.threshold);
        state.proof = proof;
        if (viewer) {
          viewer.setCorrected(proof.corrected);
          viewer.setState({ threshold: state.threshold });
        }
        renderSummary(proof);
        renderTables();
      }, 110);
    });

    els.levelChips.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-lock-level]');
      if (!btn) return;
      const v = btn.dataset.lockLevel === 'auto' ? 'auto' : Number(btn.dataset.lockLevel);
      setLock(v);
    });

    els.distance.addEventListener('input', () => setDist(sliderToDist(els.distance.value), false));
    els.btnResetCamera.addEventListener('click', () => {
      if (!state.proof) return;
      setDist(fitDistance(state.proof.source.width / state.proof.source.height));
      toast('机位已复位');
    });
    els.canvas.addEventListener('wheel', (e) => {
      e.preventDefault();
      const factor = Math.exp(e.deltaY * 0.0012);
      setDist(state.dist * factor);
    }, { passive: false });

    els.filterMode.addEventListener('change', () => {
      state.filter = els.filterMode.value;
      if (viewer) viewer.setFilter(state.filter);
    });
    els.viewMode.addEventListener('change', () => {
      state.mode = els.viewMode.value;
      if (viewer) viewer.setState({ mode: state.mode });
    });
    els.gridToggle.addEventListener('change', () => {
      state.grid = els.gridToggle.checked;
      if (viewer) viewer.setState({ grid: state.grid });
    });

    document.querySelector('.stats-section').addEventListener('click', (e) => {
      const dl = e.target.closest('[data-dl-chain]');
      if (dl) {
        downloadLevel(dl.dataset.dlChain, Number(dl.dataset.dlLevel));
        return;
      }
      const lockBtn = e.target.closest('[data-lock]');
      if (lockBtn) {
        setLock(Number(lockBtn.dataset.lock));
        return;
      }
      const row = e.target.closest('tr[data-level]');
      if (row) setLock(Number(row.dataset.level));
    });

    els.btnExportZip.addEventListener('click', exportZip);
    els.btnRunCheck.addEventListener('click', () => runSelfCheck());
  }

  // ---------- 启动 ----------
  function boot() {
    paintRange(els.threshold);
    paintRange(els.distance);
    syncDistanceSlider();
    wire();

    try {
      viewer = new ProofViewer(els.canvas);
      viewer.onHud = updateHud;
      viewer.onContextLost = () => {
        els.webglError.hidden = false;
        els.webglError.textContent = 'WebGL 上下文丢失，请刷新页面。';
      };
      viewer.setFilter(els.filterMode.value);
      viewer.setState({
        threshold: state.threshold,
        mode: els.viewMode.value,
        grid: els.gridToggle.checked,
        dist: state.dist
      });
    } catch (err) {
      console.error(err);
      viewer = null;
      els.webglError.hidden = false;
      els.webglError.textContent =
        'WebGL2 初始化失败：' + err.message + '。统计、导出与自检仍可使用；请用新版 Chrome / Edge / Safari / Firefox 打开。';
      setText(els.hudText, 'WebGL2 不可用');
    }

    runSelfCheck();

    const sample = new URLSearchParams(location.search).get('sample');
    if (sample === 'lastcol') {
      loadSourceImage(ProofTextures.makeLastColumnSample(), 'last-column-9x5.png（URL 参数指定）', 'builtin-95');
    } else if (sample === 'lastrow') {
      loadSourceImage(ProofTextures.makeLastRowSample ? ProofTextures.makeLastRowSample() : ProofTextures.makeLastColumnSample(),
        'last-row-5x9.png（URL 参数指定）', 'builtin-95');
    } else {
      loadSourceImage(ProofTextures.makeStripHoleTexture(), 'strip-holes-512x128.png（内置可重建）', 'builtin-strip');
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }
})();
