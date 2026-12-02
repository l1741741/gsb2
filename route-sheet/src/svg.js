// SVG rendering for single panels and full comparison sheets.
//
// One panel = one (theme x vision mode) view of exactly the same geometry and
// style assignment. Shared corridors are drawn as parallel lanes so each
// route's ownership stays readable along the shared distance; point crossings
// keep a single shared vertex and are marked with a hollow ring.

import { offsetPolyline, pointAtDistance, polylineLength } from './geometry.js';
import { DASH_PATTERNS, MARKERS } from './styles.js';
import { simulateHex } from './vision.js';
import { visionLabel } from './conflicts.js';

const SVG_NS = 'http://www.w3.org/2000/svg';
const PADDING = 36;
const LEGEND_WIDTH = 210;
const HEADER_HEIGHT = 46;
const FOOTER_HEIGHT = 30;
const BASE_LINE_WIDTH = 6;
const CASING_WIDTH = 10;
const MARKER_INTERVAL = 64;
const MARKER_SIZE = 5.5;

function escapeXml(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

function renderPoints(points) {
  return points.map((point) => `${point.x.toFixed(2)},${point.y.toFixed(2)}`).join(' ');
}

function markerPointsForRoute(route, pieces) {
  const total = polylineLength(route.points);
  const markers = [];
  for (let s = MARKER_INTERVAL / 2; s < total; s += MARKER_INTERVAL) {
    const sampled = pointAtDistance(route.points, s);
    const piece = pieces.find(
      (candidate) => candidate.routeId === route.id
        && s >= candidate.start - 0.01
        && s <= candidate.end + 0.01
        && candidate.corridorId !== null,
    ) ?? pieces.find((candidate) => candidate.routeId === route.id && s >= candidate.start - 0.01 && s <= candidate.end + 0.01);
    if (!piece) continue;
    const local = pointAtDistance(piece.points, s - piece.start);
    markers.push({ x: local.point.x, y: local.point.y, tangent: sampled.tangent, s });
  }
  return markers;
}

function markerShape(marker, x, y, size, fill, stroke) {
  const half = size;
  switch (marker) {
    case 'circle':
      return `<circle cx="${x.toFixed(2)}" cy="${y.toFixed(2)}" r="${half}" fill="${fill}" stroke="${stroke}" stroke-width="1.6"/>`;
    case 'square':
      return `<rect x="${(x - half).toFixed(2)}" y="${(y - half).toFixed(2)}" width="${half * 2}" height="${half * 2}" rx="1.2" fill="${fill}" stroke="${stroke}" stroke-width="1.6"/>`;
    case 'triangle':
      return `<polygon points="${x},${y - half - 1} ${x + half + 1},${y + half} ${x - half - 1},${y + half}" fill="${fill}" stroke="${stroke}" stroke-width="1.4" stroke-linejoin="round"/>`;
    case 'diamond':
      return `<polygon points="${x},${y - half - 1} ${x + half + 1},${y} ${x},${y + half + 1} ${x - half - 1},${y}" fill="${fill}" stroke="${stroke}" stroke-width="1.4" stroke-linejoin="round"/>`;
    case 'star':
      return starPath(x, y, half + 1.4, half * 0.55, fill, stroke);
    default:
      return '';
  }
}

function starPath(cx, cy, outer, inner, fill, stroke) {
  const points = [];
  for (let i = 0; i < 10; i += 1) {
    const radius = i % 2 === 0 ? outer : inner;
    const angle = -Math.PI / 2 + (i * Math.PI) / 5;
    points.push(`${(cx + radius * Math.cos(angle)).toFixed(2)},${(cy + radius * Math.sin(angle)).toFixed(2)}`);
  }
  return `<polygon points="${points.join(' ')}" fill="${fill}" stroke="${stroke}" stroke-width="1.3" stroke-linejoin="round"/>`;
}

function routeLaneOffset(piece, laneSpacing) {
  if (piece.corridorId === null) return 0;
  return (piece.lane - (piece.laneCount - 1) / 2) * laneSpacing;
}

// Render the complete route geometry (all pieces) into SVG path strings.
function routePaths(pieces, routeId, laneSpacing) {
  const ordered = pieces
    .filter((piece) => piece.routeId === routeId)
    .sort((a, b) => a.start - b.start);
  const groups = [];
  for (const piece of ordered) {
    const offset = routeLaneOffset(piece, laneSpacing);
    const points = offsetPolyline(piece.points, offset);
    groups.push(`M ${points.map((p) => `${p.x.toFixed(2)} ${p.y.toFixed(2)}`).join(' L ')}`);
  }
  return groups.join(' ');
}

export function renderPanel(plan, { themeName, visionMode = 'normal', zoomScale = 1, zoomLabel = null, width, height, showLegend = true }) {
  const { project, network, styleMap, issues } = plan;
  const theme = project.themes[themeName];
  const sim = (color) => simulateHex(color, visionMode);
  const bg = sim(theme.background);
  const surface = sim(theme.surface);
  const grid = sim(theme.grid);
  const labelColor = sim(theme.labelColor);
  const casingColor = sim(theme.casing);
  const laneSpacing = project.tolerances.laneSpacing;
  const bounds = network.bounds;

  const innerWidth = width - PADDING * 2 - (showLegend ? LEGEND_WIDTH : 0);
  const innerHeight = height - PADDING * 2 - HEADER_HEIGHT - FOOTER_HEIGHT;
  const fitScale = Math.min(innerWidth / bounds.width, innerHeight / bounds.height) * zoomScale;
  const viewLeft = PADDING;
  const viewTop = PADDING + HEADER_HEIGHT;
  const tx = viewLeft + (innerWidth - bounds.width * fitScale) / 2 - bounds.minX * fitScale;
  const ty = viewTop + (innerHeight - bounds.height * fitScale) / 2 - bounds.minY * fitScale;
  const transform = `translate(${tx.toFixed(2)} ${ty.toFixed(2)}) scale(${fitScale.toFixed(4)})`;

  const body = [];
  body.push(`<rect x="0" y="0" width="${width}" height="${height}" fill="${bg}"/>`);
  body.push(`<rect x="${viewLeft}" y="${viewTop}" width="${innerWidth}" height="${innerHeight}" rx="10" fill="${surface}" stroke="${grid}" stroke-width="1"/>`);

  body.push(`<g transform="${escapeXml(transform)}">`);
  // Grid in route coordinates.
  const gridStep = 40;
  const gridLines = [];
  for (let gx = Math.floor(bounds.minX / gridStep) * gridStep; gx <= bounds.maxX; gx += gridStep) {
    gridLines.push(`<line x1="${gx}" y1="${bounds.minY}" x2="${gx}" y2="${bounds.maxY}" stroke="${grid}" stroke-width="${1 / fitScale}" opacity="0.7"/>`);
  }
  for (let gy = Math.floor(bounds.minY / gridStep) * gridStep; gy <= bounds.maxY; gy += gridStep) {
    gridLines.push(`<line x1="${bounds.minX}" y1="${gy}" x2="${bounds.maxX}" y2="${gy}" stroke="${grid}" stroke-width="${1 / fitScale}" opacity="0.7"/>`);
  }
  body.push(gridLines.join(''));

  // Route casings then colored strokes, grouped by z-order (route order).
  for (const route of project.routes) {
    const path = routePaths(network.pieces, route.id, laneSpacing);
    body.push(
      `<path d="${path}" fill="none" stroke="${casingColor}" stroke-width="${CASING_WIDTH}" stroke-linecap="round" stroke-linejoin="round"/>`,
    );
  }
  for (const route of project.routes) {
    const style = styleMap.get(route.id);
    const dash = DASH_PATTERNS[style.dash].dash;
    const dashAttr = dash ? ` stroke-dasharray="${dash.join(' ')}"` : '';
    const path = routePaths(network.pieces, route.id, laneSpacing);
    body.push(
      `<path d="${path}" fill="none" stroke="${sim(route.color)}" stroke-width="${BASE_LINE_WIDTH}" stroke-linecap="round" stroke-linejoin="round"${dashAttr} data-route="${escapeXml(route.id)}"/>`,
    );
  }

  // Markers after all strokes so they sit on top.
  for (const route of project.routes) {
    const style = styleMap.get(route.id);
    if (style.marker === 'none') continue;
    const fill = sim(route.color);
    const markers = markerPointsForRoute(route, network.pieces);
    body.push(markers
      .map((point) => markerShape(style.marker, point.x, point.y, MARKER_SIZE, fill, casingColor))
      .join(''));
  }

  // Point crossings: hollow ring at the shared vertex.
  for (const hit of network.pointIntersections) {
    body.push(
      `<circle cx="${hit.point.x.toFixed(2)}" cy="${hit.point.y.toFixed(2)}" r="${CASING_WIDTH * 0.85}" fill="${surface}" stroke="${casingColor}" stroke-width="2.2"/>`,
    );
    body.push(
      `<circle cx="${hit.point.x.toFixed(2)}" cy="${hit.point.y.toFixed(2)}" r="${BASE_LINE_WIDTH * 0.55}" fill="${surface}" stroke="${labelColor}" stroke-width="1.6"/>`,
    );
  }

  // Open issues: warning badges anchored at the conflict location.
  for (const item of issues) {
    if (item.status !== 'open' || !item.location) continue;
    const anchor = item.location.point
      ?? network.corridors.find((corridor) => corridor.id === item.location.corridorId)?.centerline[0];
    if (!anchor) continue;
    const r = 11;
    body.push(
      `<g class="issue-badge" data-issue="${item.id}">`
      + `<circle cx="${anchor.x.toFixed(2)}" cy="${(anchor.y - 16).toFixed(2)}" r="${r}" fill="#c2452d" stroke="${casingColor}" stroke-width="2"/>`
      + `<text x="${anchor.x.toFixed(2)}" y="${(anchor.y - 11).toFixed(2)}" text-anchor="middle" font-size="13" font-weight="700" fill="#fff">!</text>`
      + `</g>`,
    );
  }
  body.push('</g>');

  // Header and footer.
  body.push(
    `<text x="${viewLeft}" y="${PADDING + 12}" font-size="17" font-weight="700" fill="${labelColor}">${escapeXml(theme.label)} · ${escapeXml(visionLabel(visionMode))}</text>`,
  );
  body.push(
    `<text x="${width - PADDING}" y="${PADDING + 12}" text-anchor="end" font-size="12" fill="${labelColor}" opacity="0.75">${escapeXml(project.name)} · ${Math.round(fitScale * 100)}%</text>`,
  );
  body.push(
    `<text x="${viewLeft}" y="${height - PADDING + 4}" font-size="11.5" fill="${labelColor}" opacity="0.8">${escapeXml(panelFooter(plan, zoomScale, zoomLabel))}</text>`,
  );

  if (showLegend) body.push(renderLegend(plan, sim, width, height, labelColor, bg, surface, grid, casingColor));

  const ariaText = `${project.name} ${theme.label} ${visionLabel(visionMode)}`;
  return `<svg xmlns="${SVG_NS}" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" role="img" aria-label="${escapeXml(ariaText)}">${body.join('')}</svg>`;
}

function panelFooter(plan, zoomScale, zoomLabel) {
  const open = plan.issues.filter((issue) => issue.status === 'open').length;
  const zoom = zoomLabel ?? (zoomScale < 1 ? `缩放 ${Math.round(zoomScale * 100)}%` : null);
  const zoomText = zoom ? ` · ${zoom}` : '';
  return `${plan.network.corridors.length} 条共享走廊 · ${plan.network.pointIntersections.length} 个点交叉 · ${plan.network.nearPairs.filter((pair) => pair.distance <= plan.project.tolerances.nearGap).length} 处相近并行 · 未解决问题 ${open}${zoomText}`;
}

function renderLegend(plan, sim, width, height, labelColor, bg, surface, grid, casingColor) {
  const { project, styleMap, issues } = plan;
  const x = width - LEGEND_WIDTH - PADDING + 14;
  const y = PADDING + HEADER_HEIGHT + 6;
  const rowHeight = 30;
  const legendHeight = 26 + rowHeight * project.routes.length + 18;
  const parts = [];
  parts.push(`<rect x="${x - 12}" y="${y - 18}" width="${LEGEND_WIDTH - 14}" height="${legendHeight}" rx="8" fill="${bg}" fill-opacity="0.92" stroke="${grid}"/>`);
  parts.push(`<text x="${x}" y="${y}" font-size="12.5" font-weight="700" fill="${labelColor}">图例</text>`);
  project.routes.forEach((route, index) => {
    const rowY = y + 22 + index * rowHeight;
    const style = styleMap.get(route.id);
    const dash = DASH_PATTERNS[style.dash].dash;
    const dashAttr = dash ? ` stroke-dasharray="${dash.join(' ')}"` : '';
    parts.push(`<line x1="${x}" y1="${rowY}" x2="${x + 34}" y2="${rowY}" stroke="${casingColor}" stroke-width="${CASING_WIDTH}" stroke-linecap="round"/>`);
    parts.push(`<line x1="${x}" y1="${rowY}" x2="${x + 34}" y2="${rowY}" stroke="${sim(route.color)}" stroke-width="${BASE_LINE_WIDTH}" stroke-linecap="round"${dashAttr}/>`);
    if (style.marker !== 'none') {
      parts.push(markerShape(style.marker, x + 17, rowY, MARKER_SIZE, sim(route.color), casingColor));
    }
    const lock = route.protected ? ' 🔒' : '';
    parts.push(`<text x="${x + 44}" y="${rowY + 4}" font-size="12" fill="${labelColor}">${escapeXml(route.label)}${lock}${escapeXml(` · ${DASH_PATTERNS[style.dash].label}/${MARKERS[style.marker].label}`)}</text>`);
  });

  const openIssues = issues.filter((issue) => issue.status === 'open');
  if (openIssues.length > 0) {
    const issueY = y + legendHeight - 12;
    parts.push(`<text x="${x}" y="${issueY}" font-size="11.5" fill="#c2452d" font-weight="700">未解决: ${openIssues.map((issue) => issue.id).join(', ')}</text>`);
  }
  return parts.join('');
}

// Full comparison sheet: every theme x vision mode panel, identical geometry.
export function renderSheet(plan, { panelWidth = 560, panelHeight = 430, gap = 24 } = {}) {
  const { project } = plan;
  const columns = project.visionModes.length;
  const rows = Object.keys(project.themes).length;
  const sheetWidth = PADDING * 2 + columns * panelWidth + (columns - 1) * gap;
  const sheetHeight = PADDING * 2 + rows * panelHeight + (rows - 1) * gap + 34;
  const parts = [];
  parts.push(`<svg xmlns="${SVG_NS}" viewBox="0 0 ${sheetWidth} ${sheetHeight}" width="${sheetWidth}" height="${sheetHeight}" role="img" aria-label="${escapeXml(project.name)} 昼夜色觉对照样张">`);
  parts.push(`<rect width="${sheetWidth}" height="${sheetHeight}" fill="#e9e6dd"/>`);
  parts.push(`<text x="${PADDING}" y="26" font-size="20" font-weight="700" fill="#23262b">${escapeXml(project.name)} — 白天/夜间 × 色觉模拟对照（同一几何、线形与图例）</text>`);

  const themeNames = Object.keys(project.themes);
  themeNames.forEach((themeName, row) => {
    project.visionModes.forEach((mode, column) => {
      const x = PADDING + column * (panelWidth + gap);
      const y = PADDING + 24 + row * (panelHeight + gap);
      const panel = renderPanel(plan, { themeName, visionMode: mode, width: panelWidth, height: panelHeight });
      const inner = panel.replace(/^<svg[^>]*>/, '').replace(/<\/svg>$/, '');
      parts.push(`<g data-theme="${escapeXml(themeName)}" data-mode="${escapeXml(mode)}" transform="translate(${x} ${y})">${inner}</g>`);
    });
  });
  parts.push('</svg>');
  return parts.join('');
}

// Zoom comparison strip for one theme, every declared test zoom level.
export function renderZoomStrip(plan, { themeName = 'day', panelWidth = 430, panelHeight = 340, gap = 20 } = {}) {
  const { project } = plan;
  const columns = project.testZooms.length;
  const sheetWidth = PADDING * 2 + columns * panelWidth + (columns - 1) * gap;
  const sheetHeight = PADDING * 2 + panelHeight + 30;
  const parts = [];
  parts.push(`<svg xmlns="${SVG_NS}" viewBox="0 0 ${sheetWidth} ${sheetHeight}" width="${sheetWidth}" height="${sheetHeight}" role="img" aria-label="${escapeXml(project.name)} 缩放辨识对照">`);
  parts.push(`<rect width="${sheetWidth}" height="${sheetHeight}" fill="#e9e6dd"/>`);
  parts.push(`<text x="${PADDING}" y="26" font-size="18" font-weight="700" fill="#23262b">${escapeXml(project.name)} — 缩放可辨识性对照（${escapeXml(project.themes[themeName].label)}）</text>`);
  project.testZooms.forEach((zoom, column) => {
    const x = PADDING + column * (panelWidth + gap);
    const y = PADDING + 22;
    const panel = renderPanel(plan, {
      themeName,
      visionMode: 'normal',
      zoomScale: zoom.scale,
      zoomLabel: zoom.label ?? `缩放 ${Math.round(zoom.scale * 100)}%`,
      width: panelWidth,
      height: panelHeight,
      showLegend: column === columns - 1,
    });
    parts.push(`<g transform="translate(${x} ${y})">${panel.replace(/^<svg[^>]*>/, '').replace(/<\/svg>$/, '')}</g>`);
  });
  parts.push('</svg>');
  return parts.join('');
}
