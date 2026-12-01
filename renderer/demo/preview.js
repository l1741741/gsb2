// Browser viewer for generated line-art runs. It reads the artifacts the CLI
// wrote under samples/lineart and draws them at an explicit integer zoom on a
// checkerboard. It never resamples: every canvas shows real output pixels, and
// all panels share one zoom so source and output can be compared by eye.

const BASE = '../samples/lineart';

const state = {
  index: null,
  runId: null,
  zoom: 8,
  loaded: null,
};

const elements = {
  sample: document.querySelector('#sample'),
  zoom: document.querySelector('#zoom'),
  refresh: document.querySelector('#refresh'),
  source: document.querySelector('#source'),
  plain: document.querySelector('#plain'),
  line: document.querySelector('#line'),
  diff: document.querySelector('#diff'),
  breaks: document.querySelector('#breaks'),
  sourceMeta: document.querySelector('#source-meta'),
  plainMeta: document.querySelector('#plain-meta'),
  lineMeta: document.querySelector('#line-meta'),
  diffMeta: document.querySelector('#diff-meta'),
  breakMeta: document.querySelector('#break-meta'),
  lineBadge: document.querySelector('#line-badge'),
  stats: document.querySelector('#stats'),
  alignment: document.querySelector('#alignment'),
  report: document.querySelector('#report'),
};

function drawChecker(context, width, height, cell = 8) {
  for (let y = 0; y < height; y += cell) {
    for (let x = 0; x < width; x += cell) {
      context.fillStyle = ((x / cell) + (y / cell)) % 2 === 0 ? '#3a4a58' : '#2c3a46';
      context.fillRect(x, y, cell, cell);
    }
  }
}

function drawImage(canvas, image, zoom) {
  const width = image.naturalWidth || image.width;
  const height = image.naturalHeight || image.height;
  canvas.width = width * zoom;
  canvas.height = height * zoom;
  const context = canvas.getContext('2d');
  context.imageSmoothingEnabled = false;
  drawChecker(context, canvas.width, canvas.height);
  context.drawImage(image, 0, 0, canvas.width, canvas.height);
}

function loadImage(url) {
  return new Promise((resolve, reject) => {
    const image = new Image();
    image.onload = () => resolve(image);
    image.onerror = () => reject(new Error(`cannot load ${url}`));
    image.src = url;
  });
}

function badge(el, verdict) {
  el.className = `badge ${verdict}`;
  el.textContent = verdict.toUpperCase();
}

function row(label, plain, line) {
  return `<tr><td>${label}</td><td>${plain}</td><td>${line}</td></tr>`;
}

function renderStats(report) {
  const plain = report.results.plain;
  const line = report.results.linePreserving;
  elements.stats.innerHTML = [
    row('尺寸', `${plain.width} × ${plain.height}`, `${line.width} × ${line.height}`),
    row('平均不透明度', plain.meanAlpha.toFixed(4), line.meanAlpha.toFixed(4)),
    row('半透明像素', plain.partialPixels, line.partialPixels),
    row('完全透明像素', plain.transparentPixels, line.transparentPixels),
    row('透明像素残留颜色', plain.dirtyTransparentPixels, line.dirtyTransparentPixels),
    row('保线抬升像素', '—', line.liftedPixels),
    row('保线抬升总量', '—', line.liftedCoverage),
    row('断线数', plain.breaks.length, line.breaks.length),
    row('保线新增断线', '—', report.results.breaksIntroducedByLinePass.length),
  ].join('');
}

function renderAlignment(report) {
  const alignment = report.alignment;
  elements.alignment.innerHTML = [
    `<tr><th>坐标空间</th><td>${alignment.coordinateSpace}</td></tr>`,
    `<tr><th>原图</th><td>${alignment.sourceSize.width} × ${alignment.sourceSize.height}</td></tr>`,
    `<tr><th>裁剪</th><td>x ${alignment.crop.x} y ${alignment.crop.y} ${alignment.crop.width} × ${alignment.crop.height}${alignment.crop.trimmed ? '（已裁边）' : ''}</td></tr>`,
    `<tr><th>目标</th><td>${alignment.targetSize.width} × ${alignment.targetSize.height}</td></tr>`,
    `<tr><th>缩放</th><td>${alignment.scale.x.toFixed(6)} × ${alignment.scale.y.toFixed(6)}</td></tr>`,
    `<tr><th>输出→原图</th><td><code>${alignment.outputToSource.formula}</code></td></tr>`,
    `<tr><th>图集放置</th><td>偏移 x ${alignment.placement.offsetX} y ${alignment.placement.offsetY}</td></tr>`,
    `<tr><th>原图未改动</th><td>${report.checks.sourceUntouched}</td></tr>`,
    `<tr><th>判定</th><td>${report.verdict}</td></tr>`,
  ].join('');
}

