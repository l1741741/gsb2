// Gain-over-time plot as a standalone SVG, so the CLI and the browser demo
// share one visual definition of the ducking curve.

import { linearToDb } from './envelope.js';

const WIDTH = 960;
const HEIGHT = 260;
const PAD = { left: 56, right: 16, top: 24, bottom: 34 };

function e(value) {
  return String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function fmt(value, digits = 2) {
  return Number(value).toFixed(digits);
}

/**
 * @param {object} spec
 * @param {number} spec.duration        full timeline duration in seconds
 * @param {Array}  spec.columns         from envelopeColumns() (full timeline)
 * @param {number} spec.windowStart     preview window start, seconds
 * @param {number} spec.windowEnd       preview window end, seconds
 * @param {Array}  spec.segments        output of envelopeSegments()
 * @param {number} spec.floorDb         requested depth, for the y axis
 */
export function renderGainSvg({ duration, columns, windowStart, windowEnd, segments = [], floorDb = -24, title = 'Ducking gain' }) {
  const minDb = Math.min(floorDb - 4, -6);
  const x = (seconds) => PAD.left + (seconds / duration) * (WIDTH - PAD.left - PAD.right);
  const y = (db) => PAD.top + (0 - db) / (0 - minDb) * (HEIGHT - PAD.top - PAD.bottom);

  const axisLines = [];
  for (let db = 0; db >= minDb; db -= 6) {
    axisLines.push(
      `<line x1="${PAD.left}" y1="${y(db).toFixed(1)}" x2="${WIDTH - PAD.right}" y2="${y(db).toFixed(1)}" class="axis"/>` +
      `<text x="${PAD.left - 8}" y="${(y(db) + 4).toFixed(1)}" class="tick" text-anchor="end">${db} dB</text>`,
    );
  }
  const secondsStep = duration <= 12 ? 1 : duration <= 40 ? 5 : 10;
  for (let s = 0; s <= duration; s += secondsStep) {
    axisLines.push(
      `<line x1="${x(s).toFixed(1)}" y1="${PAD.top}" x2="${x(s).toFixed(1)}" y2="${HEIGHT - PAD.bottom}" class="grid"/>` +
      `<text x="${x(s).toFixed(1)}" y="${HEIGHT - PAD.bottom + 16}" class="tick" text-anchor="middle">${s}s</text>`,
    );
  }

  // Gain curve: one polyline vertex per column, using the min dB in that column.
  const path = columns.map((column) => `${x((column.start + column.end) / 2).toFixed(1)},${y(column.minDb).toFixed(1)}`).join(' ');
  const windowRect = windowEnd > windowStart
    ? `<rect x="${x(windowStart).toFixed(1)}" y="${PAD.top}" width="${Math.max(1, x(windowEnd) - x(windowStart)).toFixed(1)}" height="${HEIGHT - PAD.top - PAD.bottom}" class="window"/>`
    : '';

  const segmentRects = segments
    .filter((segment) => segment.kind === 'attack' || segment.kind === 'hold')
    .map((segment) => {
      const top = y(0);
      const bottom = y(segment.kind === 'attack' ? segment.toDb : segment.fromDb);
      return `<rect x="${x(segment.start).toFixed(1)}" y="${Math.min(top, bottom).toFixed(1)}" width="${Math.max(1, x(segment.end) - x(segment.start)).toFixed(1)}" height="${Math.abs(top - bottom).toFixed(1)}" class="${segment.kind}"/>`;
    })
    .join('');

  const legend = [
    ['attack', '攻击'],
    ['hold', '保持'],
    ['window', '试听区间'],
  ].map(([cls, label], i) => `<rect x="${PAD.left + 12 + i * 96}" y="10" width="12" height="12" class="${cls}"/><text x="${PAD.left + 29 + i * 96}" y="20" class="tick">${label}</text>`).join('');

  const windowLabel = `试听 ${fmt(windowStart, 2)}s – ${fmt(windowEnd, 2)}s · 整段 0 – ${fmt(duration, 2)}s`;

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${WIDTH}" height="${HEIGHT + 22}" viewBox="0 0 ${WIDTH} ${HEIGHT + 22}" role="img" aria-label="${e(title)}">
  <style>
    .bg { fill: #0f1a24; }
    .axis, .grid { stroke: #33505f; stroke-width: 1; vector-effect: non-scaling-stroke; }
    .grid { stroke-dasharray: 2 4; opacity: .6; }
    .tick { fill: #9fb6c5; font: 11px ui-monospace, SFMono-Regular, Menlo, monospace; }
    .curve { fill: none; stroke: #59d6ff; stroke-width: 2; }
    .attack { fill: #f0b429; opacity: .35; }
    .hold { fill: #ff6b6b; opacity: .22; }
    .window { fill: #59d6ff; opacity: .10; stroke: #59d6ff; stroke-width: 1; }
    .caption { fill: #d7e6ef; font: 12px ui-sans-serif, system-ui, sans-serif; }
  </style>
  <rect class="bg" width="${WIDTH}" height="${HEIGHT + 22}" rx="10"/>
  ${axisLines.join('\n  ')}
  ${windowRect}
  ${segmentRects}
  <polyline class="curve" points="${path}"/>
  <rect x="${PAD.left}" y="${PAD.top}" width="${WIDTH - PAD.left - PAD.right}" height="${HEIGHT - PAD.top - PAD.bottom}" fill="none" stroke="#33505f"/>
  <text x="${PAD.left}" y="${HEIGHT + 14}" class="caption">${e(windowLabel)}</text>
  ${legend}
</svg>`;
}

/**
 * Compact terminal gain plot: one column per time bucket across the whole
 * timeline, rows in 3 dB steps from 0 dB down to `floorDb`.
 */
export function renderGainText({ duration, columns, width = 64, floorDb = -24 }) {
  const bucketCount = width;
  const buckets = new Array(bucketCount).fill(Infinity);
  for (const column of columns) {
    const bucket = Math.min(bucketCount - 1, Math.floor((column.start / duration) * bucketCount));
    if (column.minDb < buckets[bucket]) buckets[bucket] = column.minDb;
  }
  const rows = [];
  const stepDb = 3;
  const rowCount = Math.floor(-floorDb / stepDb) + 1;
  // One '#' per bucket at the row nearest its lowest gain: a step plot.
  const marks = buckets.map((value) => {
    if (!Number.isFinite(value)) return 0;
    return Math.min(rowCount - 1, Math.max(0, Math.round(-value / stepDb)));
  });
  for (let rowIndex = 0; rowIndex < rowCount; rowIndex += 1) {
    let row = '';
    for (const mark of marks) row += mark === rowIndex ? '#' : rowIndex < mark ? ':' : ' ';
    const db = -rowIndex * stepDb;
    rows.push(`${String(db).padStart(4)} dB |${row}|`);
  }
  const axis = `        +${'-'.repeat(bucketCount)}+`;
  const mid = Math.floor(bucketCount / 2);
  const label = `${'0s'.padEnd(mid)}${`${fmt(duration, 1)}s`.padStart(bucketCount - mid)}`;
  return [...rows, axis, `         ${label}`].join('\n');
}

export { linearToDb };
