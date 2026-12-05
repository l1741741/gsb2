// Presentation layer used by the demo (and covered by unit tests with a
// recording Canvas 2D context):
//   - turns an analysis result into drawing primitives for the 3D model view
//     and the 2D unfolded view,
//   - hit-tests plates in the 3D view,
//   - keeps selection and camera state in one small object.
//
// The drawing code calls only Canvas 2D methods, so it is testable without a
// browser.

import { buildCamera, computeBounds3D, cross3, dot3, normalize3, sub3 } from './camera.js';

export const PALETTE = Object.freeze({
  background: '#0d1620',
  grid: '#1b2a38',
  gridMajor: '#25394b',
  triangleFill: '#2c4459',
  triangleStroke: '#16232e',
  selectedFill: '#c98a3c',
  selectedStroke: '#ffe2b0',
  hoverFill: '#3f627e',
  holeStroke: '#ff9f6b',
  contour: '#f5f7f9',
  dimension: '#8fd3ff',
  label: '#dbe6ef',
  muted: '#7f95a8',
  axisX: '#ff7a7a',
  axisY: '#7cf3a8',
  axisZ: '#7ab9ff',
  upArrow: '#ffe066',
});

/**
 * @param {ReturnType<import('./analyze.js').analyze>} analysis
 * @param {object} [initial]
 */
export function createViewState(analysis, initial = {}) {
  const allPoints = analysis.mesh.weld.positions;
  const bounds = computeBounds3D(allPoints);
  const selectedPlateId = initial.selectedPlateId ?? analysis.plates[0]?.id ?? null;
  const distance = initial.distance ?? bounds.radius * 3.2;
  const camera = {
    yaw: initial.yaw ?? 0.9,
    pitch: initial.pitch ?? -0.35,
    distance,
    fov: initial.fov ?? 0.85,
    target: bounds.center,
  };
  return {
    analysis,
    bounds,
    selectedPlateId,
    hoveredPlateId: null,
    camera,
    viewport: { width: 640, height: 480 },
    showTriangulation: true,
    showDirection: true,
  };
}

export function selectPlate(state, plateId) {
  state.selectedPlateId = plateId === state.selectedPlateId ? null : plateId;
  return state.selectedPlateId;
}

/** Map screen position to a plate id, or null. Painter order is front-to-back. */
export function hitTestPlate(state, screenX, screenY) {
  const viewport = state.viewport;
  const camera = buildCamera(state.camera, state.bounds.center, viewport);
  const candidates = [];
  for (const plate of state.platesForHitTest) {
    for (const triangle of plate.triangles3D) {
      const projected = triangle.map((point) => camera.project(point));
      if (projected.some((point) => point === null)) continue;
      if (pointInTriangle([screenX, screenY], projected)) {
        const depth = projected.reduce((sum, point) => sum + point.z, 0) / 3;
        candidates.push({ plateId: plate.id, depth });
      }
    }
  }
  candidates.sort((a, b) => a.depth - b.depth);
  return candidates[0]?.plateId ?? null;
}

function pointInTriangle(point, triangle) {
  const px = Array.isArray(point) ? point[0] : point.x;
  const py = Array.isArray(point) ? point[1] : point.y;
  const [a, b, c] = triangle;
  const area = (b.x - a.x) * (c.y - a.y) - (c.x - a.x) * (b.y - a.y);
  if (Math.abs(area) < 0.5) return false; // edge-on triangle covers no pixels
  const sign = (x, y, p1, p2) => (x - p2.x) * (p1.y - p2.y) - (p1.x - p2.x) * (y - p2.y);
  const d1 = sign(px, py, a, b);
  const d2 = sign(px, py, b, c);
  const d3 = sign(px, py, c, a);
  const hasNegative = d1 < 0 || d2 < 0 || d3 < 0;
  const hasPositive = d1 > 0 || d2 > 0 || d3 > 0;
  return !(hasNegative && hasPositive);
}

/** Build the triangle soup used by both drawing and hit-testing. */
export function preparePlateGeometry(state) {
  const { analysis } = state;
  const positions = analysis.mesh.weld.positions;
  const plates = analysis.plates.map((plate) => {
    const triangles3D = plate.triangleIndices.map((index) => {
      const triangle = analysis.mesh.triangles[index];
      return triangle.vertices.map((vertex) => positions[vertex]);
    });
    const outline3D = plate.outer3D;
    const holes3D = plate.holes3D;
    return { id: plate.id, triangles3D, outline3D, holes3D };
  });
  state.platesForHitTest = plates;
  return plates;
}

/**
 * Draw the 3D model view.
 * @param {CanvasRenderingContext2D} context
 * @param {object} state
 */