async function loadRun(id) {
  const runBase = `${BASE}/${id}`;
  const [reportText, source, plain, output, diff, breakImage] = await Promise.all([
    fetch(`${runBase}/report.json`).then((response) => {
      if (!response.ok) throw new Error(`report.json ${response.status}`);
      return response.json();
    }),
    loadImage(`${runBase}/input.png`),
    loadImage(`${runBase}/plain.png`),
    loadImage(`${runBase}/line-preserving.png`),
    loadImage(`${runBase}/diff.png`),
    loadImage(`${runBase}/breaks.png`),
  ]);
  state.loaded = { report: reportText, source, plain, output, diff, breakImage };
  paint();
}

function paint() {
  const { report, source, plain, output, diff, breakImage } = state.loaded;
  const zoom = state.zoom;
  // The source is larger, so its zoom is divided by the shrink factor to show
  // the same physical area as the output panels.
  const sourceZoom = Math.max(1, Math.round(zoom * Math.min(report.alignment.scale.x, report.alignment.scale.y)));
  drawImage(elements.source, source, sourceZoom);
  drawImage(elements.plain, plain, zoom);
  drawImage(elements.line, output, zoom);
  drawImage(elements.diff, diff, Math.max(1, Math.round(zoom / 2)));
  drawImage(elements.breaks, breakImage, Math.max(1, Math.round(zoom / 2)));

  elements.sourceMeta.innerHTML = `${source.naturalWidth} × ${source.naturalHeight} px · 显示 ${sourceZoom}×<br>裁剪 x ${report.alignment.crop.x} y ${report.alignment.crop.y}`;
  elements.plainMeta.innerHTML = `${report.results.plain.width} × ${report.results.plain.height} px · 显示 ${zoom}×<br>断线 ${report.results.plain.breaks.length}`;
  elements.lineMeta.innerHTML = `${report.results.linePreserving.width} × ${report.results.linePreserving.height} px · 显示 ${zoom}×<br>断线 ${report.results.linePreserving.breaks.length} · 抬升 ${report.results.linePreserving.liftedPixels} px`;
  elements.diffMeta.textContent = '橙色为保细线补回的覆盖；透明处为两版一致。';
  const findings = report.findings ?? [];
  elements.breakMeta.innerHTML = [
    report.results.linePreserving.breaks.length
      ? `${report.results.linePreserving.breaks.length} 条原连通线在输出中仍断开`
      : '保细线结果没有断线',
    report.results.plain.breaks.length
      ? `；普通缩小断开了 ${report.results.plain.breaks.length} 条`
      : '；普通缩小也没有断线',
    findings.length ? `<br>${findings.join('<br>')}` : '',
  ].join('');
  badge(elements.lineBadge, report.verdict);
  renderStats(report);
  renderAlignment(report);
  elements.report.textContent = JSON.stringify(report, null, 2);
}

async function init() {
  const index = await fetch(`${BASE}/index.json`).then((response) => response.json());
  state.index = index;
  elements.sample.innerHTML = index.generated
    .map((entry) => `<option value="${entry.id}">${entry.id} · ${entry.title}</option>`)
    .join('');
  state.runId = index.generated[0]?.id;
  elements.sample.value = state.runId;
  if (state.runId) await loadRun(state.runId);
}

elements.sample.addEventListener('change', async () => {
  state.runId = elements.sample.value;
  await loadRun(state.runId);
});
elements.zoom.addEventListener('change', () => {
  state.zoom = Number(elements.zoom.value);
  if (state.loaded) paint();
});
elements.refresh.addEventListener('click', () => {
  if (state.runId) loadRun(state.runId).catch((error) => {
    elements.report.textContent = String(error);
  });
});

init().catch((error) => {
  elements.report.textContent = `无法载入样例：${error.message}\n请先在 renderer 目录运行 node tools/lineart/generate-samples.js`;
});
