// Bottle preview renderer: turns a profile + placement + analysis into scene
// nodes for CanvasRenderer. The only browser object it ever touches is an
// optional decoded artwork image, so it can be unit-tested with the recording
// context.
//
// Projection facts used here (see camera.js): for a surface point at height h
// and azimuth theta,
//   screen x = r sin(theta - azimuth)
//   screen y = -cos(elevation) * h + sin(elevation) * r cos(theta - azimuth)
// so the silhouette sides sit at theta = azimuth +/- pi/2 and a cap projects
// to an ellipse of half-height sin(elevation) * r.
//
// The label is one full wrap: artwork u in [0, width] maps to azimuth
// startAngle + 2*pi*u/width. The grid draws one textured quad per
// (theta, height) cell. Each cell's affine quad mapping is exact at three
// corners and the fourth-corner residual is well under a pixel because there
// are a few hundred cells per turn. Adjacent cells sample adjacent source
// rectangles - never mirrored, never overlapped - so the artwork's left and
// right edges meet at the same meridian with the same orientation: rotating
// the camera through the seam shows one continuous strip, and a transparent
// edge reveals the opaque paper backdrop instead of black background.

import { group, polygon, polyline, texturedQuad, text } from './scene.js';
import { radiusAt, profileHeight } from './profile.js';
import { projectPoint, toScreen } from './camera.js';

export const THEME = Object.freeze({
  background: '#0e1720',
  body: '#dbe4e8',
  bodyEdge: '#95a7b1',
  paper: '#f7f2e8',
  paperEdge: '#d9cdb8',
  seam: '#f2b84b',
  seamOverlap: '#63bfe6',
  overflow: '#f2545b',
  text: '#e8f0f5',
  muted: '#9fb2bf',
  ok: '#57c88a',
  confirm: '#f2b84b',
  illegal: '#f2545b',
});

const SILHOUETTE_STEPS = 160;
const DEFAULT_COLUMNS = 144;
// How far (in columns) the texture grid starts before the seam meridian. A
// value around 0.5 puts the artwork's u=0 edge inside the grid rather than on
// its boundary, so cells exist on both sides of the seam.
const SEAM_GRID_LEAD = 0.5;
const MAX_ROWS = 72;
const TAG_FONT = '12px ui-sans-serif, system-ui, sans-serif';

const STATUS_COLORS = {
  normal: THEME.ok,
  'needs-confirmation': THEME.confirm,
  illegal: THEME.illegal,
};
const STATUS_TEXT = {
  normal: '正常',
  'needs-confirmation': '需确认',
  illegal: '不合法',
};

function clamp(value, low, high) {
  return Math.max(low, Math.min(high, value));
}

function surfaceScreen(view, profile, height, theta) {
  const radius = radiusAt(profile, height);
  const projected = projectPoint(view.camera, {
    x: radius * Math.sin(theta),
    y: height,
    z: radius * Math.cos(theta),
  });
  return toScreen(view, projected);
}

/** Azimuths whose surface normal faces the camera. */
export function frontFacing(view, theta) {
  return Math.cos(theta - view.camera.azimuth) > 0;
}

/**
 * Closed outline of the solid in screen space: both silhouette sides plus the
 * cap ellipses that stay outside the sides at the current elevation.
 */