export function drawModelView(context, state) {
  const { width, height } = state.viewport;
  const camera = buildCamera(state.camera, state.bounds.center, state.viewport);
  context.save();
  try {
    context.clearRect(0, 0, width, height);
    context.fillStyle = PALETTE.background;
    context.fillRect(0, 0, width, height);
    drawGroundGrid(context, camera, state);

    const triangles = [];
    for (const plate of state.platesForHitTest) {
      const selected = plate.id === state.selectedPlateId;
      const hovered = plate.id === state.hoveredPlateId;
      for (const triangle of plate.triangles3D) {
        const projected = triangle.map((point) => camera.project(point));
        if (projected.some((point) => point === null)) continue;
        const depth = (projected[0].z + projected[1].z + projected[2].z) / 3;
        triangles.push({
          projected,
          depth,
          selected,
          hovered,
          normal: normalize3(cross3(sub3(triangle[1], triangle[0]), sub3(triangle[2], triangle[0]))),
        });
      }
    }
    triangles.sort((a, b) => b.depth - a.depth);
    for (const item of triangles) {
      const shade = shadeColor(item.normal, camera.basis);
      context.beginPath();
      context.moveTo(item.projected[0].x, item.projected[0].y);
      context.lineTo(item.projected[1].x, item.projected[1].y);
      context.lineTo(item.projected[2].x, item.projected[2].y);
      context.closePath();
      context.fillStyle = item.selected ? PALETTE.selectedFill : item.hovered ? PALETTE.hoverFill : shade;
      context.fill();
      if (state.showTriangulation) {
        context.strokeStyle = item.selected ? PALETTE.selectedStroke : PALETTE.triangleStroke;
        context.lineWidth = item.selected ? 1.2 : 0.6;
        context.stroke();
      }
    }

    // Outline of the selected plate on top of the triangulation, so a user can
    // see where the machining contour actually falls.
    if (state.selectedPlateId) {
      const selectedPlate = state.analysis.plates.find((plate) => plate.id === state.selectedPlateId);
      if (selectedPlate) {
        drawOutline3D(context, camera, [selectedPlate.outer3D], PALETTE.selectedStroke, 1.8);
        drawOutline3D(context, camera, selectedPlate.holes3D, PALETTE.holeStroke, 1.8);
        drawDirectionGizmo(context, camera, state, selectedPlate);
        drawLabel(context, selectedPlate, camera, state);
      }
    }

    drawAxes(context, camera);
  } finally {
    context.restore();
  }
}

function drawGroundGrid(context, camera, state) {
  const { bounds } = state;
  const step = niceStep(bounds.radius / 4);
  const extent = Math.ceil((bounds.radius * 1.4) / step) * step;
  const y = bounds.min[1] - bounds.radius * 0.02;
  const x0 = Math.floor(bounds.center[0] / step) * step - extent;
  const z0 = Math.floor(bounds.center[2] / step) * step - extent;
  const segmentsX = Math.round((extent * 2) / step);
  for (let i = 0; i <= segmentsX; i += 1) {
    const x = x0 + i * step;
    const major = i % 5 === 0;
    strokeLine3D(context, camera, [x, y, z0], [x, y, z0 + extent * 2], major ? PALETTE.gridMajor : PALETTE.grid);
    strokeLine3D(context, camera, [x0, y, z0 + i * step], [x0 + extent * 2, y, z0 + i * step], major ? PALETTE.gridMajor : PALETTE.grid);
  }
}

function niceStep(value) {
  if (!(value > 0)) return 10;
  const exponent = Math.floor(Math.log10(value));
  const fraction = value / 10 ** exponent;
  const nice = fraction < 2 ? 1 : fraction < 5 ? 2 : 5;
  return nice * 10 ** exponent;
}

function drawOutline3D(context, camera, loops, color, lineWidth) {
  context.strokeStyle = color;
  context.lineWidth = lineWidth;
  for (const points of loops) {
    if (!points || points.length === 0) continue;
    context.beginPath();
    const first = camera.project(points[0]);
    if (!first) continue;
    context.moveTo(first.x, first.y);
    let valid = true;
    for (const point of points.slice(1)) {
      const projected = camera.project(point);
      if (!projected) {
        valid = false;
        break;
      }
      context.lineTo(projected.x, projected.y);
    }
    if (!valid) continue;
    context.closePath();
    context.stroke();
  }
}

function drawDirectionGizmo(context, camera, state, plate) {
  if (!state.showDirection) return;
  const origin = plate.frame.origin;
  const length = state.bounds.radius * 0.28;
  const up = plate.frame.upAxis;
  const normal = plate.frame.normal;
  drawArrow3D(context, camera, origin, up, length, PALETTE.upArrow, 'up');
  drawArrow3D(context, camera, origin, normal, length * 0.7, PALETTE.axisZ, 'n');
}

