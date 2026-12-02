// Offline HTML preview. Images are referenced by relative path, so the page
// stays small even for a multi-megapixel source and still opens directly from
// disk (file://) as long as the PNGs sit next to it in the run directory.
//
// Requirement 4: the preview shows every image at *actual pixel size* by
// default (no CSS smoothing, a checkerboard behind transparency), offers
// integer zoom for inspection, and labels every image with its intrinsic
// dimensions plus the shared alignment coordinates.

function escapeHtml(text) {
  return String(text)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

function panel(id, title, image, note, src) {
  return `
    <figure class="panel">
      <div class="zoom" role="group" aria-label="zoom for ${escapeHtml(title)}">
        <button type="button" data-zoom="1" class="active">1×</button>
        <button type="button" data-zoom="2">2×</button>
        <button type="button" data-zoom="4">4×</button>
        <button type="button" data-zoom="8">8×</button>
        <span class="dims">${image.width}×${image.height} px</span>
      </div>
      <div class="stage">
        <img id="${id}" src="${escapeHtml(src)}" width="${image.width}" height="${image.height}"
             alt="${escapeHtml(title)}" data-natural-width="${image.width}" data-natural-height="${image.height}">
      </div>
      <figcaption>
        <strong>${escapeHtml(title)}</strong>
        <span class="note">${escapeHtml(note)}</span>
      </figcaption>
    </figure>`;
}

function gapRows(label, list) {
  return list.map((b) => `
    <tr>
      <td>${label}</td>
      <td>${b.source.x}, ${b.source.y}, ${b.source.width}×${b.source.height}</td>
      <td>${b.separationPixels} px</td>
      <td>${b.outputComponents.length}</td>
      <td>${b.sourcePoint ? `${b.sourcePoint.x}, ${b.sourcePoint.y}` : '—'}</td>
    </tr>`).join('');
}

/**
 * @param {object} options
 * @param {object} options.report
 * @param {{source:object,average:object,protected:object,difference:object,annotatedAverage:object,annotated:object}} options.images
 * @param {Record<string,string>} options.sources relative file name per image key
 */
export function renderPreviewHtml({ report, images, sources }) {
  const src = (key) => sources[key];
  const r = report;
  const checks = r.verdict.checks.map((check) => `
    <li class="${check.ok ? 'ok' : 'warn'}"><span>${escapeHtml(check.id)}</span>
    <small>${escapeHtml(check.detail)}</small></li>`).join('');

  const gapTableRows = gapRows('ordinary', r.average.qa.breaks) + gapRows('protected', r.protected.qa.breaks);
  const lostRows = [...r.average.qa.lost.map((item) => ['ordinary', item]), ...r.protected.qa.lost.map((item) => ['protected', item])]
    .map(([label, item]) => `
      <tr><td>${label}</td><td>${item.source.x}, ${item.source.y}, ${item.source.width}×${item.source.height}</td>
      <td>${item.sourcePixels}</td><td>${item.peakCoverage}</td></tr>`).join('');

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Line-art shrink preview — ${escapeHtml(r.name)}</title>
<style>
  :root {
    color-scheme: dark;
    --bg: #0e1116; --fg: #e8edf3; --muted: #98a6b5; --line: #2a3441;
    --ok: #58c98a; --warn: #ffb454; --accent: #74b9ff;
    --checker-a: #1a2029; --checker-b: #222a35;
  }
  * { box-sizing: border-box; }
  body { margin: 0; background: var(--bg); color: var(--fg);
    font: 14px/1.5 ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif; }
  header { padding: 20px 24px 8px; max-width: 1400px; margin: 0 auto; }
  h1 { margin: 0 0 4px; font-size: 20px; }
  h2 { font-size: 15px; margin: 28px 0 10px; color: var(--muted); text-transform: uppercase; letter-spacing: .06em; }
  .verdict { display: inline-block; padding: 2px 10px; border-radius: 999px; font-weight: 600; }
  .verdict.ok { background: rgba(88, 201, 138, .18); color: var(--ok); }
  .verdict.warn { background: rgba(255, 180, 84, .18); color: var(--warn); }
  main { max-width: 1400px; margin: 0 auto; padding: 0 24px 48px; }
  .grid { display: flex; flex-wrap: wrap; gap: 20px; align-items: flex-start; }
  .panel { margin: 0; background: #131922; border: 1px solid var(--line); border-radius: 10px; overflow: hidden; }
  .zoom { display: flex; gap: 4px; align-items: center; padding: 6px 8px; border-bottom: 1px solid var(--line); }
  .zoom button { background: #1b2430; color: var(--fg); border: 1px solid var(--line);
    border-radius: 6px; padding: 2px 8px; cursor: pointer; font: inherit; font-size: 12px; }
  .zoom button.active { border-color: var(--accent); color: var(--accent); }
  .zoom .dims { margin-left: auto; color: var(--accent); font-variant-numeric: tabular-nums; font-size: 12px; }
  .stage {
    overflow: auto; max-width: 92vw; max-height: 70vh;
    background-color: var(--checker-a);
    background-image:
      linear-gradient(45deg, var(--checker-b) 25%, transparent 25%, transparent 75%, var(--checker-b) 75%),
      linear-gradient(45deg, var(--checker-b) 25%, transparent 25%, transparent 75%, var(--checker-b) 75%);
    background-size: 16px 16px; background-position: 0 0, 8px 8px;
  }
  .stage img { display: block; image-rendering: pixelated; max-width: none; }
  figcaption { padding: 8px 12px 10px; display: flex; flex-wrap: wrap; gap: 4px 12px; align-items: baseline; }
  .note { color: var(--muted); font-size: 12px; }
  table { border-collapse: collapse; width: 100%; font-variant-numeric: tabular-nums; }
  th, td { text-align: left; padding: 6px 10px; border-bottom: 1px solid var(--line); }
  th { color: var(--muted); font-weight: 600; }
  ul.checks { list-style: none; padding: 0; margin: 0; display: grid; gap: 6px; }
  ul.checks li { padding: 8px 12px; border-radius: 8px; border: 1px solid var(--line); background: #131922; }
  ul.checks li.ok { border-left: 3px solid var(--ok); }
  ul.checks li.warn { border-left: 3px solid var(--warn); }
  ul.checks small { display: block; color: var(--muted); }
  code { background: #1a212b; padding: 1px 5px; border-radius: 4px; }
  .align-formula { color: var(--muted); font-size: 12px; }
  .align-formula code { color: var(--accent); }
</style>
</head>
<body>
<header>
  <h1>Line-art shrink preview — ${escapeHtml(r.name)}</h1>
  <p>
    ${r.source.width}×${r.source.height} → ${r.target.width}×${r.target.height} ·
    scale ${r.alignment.scale.x.toFixed(4)} × ${r.alignment.scale.y.toFixed(4)} ·
    <span class="verdict ${r.verdict.ok ? 'ok' : 'warn'}">${r.verdict.ok ? 'PASS' : 'REVIEW'}</span>
  </p>
</header>
<main>
  <h2>Checks</h2>
  <ul class="checks">${checks}</ul>

  <h2>Source</h2>
  <div class="grid">
    ${panel('source', 'Source line art', images.source, 'transparent PNG on a checkerboard; zoom is an integer magnification', src('source'))}
  </div>

  <h2>Results (1× = actual pixels)</h2>
  <div class="grid">
    ${panel('average', 'Ordinary shrink (area average)', images.average, 'baseline a normal image editor or atlas packer produces', src('average'))}
    ${panel('annotatedAverage', 'Ordinary + QA markers', images.annotatedAverage, 'red ring = visible break in the ordinary result', src('annotatedAverage'))}
    ${panel('protected', 'Thin-line protected shrink', images.protected, 'same area footprint; protected line cores are lifted', src('protected'))}
    ${panel('diff', 'Difference (amplified ×' + r.settings.diffGain + ')', images.difference, 'red = protected adds coverage, cyan = removes, grey = identical', src('difference'))}
    ${panel('annotated', 'Protected + QA markers', images.annotated, 'red ring = visible break in the protected result', src('annotated'))}
  </div>

  <h2>Connectivity QA</h2>
  <table>
    <thead><tr><th>result</th><th>source comps</th><th>output comps</th><th>breaks</th><th>lost</th><th>merges</th></tr></thead>
    <tbody>
      <tr><td>ordinary</td><td>${r.average.qa.summary.sourceComponents}</td><td>${r.average.qa.summary.outputComponents}</td>
        <td>${r.average.qa.summary.breakCount}</td><td>${r.average.qa.summary.lostCount}</td><td>${r.average.qa.summary.mergeCount}</td></tr>
      <tr><td>protected</td><td>${r.protected.qa.summary.sourceComponents}</td><td>${r.protected.qa.summary.outputComponents}</td>
        <td>${r.protected.qa.summary.breakCount}</td><td>${r.protected.qa.summary.lostCount}</td><td>${r.protected.qa.summary.mergeCount}</td></tr>
    </tbody>
  </table>
  <p class="note">Visibility floor for this report: ${r.settings.visibilityFloor} alpha; source hysteresis strong ${r.settings.sourceThresholds.strong} / weak ${r.settings.sourceThresholds.weak}.</p>

  <h2>Reported gaps (source-space boxes)</h2>
  ${gapTableRows ? `
  <table>
    <thead><tr><th>result</th><th>source box x, y, w×h</th><th>gap</th><th>pieces</th><th>gap centre</th></tr></thead>
    <tbody>${gapTableRows}</tbody>
  </table>` : '<p class="note">No visible breaks reported in either result.</p>'}

  ${lostRows ? `
  <h2>Lost strokes</h2>
  <table>
    <thead><tr><th>result</th><th>source box x, y, w×h</th><th>source px</th><th>peak coverage</th></tr></thead>
    <tbody>${lostRows}</tbody>
  </table>` : ''}

  <h2>Alignment</h2>
  <p class="align-formula">
    Both images use a top-left origin; pixel (0,0) covers [0,1)×[0,1) and its centre is (0.5,0.5).
    Source pixel centre → output bin: <code>${escapeHtml(r.alignment.forward.x)}</code> ;
    <code>${escapeHtml(r.alignment.forward.y)}</code>.<br>
    Output pixel centre → source point: <code>${escapeHtml(r.alignment.inverse.x)}</code> ;
    <code>${escapeHtml(r.alignment.inverse.y)}</code>.
  </p>
  <table>
    <thead><tr><th>landmark</th><th>source</th><th>output</th></tr></thead>
    <tbody>${r.alignment.landmarks.map((lm) => `
      <tr><td>${escapeHtml(lm.name)}</td><td>${fmtPoint(lm.source)}</td><td>${fmtPoint(lm.output)}</td></tr>`).join('')}
    </tbody>
  </table>

  <h2>Thin-line retention &amp; soft areas</h2>
  <table>
    <thead><tr><th>result</th><th>mean core alpha</th><th>p10 core alpha</th><th>faint (&lt;0.2)</th></tr></thead>
    <tbody>
      <tr><td>ordinary</td><td>${r.comparison.retention.average.meanAlpha.toFixed(3)}</td>
        <td>${r.comparison.retention.average.p10Alpha.toFixed(3)}</td>
        <td>${(r.comparison.retention.average.faintFraction * 100).toFixed(1)}%</td></tr>
      <tr><td>protected</td><td>${r.comparison.retention.protected.meanAlpha.toFixed(3)}</td>
        <td>${r.comparison.retention.protected.p10Alpha.toFixed(3)}</td>
        <td>${(r.comparison.retention.protected.faintFraction * 100).toFixed(1)}%</td></tr>
    </tbody>
  </table>
  <p class="note">
    Soft integrity: ${r.comparison.softIntegrity.changedPixels}/${r.comparison.softIntegrity.samples} distant soft pixels changed.
    Changes inside protection: ${(r.comparison.protectionLocality.locality * 100).toFixed(2)}%.
    Transparent pixels with hidden RGB: ${r.comparison.hiddenUndercolourOutput.transparentPixelsWithRgb}
    (source: ${r.source.hiddenUndercolour.transparentPixelsWithRgb}).
  </p>
</main>
<script>
  // Integer zoom only. 1x is the honest actual-pixel view.
  document.querySelectorAll('.panel').forEach((panelEl) => {
    const img = panelEl.querySelector('img');
    const buttons = [...panelEl.querySelectorAll('[data-zoom]')];
    const naturalW = Number(img.dataset.naturalWidth);
    const naturalH = Number(img.dataset.naturalHeight);
    const apply = (zoom) => {
      img.style.width = (naturalW * zoom) + 'px';
      img.style.height = (naturalH * zoom) + 'px';
      for (const button of buttons) button.classList.toggle('active', Number(button.dataset.zoom) === zoom);
    };
    for (const button of buttons) {
      button.addEventListener('click', () => apply(Number(button.dataset.zoom)));
    }
    apply(1);
  });
</script>
</body>
</html>
`;
}

function fmtPoint(point) {
  if (!point) return '—';
  return `(${Number(point.x.toFixed(2))}, ${Number(point.y.toFixed(2))})`;
}