export function bodyOutline(profile, view) {
  const camera = view.camera;
  const bodyHeight = profileHeight(profile);
  const above = Math.sin(camera.elevation) >= 0;
  const side = (height, sign) => surfaceScreen(view, profile, height, camera.azimuth + sign * Math.PI / 2);
  const arc = (height, from, to, steps) => {
    const points = [];
    for (let index = 0; index <= steps; index += 1) {
      const theta = from + ((to - from) * index) / steps;
      points.push(surfaceScreen(view, profile, height, theta));
    }
    return points;
  };
  const points = [];
  for (let index = 0; index <= SILHOUETTE_STEPS; index += 1) {
    points.push(side((bodyHeight * index) / SILHOUETTE_STEPS, 1));
  }
  const topArc = above
    ? arc(bodyHeight, camera.azimuth + Math.PI / 2, camera.azimuth + 3 * Math.PI / 2, 24)
    : arc(bodyHeight, camera.azimuth + Math.PI / 2, camera.azimuth - Math.PI / 2, 24);
  points.push(...topArc.slice(1));
  for (let index = SILHOUETTE_STEPS; index >= 0; index -= 1) {
    points.push(side((bodyHeight * index) / SILHOUETTE_STEPS, -1));
  }
  const bottomArc = above
    ? arc(0, camera.azimuth - Math.PI / 2, camera.azimuth + Math.PI / 2, 24)
    : arc(0, camera.azimuth - Math.PI / 2, camera.azimuth - 3 * Math.PI / 2, 24);
  points.push(...bottomArc.slice(1));
  points.push(points[0]);
  return points;
}

/**
 * One textured quad per visible label cell, sorted far-to-near.
 * `artwork` may be null, in which case opaque paper cells are drawn instead.
 * `artwork.image` is a decoded CanvasImageSource; `artwork.width`/
 * `artwork.height` are its pixel dimensions.
 */
export function labelCells({ profile, analysis, view, artwork = null, columns = DEFAULT_COLUMNS }) {
  const label = analysis.label;
  const bandBottom = analysis.band.bottom;
  const bandTop = analysis.band.top;
  const bodyHeight = profileHeight(profile);
  const bottom = Math.max(0, bandBottom);
  const top = Math.min(bodyHeight, bandTop);
  if (top <= bottom) return [];

  const width = label.width;
  const height = label.height;
  const rows = clamp(Math.ceil((top - bottom) / Math.max(1.2, height / 24)), 8, MAX_ROWS);
  const colCount = clamp(Math.round(columns), 48, 288);

  const turn = Math.PI * 2;

  const cells = [];
  // Start the grid a fraction of a column *before* the seam start, so the
  // artwork's left/right edge lands on an interior cell edge instead of on the
  // grid boundary. Then the u=0 and u=width columns are both real cells and
  // the seam has geometry on both sides - no 1-cell gap to show paper through.
  const firstTheta = analysis.seam.startAngle - (turn * SEAM_GRID_LEAD) / colCount;
  for (let colIndex = 0; colIndex < colCount; colIndex += 1) {
    const theta0 = firstTheta + (turn * colIndex) / colCount;
    const theta1 = firstTheta + (turn * (colIndex + 1)) / colCount;
    if (!frontFacing(view, (theta0 + theta1) / 2)) continue;
    const u0 = (width * colIndex) / colCount;
    const u1 = (width * (colIndex + 1)) / colCount;
    for (let rowIndex = 0; rowIndex < rows; rowIndex += 1) {
      const h0 = bottom + ((top - bottom) * rowIndex) / rows;
      const h1 = bottom + ((top - bottom) * (rowIndex + 1)) / rows;
      const tl = surfaceScreen(view, profile, h1, theta0);
      const tr = surfaceScreen(view, profile, h1, theta1);
      const br = surfaceScreen(view, profile, h0, theta1);
      const bl = surfaceScreen(view, profile, h0, theta0);
      cells.push({ tl, tr, br, bl, depth: bl.depth, u0, u1, h0, h1 });
    }
  }
  cells.sort((a, b) => a.depth - b.depth);

  // Dilate each quad by a fraction of a pixel about its centroid. Adjacent
  // cells share edges; without the overlap, antialiasing would leave 1-pixel
  // paper hairlines between them. The source rectangle is unchanged, so the
  // extra sliver repeats the cell's own edge colour.
  const BLEED_PX = 1.0;
  const dilate = (points) => {
    const cx = (points[0].x + points[1].x + points[2].x + points[3].x) / 4;
    const cy = (points[0].y + points[1].y + points[2].y + points[3].y) / 4;
    return points.map((point) => {
      const dx = point.x - cx;
      const dy = point.y - cy;
      const length = Math.hypot(dx, dy) || 1;
      return {
        x: point.x + (dx / length) * BLEED_PX,
        y: point.y + (dy / length) * BLEED_PX,
        depth: point.depth,
      };
    });
  };

  const image = artwork?.image ?? null;
  const imageWidth = artwork?.width ?? null;
  const imageHeight = artwork?.height ?? null;
  const canTexture = image !== null && Number.isFinite(imageWidth) && Number.isFinite(imageHeight);

  return cells.map((cell) => {
    if (!canTexture) {
      return polygon({
        points: [cell.tl, cell.tr, cell.br, cell.bl],
        fill: THEME.paper,
        stroke: THEME.paperEdge,
        lineWidth: 0.5,
      });
    }
    // Source rectangles tile the artwork exactly and share edges with their
    // neighbours: no overlap, so semi-transparent artwork composites once.
    const source = {
      x: imageWidth * (cell.u0 / width),
      y: imageHeight * (1 - (cell.h1 - bandBottom) / height),
      width: imageWidth * ((cell.u1 - cell.u0) / width),
      height: imageHeight * ((cell.h1 - cell.h0) / height),
    };
    return texturedQuad({
      image,
      points: dilate([cell.tl, cell.tr, cell.br, cell.bl]),
      source,
    });
  });
}

