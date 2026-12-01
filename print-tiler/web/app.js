/**
 * 浏览器界面逻辑：全部在本机运行，图片不离开浏览器。
 * 复用与 CLI 完全相同的核心模块，保证屏幕预览与打印输出同一套几何/像素逻辑。
 */
import { computeLayout } from '../src/layout.js';
import { renderPlainPage, renderMarkedPage, countInkInsideContentBox } from '../src/pages.js';
import {
  verifyOverlapPairs, reassemblePlainPages, diffRasters, physicalShiftToPx,
} from '../src/reassemble.js';
import { buildManifest } from '../src/manifest.js';
import { readPngFile, rasterToBlob } from '../src/browser-io.js';
import { PAPER_PRESETS } from '../src/paper.js';

const state = {
  source: null,
  fileName: null,
  layout: null,
  plainPages: [],
  markedPages: [],
};

const $ = (id) => document.getElementById(id);

function numberValue(id, fallback) {
  const v = Number($(id).value);
  return Number.isFinite(v) ? v : fallback;
}

function currentConfig() {
  const preset = $('paper').value;
  const presetDef = PAPER_PRESETS[preset];
  const orientation = $('orientation').value;
  return {
    paper: presetDef.paper,
    printable: presetDef.printable,
    orientation,
    mural: {
      width: numberValue('mural-width', NaN),
      height: numberValue('mural-height', NaN),
    },
    overlap: numberValue('overlap', 20),
    markBand: numberValue('mark-band', 8),
    markDpi: numberValue('mark-dpi', 150),
  };
}

function setStatus(message, isError = false) {
  const el = $('status');
  el.textContent = message;
  el.className = isError ? 'status error' : 'status ok';
}

async function onFileSelected(file) {
  try {
    const decoded = await readPngFile(file);
    state.source = { width: decoded.width, height: decoded.height, data: decoded.data };
    state.fileName = file.name;
    $('source-info').textContent = `${file.name}：${decoded.width} × ${decoded.height} px`
      + (decoded.dpi ? `，内嵌 ${decoded.dpi.toFixed(0)} DPI` : '');
    setStatus('图像已载入，可生成分幅。');
    await generate();
  } catch (error) {
    setStatus(`读取失败：${error.message}`, true);
  }
}

async function generate() {
  if (!state.source) {
    setStatus('请先选择 PNG 图像。', true);
    return;
  }
  try {
    const cfg = currentConfig();
    const layout = computeLayout({
      imageWidth: state.source.width,
      imageHeight: state.source.height,
      mural: cfg.mural,
      paper: cfg.paper,
      printable: cfg.printable,
      overlap: cfg.overlap,
      markBand: cfg.markBand,
      orientation: cfg.orientation,
    });
    state.layout = layout;

    const plainPages = layout.pages.map((_, i) => renderPlainPage(layout, i, state.source));
    state.plainPages = plainPages;
    state.markedPages = layout.pages.map((_, i) =>
      renderMarkedPage(layout, i, state.source, { markDpi: cfg.markDpi }));

    // 校核：重叠配对 + 内容框墨迹零侵入。
    const overlap = verifyOverlapPairs(layout, plainPages);
    const inkResults = state.markedPages.map((marked, i) =>
      countInkInsideContentBox(layout, i, state.source, marked, cfg.markDpi));
    const inkTotal = inkResults.reduce((sum, n) => sum + n, 0);

    const back = reassemblePlainPages(layout, plainPages);
    const aligned = diffRasters(state.source, back.raster);
    const shiftPx = physicalShiftToPx(layout, 2, 1);
    const shifted = diffRasters(state.source, back.raster, shiftPx);

    renderSummary(layout, overlap, inkTotal, aligned, shifted);
    renderThumbnails(layout, cfg.markDpi);
    state._manifest = buildManifest(layout, { fileName: state.fileName });
    setStatus(`生成成功：${layout.pageCount} 页，重叠配对 ${overlap.pass ? 'PASS' : 'FAIL'}，`
      + `回拼差异 ${aligned.mismatchPixels}px，标记越界 ${inkTotal}px。`);
  } catch (error) {
    setStatus(`生成失败：${error.message}`, true);
  }
}

