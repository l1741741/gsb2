// Canvas 2D 叠加层：面法线 / 角点法线 / 灯光方向箭头，硬边与非流形边描边，
// 以及“点选一条边登记硬边”所需的屏幕空间线段索引。
import { add, scale } from './vec3.js';
import { FACE_KIND_DEGENERATE } from './mesh.js';
import { faceCentroid, faceEdges } from './mesh.js';

export const COLOR_FACE_NORMAL = '#f2f2f2';
export const COLOR_CORNER_NORMAL = '#43e0c8';
export const COLOR_LIGHT = '#ffd166';
export const COLOR_HARD_EDGE = '#ff5a5f';
export const COLOR_NON_MANIFOLD = '#ff9f1c';
export const COLOR_SELECTED = '#8be36b';

function drawArrow2D(ctx, from, to, color, width = 1.6, head = 7) {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const len = Math.hypot(dx, dy);
  if (len < 2) return;
  const ux = dx / len;
  const uy = dy / len;
  ctx.save();
  ctx.strokeStyle = color;
  ctx.fillStyle = color;
  ctx.lineWidth = width;
  ctx.beginPath();
  ctx.moveTo(from.x, from.y);
  ctx.lineTo(to.x, to.y);
  ctx.stroke();
  ctx.beginPath();
  ctx.moveTo(to.x, to.y);
  ctx.lineTo(to.x - head * ux + head * 0.45 * uy, to.y - head * uy - head * 0.45 * ux);
  ctx.lineTo(to.x - head * ux - head * 0.45 * uy, to.y - head * uy + head * 0.45 * ux);
  ctx.closePath();
  ctx.fill();
  ctx.restore();
}

// 计算所有边的屏幕投影，供边拾取使用。退化面不参与。
export function projectEdges(mesh, renderer, camera) {
  const segments = [];
  const seen = new Set();
  for (const face of mesh.faces) {
    if (face.kind === FACE_KIND_DEGENERATE) continue;
    for (const edge of faceEdges(face)) {
      if (seen.has(edge.key)) continue;
      seen.add(edge.key);
      const p0 = renderer.projectWorld(mesh.positions[edge.a], camera);
      const p1 = renderer.projectWorld(mesh.positions[edge.b], camera);
      if (!p0 || !p1) continue;
      segments.push({ key: edge.key, a: edge.a, b: edge.b, p0, p1 });
    }
  }
  return segments;
}

export function pickEdge(segments, x, y, tolerance = 8) {
  let best = null;
  let bestDist = tolerance;
  for (const seg of segments) {
    const d = pointSegmentDistance(x, y, seg.p0.x, seg.p0.y, seg.p1.x, seg.p1.y);
    if (d <= bestDist) {
      bestDist = d;
      best = seg;
    }
  }
  return best;
}

function pointSegmentDistance(px, py, x0, y0, x1, y1) {
  const dx = x1 - x0;
  const dy = y1 - y0;
  const lenSq = dx * dx + dy * dy;
  if (lenSq < 1e-9) return Math.hypot(px - x0, py - y0);
  let t = ((px - x0) * dx + (py - y0) * dy) / lenSq;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(px - (x0 + t * dx), py - (y0 + t * dy));
}

// 主绘制入口。
export function drawOverlay(ctx, mesh, analysis, renderer, camera, options = {}) {
  const {
    showFaceNormals = false,
    showCornerNormals = false,
    showLight = true,
    showHardEdges = true,
    selectedFace = -1,
    arrowScale = 0.45,
  } = options;

  // 硬边 / 非流形边描边。
  if (showHardEdges) {
    for (const edge of analysis.edges) {
      if (edge.status !== 'break-hard' && edge.status !== 'break-non-manifold') continue;
      const p0 = renderer.projectWorld(mesh.positions[edge.a], camera);
      const p1 = renderer.projectWorld(mesh.positions[edge.b], camera);
      if (!p0 || !p1) continue;
      ctx.save();
      ctx.strokeStyle = edge.status === 'break-non-manifold' ? COLOR_NON_MANIFOLD : COLOR_HARD_EDGE;
      ctx.lineWidth = edge.status === 'break-non-manifold' ? 3 : 2.5;
      ctx.setLineDash(edge.status === 'break-non-manifold' ? [6, 4] : []);
      ctx.beginPath();
      ctx.moveTo(p0.x, p0.y);
      ctx.lineTo(p1.x, p1.y);
      ctx.stroke();
      ctx.restore();
    }
  }

  // 选中面的轮廓。
  if (selectedFace >= 0) {
    const face = mesh.faces[selectedFace];
    if (face && face.kind !== FACE_KIND_DEGENERATE) {
      const pts = face.indices.map((vi) => renderer.projectWorld(mesh.positions[vi], camera));
      if (pts.every(Boolean)) {
        ctx.save();
        ctx.strokeStyle = COLOR_SELECTED;
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.moveTo(pts[0].x, pts[0].y);
        ctx.lineTo(pts[1].x, pts[1].y);
        ctx.lineTo(pts[2].x, pts[2].y);
        ctx.closePath();
        ctx.stroke();
        ctx.restore();
      }
    }
  }

  // 面法线（白色，从面心出发）。
  if (showFaceNormals) {
    for (const face of mesh.faces) {
      if (face.kind === FACE_KIND_DEGENERATE || !face.normal) continue;
      const center = faceCentroid(mesh, face);
      const tip = add(center, scale(face.normal, arrowScale));
      const a = renderer.projectWorld(center, camera);
      const b = renderer.projectWorld(tip, camera);
      if (a && b) drawArrow2D(ctx, a, b, COLOR_FACE_NORMAL);
    }
  }

  // 角点法线（青色，从各顶点出发）。
  if (showCornerNormals) {
    for (const face of mesh.faces) {
      if (face.kind === FACE_KIND_DEGENERATE) continue;
      for (let slot = 0; slot < 3; slot++) {
        const corner = face.corners[slot];
        if (!corner || !corner.normal) continue;
        const origin = mesh.positions[face.indices[slot]];
        const tip = add(origin, scale(corner.normal, arrowScale));
        const a = renderer.projectWorld(origin, camera);
        const b = renderer.projectWorld(tip, camera);
        if (a && b) drawArrow2D(ctx, a, b, COLOR_CORNER_NORMAL, 1.4, 6);
      }
    }
  }

  // 灯光方向：约定指向光源，从模型中心出发。
  if (showLight) {
    const origin = camera.target;
    const tip = add(origin, scale(renderer.lightDir, arrowScale * 1.6));
    const a = renderer.projectWorld(origin, camera);
    const b = renderer.projectWorld(tip, camera);
    if (a && b) drawArrow2D(ctx, a, b, COLOR_LIGHT, 2, 8);
  }
}
