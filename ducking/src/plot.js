// Gain-over-time plot. Two renderers share one column model so the CLI, the
// SVG file and the browser demo all describe the same curve:
//
//   renderGainSvg  standalone SVG with attack/hold/release bands and an optional
//                  highlighted audition window (absolute export coordinates)
//   renderGainText compact terminal step plot
//
// The plot is always drawn against the full export timeline; a preview window is
// an overlay, so its local seconds and the export seconds are shown together.

import { linearToDb } from './envelope.js';

const WIDTH = 960;
const HEIGHT = 280;
const PAD = { left: 58, right: 18, top: 40, bottom: 38 };

function escapeXml(text) {
  return String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function fixed(value, digits = 2) {
  if (!Number.isFinite(value)) return '0';
  return value.toFixed(digits);
}

/**
 * Nice tick step for a dB axis spanning [floorDb, 0].
 */
function dbTickStep(floorDb) {
  const span = Math.abs(floorDb);
  if (span <= 8) return 2;
  if (span <= 18) return 3;
  if (span <= 36) return 6;
  return 12;
}

/**
 * @param {object} spec
 * @param {number} spec.duration            full export duration (s)
 * @param {Array}  spec.columns             output of envelopeColumns() over the whole export
 * @param {Array}  [spec.segments]          output of envelopeSegments()
 * @param {number} [spec.floorDb]           requested depth, controls the y axis
 * @param {number} [spec.windowStart]       audition window start on the export (s)
 * @param {number} [spec.windowEnd]         audition window end on the export (s)
 * @param {string} [spec.title]
 * @param {string} [spec.subtitle]
 */
export function renderGainSvg({
  duration,
  columns,
  segments = [],
  floorDb = -24,
  windowStart = null,
  windowEnd = null,
  title = 'Ducking gain',
  subtitle = '',
}) {
  const safeDuration = duration > 0 ? duration : 1;
  const minDb = Math.min(floorDb - 4, -6);
  const step = dbTickStep(minDb);
  const plotLeft = PAD.left;
  const plotRight = WIDTH - PAD.right;
  const plotTop = PAD.top;
  const plotBottom = HEIGHT - PAD.bottom;

  const x = (seconds) => plotLeft + (Math.min(Math.max(seconds, 0), safeDuration) / safeDuration) * (plotRight - plotLeft);
  const y = (db) => plotTop + ((0 - Math.max(minDb, Math.min(0, db))) / (0 - minDb)) * (plotBottom - plotTop);

  const grid = [];
  for (let db = 0; db >= minDb - 1e-9; db -= step) {
    grid.push(
      `<line x1="${plotLeft}" y1="${fixed(y(db), 1)}" x2="${plotRight}" y2="${fixed(y(db), 1)}" class="grid"/>` +
      `<text x="${plotLeft - 8}" y="${fixed(y(db) + 4, 1)}" class="tick" text-anchor="end">${db} dB</text>`,
    );
  }

  const timeStep = pickTimeStep(safeDuration);
  for (let s = 0; s <= safeDuration + 1e-9; s += timeStep) {
    grid.push(
      `<line x1="${fixed(x(s), 1)}" y1="${plotTop}" x2="${fixed(x(s), 1)}" y2="${plotBottom}" class="grid fade"/>` +
      `<text x="${fixed(x(s), 1)}" y="${plotBottom + 16}" class="tick" text-anchor="middle">${fixed(s, s % 1 === 0 ? 0 : 2)}s</text>`,
    );
  }

  // Attack / hold / release bands. Each kind gets its own class so the legend
  // and the shape of the ducking gesture are separable at a glance.
  const bands = segments.filter((segment) => segment.kind !== 'release' || segment.end > segment.start).map((segment) => {
    const top = y(0);
    const bottom = y(segment.kind === 'attack' ? segment.toDb : segment.kind === 'hold' ? segment.fromDb : segment.toDb);
    const left = x(segment.start);
    const right = x(segment.end);
    return `<rect x="${fixed(left, 1)}" y="${fixed(Math.min(top, bottom), 1)}" width="${fixed(Math.max(1, right - left), 1)}" height="${fixed(Math.abs(top - bottom), 1)}" class="${segment.kind}"/>`;
  }).join('\n  ');

  // Curve vertices: one per column at the column midpoint. Using the minimum
  // gain per column matches what the ear hears in that window.
  const points = columns.map((column) => {
    const middle = (column.start + column.end) / 2;
    return `${fixed(x(middle), 1)},${fixed(y(column.minDb), 1)}`;
  }).join(' ');

  let windowRect = '';
  let windowLabels = '';
  if (windowStart != null && windowEnd != null && windowEnd > windowStart) {
    const left = x(windowStart);
    const right = x(windowEnd);
    windowRect = `<rect x="${fixed(left, 1)}" y="${plotTop}" width="${fixed(Math.max(1, right - left), 1)}" height="${plotBottom - plotTop}" class="window"/>`;
    windowLabels =
      `<text x="${fixed(Math.min(left + 4, plotRight - 60), 1)}" y="${plotTop - 8}" class="window-label">试听 ${fixed(windowStart)}s</text>` +
      `<text x="${fixed(Math.max(right - 4, plotLeft + 4), 1)}" y="${plotTop - 8}" class="window-label" text-anchor="end">${fixed(windowEnd)}s</text>`;
  }

  const legendItems = [
    ['attack', '攻击 attack'],
    ['hold', '保持 hold'],
    ['release', '释放 release'],
    ['window', '试听窗口'],
  ];
  const legend = legendItems.map(([className, label], index) => {
    const lx = plotLeft + 8 + index * 132;
    return `<rect x="${lx}" y="12" width="12" height="12" class="${className} legend"/><text x="${lx + 17}" y="22" class="tick">${escapeXml(label)}</text>`;
  }).join('');

  const windowNote = windowStart != null && windowEnd != null && windowEnd > windowStart
    ? ` · 窗口在整段里的位置 ${fixed(windowStart)}s–${fixed(windowEnd)}s（窗口内第 t 秒 = 整段第 ${fixed(windowStart)}+t 秒）`
    : '';

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${WIDTH}" height="${HEIGHT}" viewBox="0 0 ${WIDTH} ${HEIGHT}" role="img" aria-label="${escapeXml(title)}">
  <style>
    .bg { fill: #0e1720; }
    .grid { stroke: #2b4757; stroke-width: 1; vector-effect: non-scaling-stroke; }
    .grid.fade { stroke-dasharray: 2 4; opacity: .55; }
    .tick { fill: #9ab3c3; font: 11px ui-monospace, SFMono-Regular, Menlo, monospace; }
    .curve { fill: none; stroke: #5ad1ff; stroke-width: 2.2; stroke-linejoin: round; }
    .attack { fill: #f0b429; opacity: .38; }
    .hold { fill: #ff6f61; opacity: .26; }
    .release { fill: #7ee0a2; opacity: .22; }
    .window { fill: #5ad1ff; opacity: .10; stroke: #5ad1ff; stroke-width: 1; }
    .window-label { fill: #8fe4ff; font: 11px ui-monospace, Menlo, monospace; }
    .title { fill: #e8f2f8; font: 600 13px ui-sans-serif, system-ui, sans-serif; }
    .subtitle { fill: #93adbd; font: 11px ui-monospace, Menlo, monospace; }
    .frame { fill: none; stroke: #2b4757; }
  </style>
  <rect class="bg" width="${WIDTH}" height="${HEIGHT}" rx="10"/>
  <text x="${PAD.left}" y="22" class="title">${escapeXml(title)}</text>
  ${legend}
  <text x="${WIDTH - PAD.right}" y="22" class="subtitle" text-anchor="end">${escapeXml(subtitle)}</text>
  ${grid.join('\n  ')}
  <rect class="frame" x="${plotLeft}" y="${plotTop}" width="${plotRight - plotLeft}" height="${plotBottom - plotTop}"/>
  ${windowRect}
  ${bands}
  <polyline class="curve" points="${points}"/>
  ${windowLabels}
  <text x="${PAD.left}" y="${HEIGHT - 12}" class="subtitle">${escapeXml(`整段 0–${fixed(safeDuration)}s${windowNote}`)}</text>
</svg>`;
}

function pickTimeStep(duration) {
  if (duration <= 6) return 0.5;
  if (duration <= 12) return 1;
  if (duration <= 30) return 5;
  if (duration <= 90) return 10;
  if (duration <= 240) return 30;
  return Math.ceil(duration / 8);
}

/**
 * Terminal step plot: `width` time buckets across the whole export, rows in
 * `stepDb` steps from 0 dB down to `floorDb`. Each bucket shows the lowest gain
 * in that span, which is the ducking a listener would notice.
 */
export function renderGainText({ duration, columns, width = 68, floorDb = -24, stepDb = 3 }) {
  if (!columns.length || duration <= 0) return '(no timeline)';
  const bucketCount = Math.max(8, width);
  const buckets = new Array(bucketCount).fill(Infinity);
  for (const column of columns) {
    const bucket = Math.min(bucketCount - 1, Math.max(0, Math.floor((column.start / duration) * bucketCount)));
    if (column.minDb < buckets[bucket]) buckets[bucket] = column.minDb;
  }
  const rowCount = Math.floor(-floorDb / stepDb) + 1;
  const marks = buckets.map((value) => {
    if (!Number.isFinite(value)) return 0;
    return Math.min(rowCount - 1, Math.max(0, Math.round(-value / stepDb)));
  });

  const rows = [];
  for (let row = 0; row < rowCount; row += 1) {
    let line = '';
    for (const mark of marks) line += mark === row ? '#' : row < mark ? ':' : ' ';
    const db = -row * stepDb;
    rows.push(`${String(db).padStart(4)} dB |${line}|`);
  }
  rows.push(`        +${'-'.repeat(bucketCount)}+`);
  const mid = Math.floor(bucketCount / 2);
  rows.push(`         ${'0s'.padEnd(mid)}${`${fixed(duration, 1)}s`.padStart(bucketCount - mid)}`);
  return rows.join('\n');
}

export { linearToDb };