function drawArrow3D(context, camera, origin, direction, length, color, label) {
  const tip = [origin[0] + direction[0] * length, origin[1] + direction[1] * length, origin[2] + direction[2] * length];
  const start = camera.project(origin);
  const end = camera.project(tip);
  if (!start || !end) return;
  strokeLine3D(context, camera, origin, tip, color, 1.6);
  const angle = Math.atan2(end.y - start.y, end.x - start.x);
  const head = 5;
  context.strokeStyle = color;
  context.lineWidth = 1.6;
  context.beginPath();
  context.moveTo(end.x, end.y);
  context.lineTo(end.x - Math.cos(angle - 0.45) * head, end.y - Math.sin(angle - 0.45) * head);
  context.moveTo(end.x, end.y);
  context.lineTo(end.x - Math.cos(angle + 0.45) * head, end.y - Math.sin(angle + 0.45) * head);
  context.stroke();
  context.fillStyle = color;
  context.font = '11px ui-monospace, monospace';
  context.fillText(label, end.x + 5, end.y - 4);
}

function drawLabel(context, plate, camera, state) {
  const anchor = plate.outer3D[0];
  if (!anchor) return;
  const projected = camera.project(anchor);
  if (!projected) return;
  context.fillStyle = PALETTE.label;
  context.font = '12px ui-monospace, monospace';
  context.fillText(`${plate.id} · ${plate.width.toFixed(1)} × ${plate.height.toFixed(1)} ${plate.units}`,
    projected.x + 8, projected.y - 8);
}

function drawAxes(context, camera) {
  const origin = [0, 0, 0];
  const length = 40;
  drawArrow3D(context, camera, origin, [1, 0, 0], length, PALETTE.axisX, 'x');
  drawArrow3D(context, camera, origin, [0, 1, 0], length, PALETTE.axisY, 'y');
  drawArrow3D(context, camera, origin, [0, 0, 1], length, PALETTE.axisZ, 'z');
}

function strokeLine3D(context, camera, a, b, color, lineWidth = 1) {
  const start = camera.project(a);
  const end = camera.project(b);
  if (!start || !end) return;
  context.strokeStyle = color;
  context.lineWidth = lineWidth;
  context.beginPath();
  context.moveTo(start.x, start.y);
  context.lineTo(end.x, end.y);
  context.stroke();
}

function shadeColor(normal, basis) {
  const light = normalize3([0.45, 0.8, 0.35]);
  const intensity = Math.max(0.25, Math.abs(dot3(normal, light)) * 0.8 + 0.2);
  const base = { r: 0x44, g: 0x63, b: 0x7d };
  const r = Math.round(base.r * intensity);
  const g = Math.round(base.g * intensity);
  const b = Math.round(base.b * intensity);
  return `rgb(${r}, ${g}, ${b})`;
}

/**
 * Draw the 2D unfolded plate: exact outer contour + holes, dimensions in model
 * units, hole centroids and the plate-local up direction.
 */
export function drawPlateView(context, plate, { width = 640, height = 480, padding = 48, showDimensions = true } = {}) {
  context.save();
  try {
    context.clearRect(0, 0, width, height);
    context.fillStyle = PALETTE.background;
    context.fillRect(0, 0, width, height);
    if (!plate) {
      context.fillStyle = PALETTE.muted;
      context.font = '14px ui-sans-serif, sans-serif';
      context.fillText('选择一块板以查看二维展开面', padding, padding);
      return;
    }

    const scale = Math.min((width - padding * 2) / plate.width, (height - padding * 2) / plate.height);
    const offsetX = (width - plate.width * scale) / 2;
    const offsetY = (height - plate.height * scale) / 2;
    const map = ([x, y]) => [offsetX + x * scale, offsetY + y * scale];

    drawPlateGrid(context, plate, map, width, height);
    drawContour(context, plate.contour.outer, map, PALETTE.contour, 2, true);
    for (const hole of plate.contour.holes) {
      drawContour(context, hole, map, PALETTE.holeStroke, 2, true);
    }
    for (const centroid of plate.holeCentroids) {
      const [x, y] = map(centroid.xy);
      context.strokeStyle = PALETTE.holeStroke;
      context.lineWidth = 1;
      context.beginPath();
      context.moveTo(x - 5, y);
      context.lineTo(x + 5, y);
      context.moveTo(x, y - 5);
      context.lineTo(x, y + 5);
      context.stroke();
    }
    if (showDimensions) drawDimensions(context, plate, map, width, height);
    drawPlateAxes(context, plate, map);
  } finally {
    context.restore();
  }
}