function renderSummary(layout, overlap, inkTotal, aligned, shifted) {
  const rows = [
    ['成品尺寸', `${layout.mural.width.toFixed(2)} × ${layout.mural.height.toFixed(2)} mm（${layout.fitMode}）`],
    ['纸张方向', layout.orientation === 'portrait' ? '竖向' : '横向'],
    ['网格', `${layout.gridX.count} 列 × ${layout.gridY.count} 行 = ${layout.pageCount} 页`],
    ['重叠 / 步长', `${layout.overlap} mm / X ${layout.gridX.step} · Y ${layout.gridY.step} mm`],
    ['等效分辨率', `${layout.effectiveDpi.toFixed(1)} DPI（${layout.scalePxPerMm.toFixed(3)} px/mm）`],
    ['重叠配对', `${overlap.pass ? 'PASS' : 'FAIL'}（${overlap.mismatchPixels} 差异像素）`],
    ['标记越界', `${inkTotal} 像素（应为 0）`],
    ['零位移回拼', `${aligned.mismatchPixels} 差异像素`],
    ['2mm/1mm 错位演示', `${shifted.mismatchPixels} 差异像素（预检对照）`],
  ];
  $('summary').innerHTML = rows.map(([k, v]) =>
    `<tr><th scope="row">${k}</th><td>${v}</td></tr>`).join('');
}

function renderThumbnails(layout, markDpi) {
  const wrap = $('thumbnails');
  wrap.innerHTML = '';
  state.markedPages.forEach((raster, i) => {
    const page = layout.pages[i];
    const card = document.createElement('article');
    card.className = 'page-card';
    const canvas = document.createElement('canvas');
    canvas.width = raster.width;
    canvas.height = raster.height;
    canvas.getContext('2d').putImageData(raster.toImageData(), 0, 0);
    const label = document.createElement('p');
    label.textContent = `${page.id}（${page.contentBox.width.toFixed(0)}×${page.contentBox.height.toFixed(0)} mm）`;
    const dl = document.createElement('button');
    dl.type = 'button';
    dl.textContent = '下载此页 PNG';
    dl.addEventListener('click', () => downloadMarked(i, markDpi));
    card.append(canvas, label, dl);
    wrap.append(card);
  });
}

async function downloadMarked(index, dpi) {
  const blob = await rasterToBlob(state.markedPages[index], dpi);
  triggerDownload(blob, `${state.layout.pages[index].id}-marked.png`);
}

function triggerDownload(blob, name) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

async function downloadAll() {
  if (!state.layout) {
    setStatus('请先生成分幅。', true);
    return;
  }
  const dpi = currentConfig().markDpi;
  for (let i = 0; i < state.markedPages.length; i += 1) {
    const blob = await rasterToBlob(state.markedPages[i], dpi);
    triggerDownload(blob, `${state.layout.pages[i].id}-marked.png`);
  }
  setStatus('已逐页触发下载。');
}

async function downloadReassembly() {
  if (!state.layout) {
    setStatus('请先生成分幅。', true);
    return;
  }
  const back = reassemblePlainPages(state.layout, state.plainPages);
  const blob = await rasterToBlob(back.raster, state.layout.effectiveDpi);
  triggerDownload(blob, 'reassembly.png');
}

function downloadManifest() {
  if (!state._manifest) {
    setStatus('请先生成分幅。', true);
    return;
  }
  const blob = new Blob([JSON.stringify(state._manifest, null, 2)], { type: 'application/json' });
  triggerDownload(blob, 'manifest.json');
}

function bind() {
  $('file').addEventListener('change', (e) => {
    if (e.target.files[0]) onFileSelected(e.target.files[0]);
  });
  $('generate').addEventListener('click', generate);
  $('download-all').addEventListener('click', downloadAll);
  $('download-reassembly').addEventListener('click', downloadReassembly);
  $('download-manifest').addEventListener('click', downloadManifest);
  for (const id of ['paper', 'orientation', 'mural-width', 'mural-height', 'overlap', 'mark-band', 'mark-dpi']) {
    $(id).addEventListener('change', () => { if (state.source) generate(); });
  }
}

bind();
