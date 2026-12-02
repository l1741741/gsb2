// Offline gallery index for a directory of shrink runs.
//
//   node bin/make-gallery.js <dir> [<dir> ...]
//
// Each run directory written by the pipeline is popped into one page with its
// verdict, so a reviewer can compare ordinary vs protected across the whole
// sample set without opening 13 files one by one. All images stay on disk;
// the gallery links to the full previews.

import { readdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join, resolve, basename } from 'node:path';

function escapeHtml(text) {
  return String(text)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

function findReports(roots) {
  const reports = [];
  for (const root of roots) {
    const dir = resolve(root);
    if (!existsSync(dir)) continue;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.report.json')) continue;
      const path = join(dir, entry.name);
      try {
        reports.push({ path, dir, report: JSON.parse(readFileSync(path, 'utf8')) });
      } catch (error) {
        reports.push({ path, dir, error: error.message });
      }
    }
  }
  return reports.sort((a, b) => (a.report?.name ?? '').localeCompare(b.report?.name ?? '')
    || (a.report?.target.width ?? 0) - (b.report?.target.width ?? 0));
}

export function writeGallery({ dirs, outPath }) {
  const reports = findReports(dirs);
  const rows = reports.map(({ report, dir, error, path }) => {
    if (error) {
      return `<tr class="bad"><td colspan="6">${escapeHtml(path)} — ${escapeHtml(error)}</td></tr>`;
    }
    const rel = (suffix) => {
      // Report stores absolute file paths; link with a path relative to the
      // gallery so the directory can be moved as a whole.
      const file = report.files?.[suffix];
      if (!file) return '';
      return file.startsWith(dir) ? basename(file) : file;
    };
    const checks = report.verdict.checks.map((check) => `${check.ok ? '✓' : '✗'} ${check.id}`).join('<br>');
    return `
      <tr>
        <td><strong>${escapeHtml(report.name)}</strong><br><small>${report.source.width}×${report.source.height} → ${report.target.width}×${report.target.height}</small></td>
        <td class="${report.verdict.ok ? 'ok' : 'bad'}">${report.verdict.ok ? 'PASS' : 'REVIEW'}</td>
        <td>${report.average.qa.summary.breakCount} → ${report.protected.qa.summary.breakCount}</td>
        <td>${report.comparison.retention.average.meanAlpha.toFixed(2)} → ${report.comparison.retention.protected.meanAlpha.toFixed(2)}</td>
        <td>${report.comparison.softIntegrity.changedPixels}/${report.comparison.softIntegrity.samples}</td>
        <td><small>${checks}</small></td>
        <td>
          <a href="${escapeHtml(rel('average'))}">ordinary</a> ·
          <a href="${escapeHtml(rel('protected'))}">protected</a> ·
          <a href="${escapeHtml(rel('difference'))}">diff</a> ·
          <a href="${escapeHtml(rel('annotatedAverage'))}">qa ordinary</a> ·
          <a href="${escapeHtml(rel('annotated'))}">qa protected</a> ·
          <a href="${escapeHtml(rel('preview'))}">preview</a>
        </td>
      </tr>`;
  }).join('');

  const html = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Line-art shrink gallery</title>
<style>
  :root { color-scheme: dark; --bg:#0e1116; --fg:#e8edf3; --muted:#98a6b5; --line:#2a3441; --ok:#58c98a; --bad:#ff7a7a; }
  body { margin:0; background:var(--bg); color:var(--fg); font:14px/1.5 ui-sans-serif,system-ui,sans-serif; }
  main { max-width:1200px; margin:0 auto; padding:24px; }
  h1 { font-size:20px; margin:0 0 4px; }
  p.sub { color:var(--muted); margin:0 0 20px; }
  table { border-collapse:collapse; width:100%; font-variant-numeric:tabular-nums; }
  th,td { text-align:left; padding:8px 10px; border-bottom:1px solid var(--line); vertical-align:top; }
  th { color:var(--muted); }
  td.ok { color:var(--ok); font-weight:600; }
  td.bad { color:var(--bad); font-weight:600; }
  a { color:#74b9ff; }
  small { color:var(--muted); }
</style>
</head>
<body><main>
  <h1>Line-art shrink gallery</h1>
  <p class="sub">${reports.length} report(s). “breaks” shows ordinary → protected; “retention” shows mean line-core alpha.</p>
  <table>
    <thead><tr><th>sample</th><th>verdict</th><th>breaks</th><th>retention</th><th>soft changed</th><th>checks</th><th>files</th></tr></thead>
    <tbody>${rows}</tbody>
  </table>
</main></body></html>
`;
  writeFileSync(outPath, html);
  return { outPath, count: reports.length };
}

if (process.argv[1] && process.argv[1].endsWith('make-gallery.js')) {
  const args = process.argv.slice(2);
  let outPath = null;
  const dirs = [];
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === '--out') outPath = args[++i];
    else if (args[i] === '-h' || args[i] === '--help') {
      process.stderr.write('usage: make-gallery <run-dir> [<run-dir> ...] [--out <index.html>]\n');
      process.exit(0);
    } else dirs.push(args[i]);
  }
  if (!dirs.length) {
    process.stderr.write('usage: make-gallery <run-dir> [<run-dir> ...] [--out <index.html>]\n');
    process.exit(2);
  }
  if (!outPath) outPath = join(resolve(dirs[0]), '..', 'index.html');
  const { count } = writeGallery({ dirs, outPath });
  console.log(`wrote ${outPath} with ${count} report(s)`);
}