function drawPlateGrid(context, plate, map, width, height) {
  const stepSource = niceStep(Math.max(plate.width, plate.height) / 8);
  context.strokeStyle = PALETTE.grid;
  context.lineWidth = 1;
  for (let x = 0; x <= plate.width + 1e-9; x += stepSource) {
    const [px] = map([x, 0]);
    context.beginPath();
    context.moveTo(px, 0);
    context.lineTo(px, height);
    context.stroke();
  }
  for (let y = 0; y <= plate.height + 1e-9; y += stepSource) {
    const [, py] = map([0, y]);
    context.beginPath();
    context.moveTo(0, py);
    context.lineTo(width, py);
    context.stroke();
  }
}

function drawContour(context, points, map, color, lineWidth, closePath) {
  if (!points || points.length === 0) return;
  context.strokeStyle = color;
  context.lineWidth = lineWidth;
  context.beginPath();
  points.forEach((point, index) => {
    const [x, y] = map(point);
    if (index === 0) context.moveTo(x, y);
    else context.lineTo(x, y);
  });
  if (closePath) context.closePath();
  context.stroke();
}

function drawDimensions(context, plate, map, width, height) {
  const [x0, y0] = map([0, 0]);
  const [x1, y1] = map([plate.width, plate.height]);
  context.strokeStyle = PALETTE.dimension;
  context.lineWidth = 1;
  // width dimension under the plate
  context.beginPath();
  context.moveTo(x0, y1 + 22);
  context.lineTo(x1, y1 + 22);
  context.moveTo(x0, y1 + 16);
  context.lineTo(x0, y1 + 28);
  context.moveTo(x1, y1 + 16);
  context.lineTo(x1, y1 + 28);
  context.stroke();
  context.fillStyle = PALETTE.dimension;
  context.font = '12px ui-monospace, monospace';
  context.textAlign = 'center';
  context.fillText(`${plate.width.toFixed(2)} ${plate.units}`, (x0 + x1) / 2, y1 + 40);
  // height dimension left of the plate
  context.beginPath();
  context.moveTo(x0 - 22, y0);
  context.lineTo(x0 - 22, y1);
  context.moveTo(x0 - 28, y0);
  context.lineTo(x0 - 16, y0);
  context.moveTo(x0 - 28, y1);
  context.lineTo(x0 - 16, y1);
  context.stroke();
  context.save();
  context.translate(x0 - 32, (y0 + y1) / 2);
  context.rotate(-Math.PI / 2);
  context.textAlign = 'center';
  context.fillText(`${plate.height.toFixed(2)} ${plate.units}`, 0, 0);
  context.restore();
  context.textAlign = 'left';
  context.fillStyle = PALETTE.label;
  context.fillText(`${plate.id}  面积 ${plate.area.toFixed(2)} ${plate.units}²  孔 ${plate.contour.holes.length}`, 14, 22);
  context.fillStyle = PALETTE.muted;
  context.fillText(directionSummary(plate), 14, 40);
}

function directionSummary(plate) {
  const up = plate.frame.upAxis.map((value) => value.toFixed(2)).join(', ');
  const base = `上方向 (${up})`;
  return plate.frame.fallbackUsed ? `${base}（替代方向）` : base;
}

function drawPlateAxes(context, plate, map) {
  const origin = map([0, plate.height]);
  const scale = 36;
  const drawAxis = (screenDir, color, label) => {
    const end = [origin[0] + screenDir[0] * scale, origin[1] + screenDir[1] * scale];
    context.strokeStyle = color;
    context.lineWidth = 1.4;
    context.beginPath();
    context.moveTo(origin[0], origin[1]);
    context.lineTo(end[0], end[1]);
    context.stroke();
    context.fillStyle = color;
    context.font = '11px ui-monospace, monospace';
    context.fillText(label, end[0] + 4, end[1] + 4);
  };
  // Screen y grows down; plate y also grows down (upAxis = -y), so plate +y is
  // "down" on screen and track -y is up.
  drawAxis([36, 0], PALETTE.axisX, 'x');
  drawAxis([0, 36], PALETTE.axisY, 'y');
  drawAxis([0, -36], PALETTE.upArrow, 'up');
}

/** Convenience text for the UI: one line per plate. */
export function plateListLabel(plate) {
  return `${plate.id} · ${plate.rawFaceNumbers.length} 面 · ${plate.width.toFixed(1)}×${plate.height.toFixed(1)} ${plate.units} · ${plate.area.toFixed(1)} ${plate.units}² · ${plate.contour.holes.length} 孔`;
}