/**
 * Opaque paper behind the artwork, spanning the camera-facing half of the
 * band. Drawn before the cells so a transparent PNG edge shows paper, never
 * the page background. Its top and bottom follow the actual band meridian, so
 * the paper's edge and the artwork's edge coincide on the curved surface.
 */
export function paperBackdrop({ profile, analysis, view, steps = 64 }) {
  const bodyHeight = profileHeight(profile);
  const bottom = Math.max(0, analysis.band.bottom);
  const top = Math.min(bodyHeight, analysis.band.top);
  if (top <= bottom) return null;
  const camera = view.camera;
  const from = camera.azimuth - Math.PI / 2;
  const to = camera.azimuth + Math.PI / 2;
  const points = [];
  for (let index = 0; index <= steps; index += 1) {
    points.push(surfaceScreen(view, profile, top, from + ((to - from) * index) / steps));
  }
  for (let index = steps; index >= 0; index -= 1) {
    points.push(surfaceScreen(view, profile, bottom, from + ((to - from) * index) / steps));
  }
  return polygon({ points, fill: THEME.paper, stroke: THEME.paperEdge, lineWidth: 0.75 });
}

/**
 * Parts of the band that fall outside the body are drawn as a translucent red
 * ghost so an illegal placement is visible, not just a status word.
 */
export function overflowGhost({ profile, analysis, view }) {
  const bodyHeight = profileHeight(profile);
  const bandBottom = analysis.band.bottom;
  const bandTop = analysis.band.top;
  const bodyHeightClamped = profileHeight(profile);
  const segments = [];
  if (bandBottom > bodyHeightClamped) {
    segments.push({ from: bandBottom, to: bandTop });
  } else if (bandTop > bodyHeightClamped) {
    segments.push({ from: bodyHeightClamped, to: bandTop });
  }
  if (segments.length === 0) return null;
  const camera = view.camera;
  const radius = radiusAt(profile, bodyHeightClamped);
  const arc = (height, inset) => {
    const result = [];
    const steps = 60;
    for (let index = 0; index <= steps; index += 1) {
      const theta = camera.azimuth - Math.PI / 2 + (Math.PI * index) / steps;
      const point = { x: (radius + inset) * Math.sin(theta), y: height, z: (radius + inset) * Math.cos(theta) };
      result.push(toScreen(view, projectPoint(camera, point)));
    }
    return result;
  };
  const nodes = [];
  for (const segment of segments) {
    const points = [
      ...arc(segment.to, 0),
      ...arc(segment.from, 0).reverse(),
    ];
    nodes.push(polygon({ points, fill: 'rgba(242,84,91,0.35)', stroke: THEME.overflow, lineWidth: 1.5, dash: null }));
    const mid = (segment.from + segment.to) / 2;
    const labelPoint = toScreen(view, projectPoint(camera, { x: radius, y: mid, z: 0 }));
    nodes.push(text({
      x: labelPoint.x + 8,
      y: labelPoint.y,
      text: '超出瓶身',
      font: TAG_FONT,
      fill: THEME.overflow,
    }));
  }
  return group({ children: nodes });
}

/** Both meridian edges of the seam, drawn on the visible side only. */
export function seamLayer({ profile, analysis, view }) {
  const bodyHeight = profileHeight(profile);
  const bottom = Math.max(0, analysis.band.bottom);
  const top = Math.min(bodyHeight, analysis.band.top);
  if (top <= bottom) return null;
  const line = (theta, steps = 32) => {
    const points = [];
    for (let index = 0; index <= steps; index += 1) {
      points.push(surfaceScreen(view, profile, bottom + ((top - bottom) * index) / steps, theta));
    }
    return points;
  };
  const seamTheta = analysis.seam.startAngle;
  const overlapTheta = seamTheta + analysis.seam.overlapAngle;
  const children = [];
  if (frontFacing(view, seamTheta)) {
    children.push(polyline({ points: line(seamTheta), stroke: THEME.seam, lineWidth: 2.5 }));
  }
  if (analysis.seam.overlapAngle > 1e-6 && frontFacing(view, overlapTheta)) {
    children.push(polyline({ points: line(overlapTheta), stroke: THEME.seamOverlap, lineWidth: 1.5, dash: [5, 4] }));
  }
  return children.length ? group({ children }) : null;
}

/** Canvas-space status/measurement tag; the HTML panel carries the numbers. */
export function statusTag(analysis) {
  const color = STATUS_COLORS[analysis.status] ?? THEME.text;
  const h = analysis.stretch.horizontal;
  const v = analysis.stretch.vertical;
  return text({
    x: 14,
    y: 20,
    text: `${STATUS_TEXT[analysis.status] ?? analysis.status} · 周向 ${signedPercent(h.minDeviation)}…${signedPercent(h.maxDeviation)}`
      + ` · 纵向 ${signedPercent(v.minDeviation)}…${signedPercent(v.maxDeviation)}`,
    font: '13px ui-sans-serif, system-ui, sans-serif',
    fill: color,
  });
}

function signedPercent(value) {
  const sign = value > 0 ? '+' : '';
  return `${sign}${(value * 100).toFixed(1)}%`;
}

/**
 * Build the complete bottle preview scene. Layer order is body, paper,
 * artwork cells, overflow ghost, seam, tag; z-index puts the later layers on
 * top. Only camera-facing cells are emitted, and they are ordered far-to-near
 * within the layer.
 */
export function buildBottleScene({ profile, analysis, view, artwork = null, columns = DEFAULT_COLUMNS }) {
  const body = polygon({
    points: bodyOutline(profile, view),
    fill: THEME.body,
    stroke: THEME.bodyEdge,
    lineWidth: 1,
  });
  const paper = paperBackdrop({ profile, analysis, view });
  const cells = labelCells({ profile, analysis, view, artwork, columns });
  const ghost = overflowGhost({ profile, analysis, view });
  const seam = seamLayer({ profile, analysis, view });
  return group({ children: [
    group({ zIndex: 0, children: [body] }),
    group({ zIndex: 1, children: paper ? [paper] : [] }),
    group({ zIndex: 2, children: cells }),
    group({ zIndex: 3, children: ghost ? [ghost] : [] }),
    group({ zIndex: 4, children: seam ? [seam] : [] }),
    group({ zIndex: 5, children: [statusTag(analysis)] }),
  ] });
}
