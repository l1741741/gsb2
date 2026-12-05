// Plate formation and exact 2D contour construction.
//
// Frame convention — shared by the preview, the SVG and the dimension table, so
// one reference up direction always yields the same orientation everywhere:
//
//   normal = plate normal, flipped to point toward the reference-up side
//   upAxis = reference up projected onto the plate (or a deterministic fallback)
//   yAxis  = -upAxis   (SVG y grows downwards, so screen-up is -y)
//   xAxis  = normalize(upAxis × normal)  (the viewer's right when looking at
//            the plate from the normal side, so the drawing is not mirrored)
//   origin = lowest welded vertex index used by the plate
//
// 2D plate coordinates are (xAxis, yAxis) offsets from the origin, then shifted
// so the plate outline starts at (0, 0). The shift and the axes are stored on
// the plate so the preview can map 3D anchors back to the same 2D list.

import { add, cross, dot, length, normalize, projectToPlane, scale, sub } from './vec.js';
import { faceNormal, triangleNormalUnit } from './topology.js';

export class PlateError extends Error {
  constructor(message) {
    super(message);
    this.name = 'PlateError';
  }
}

export function chooseFrame(originPosition, normalInput, referenceUp) {
  let normal = normalize(normalInput);
  if (!normal) throw new PlateError('undefined plate normal');
  const up = normalize(referenceUp ?? [0, 1, 0]) ?? [0, 1, 0];
  if (dot(normal, up) < 0) normal = scale(normal, -1);

  let upAxis = projectToPlane(up, normal);
  let fallbackUsed = false;
  if (length(upAxis) < 1e-7) {
    fallbackUsed = true;
    upAxis = fallbackDirection(normal);
  }
  upAxis = normalize(upAxis);
  const yAxis = scale(upAxis, -1);
  const xAxis = normalize(cross(upAxis, normal));
  if (!xAxis) throw new PlateError('reference up is parallel to the plate normal and no fallback could be built');

  return {
    origin: originPosition,
    normal,
    upAxis,
    yAxis,
    xAxis,
    referenceUp: up,
    fallbackUsed,
    fallbackDirection: fallbackUsed ? upAxis : null,
    shift: [0, 0],
  };
}

function fallbackDirection(normal) {
  // The world axis least aligned with the normal, projected onto the plate.
  const abs = normal.map(Math.abs);
  let axis = 0;
  if (abs[1] <= abs[0] && abs[1] <= abs[2]) axis = 1;
  else if (abs[2] <= abs[0]) axis = 2;
  const world = [0, 0, 0];
  world[axis] = 1;
  return normalize(projectToPlane(world, normal)) ?? [1, 0, 0];
}

export function projectPoint(frame, point) {
  const d = sub(point, frame.origin);
  return [dot(d, frame.xAxis), dot(d, frame.yAxis)];
}

export function unprojectPoint(frame, point) {
  return add(
    frame.origin,
    add(scale(frame.xAxis, point[0] + frame.shift[0]), scale(frame.yAxis, point[1] + frame.shift[1])),
  );
}

export function signedArea(points) {
  let sum = 0;
  for (let i = 0; i < points.length; i += 1) {
    const [x0, y0] = points[i];
    const [x1, y1] = points[(i + 1) % points.length];
    sum += x0 * y1 - x1 * y0;
  }
  return sum / 2;
}

export function pointInPolygon(point, polygon) {
  const [px, py] = point;
  let inside = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i, i += 1) {
    const [xi, yi] = polygon[i];
    const [xj, yj] = polygon[j];
    if (yi > py !== yj > py && px < ((xj - xi) * (py - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

export function polygonCentroid(points) {
  let area = 0;
  let cx = 0;
  let cy = 0;
  for (let i = 0; i < points.length; i += 1) {
    const [x0, y0] = points[i];
    const [x1, y1] = points[(i + 1) % points.length];
    const factor = x0 * y1 - x1 * y0;
    area += factor;
    cx += (x0 + x1) * factor;
    cy += (y0 + y1) * factor;
  }
  if (Math.abs(area) < 1e-12) {
    const n = points.length;
    return [points.reduce((s, p) => s + p[0], 0) / n, points.reduce((s, p) => s + p[1], 0) / n];
  }
  return [cx / (3 * area), cy / (3 * area)];
}

/**
 * Group active triangles into plates.
 *
 * Two triangles join when they share a manifold edge (exactly two incident
 * triangles, consistent winding, not flagged non-manifold) and their normals
 * differ by no more than `angleToleranceDeg`. Non-manifold edges are barriers.
 */
export function formPlates(mesh, { referenceUp, angleToleranceDeg }) {
  const cosLimit = Math.cos((angleToleranceDeg * Math.PI) / 180);
  const triangles = mesh.activeTriangles;
  const positions = mesh.weld.positions;
  const normals = new Map();
  for (const triangle of triangles) {
    const unit = triangleNormalUnit(positions, triangle.vertices);
    if (unit) normals.set(triangle, unit);
  }

  const parent = new Int32Array(triangles.length);
  for (let i = 0; i < triangles.length; i += 1) parent[i] = i;
  const find = (a) => {
    let root = a;
    while (parent[root] !== root) root = parent[root];
    while (parent[a] !== root) {
      const next = parent[a];
      parent[a] = root;
      a = next;
    }
    return root;
  };
  const union = (a, b) => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent[Math.max(ra, rb)] = Math.min(ra, rb);
  };

  const angleSplitEdges = [];
  for (const edge of mesh.edges.values()) {
    if (edge.nonManifold || edge.conflict || edge.triangles.length !== 2) continue;
    const [first, second] = edge.triangles;
    const n0 = normals.get(first);
    const n1 = normals.get(second);
    if (!n0 || !n1) continue;
    const cosine = Math.abs(dot(n0, n1));
    if (cosine >= cosLimit) union(first.index, second.index);
    else angleSplitEdges.push({ edge, triangles: [first, second], angleDeg: angleBetween(n0, n1) });
  }

  const groups = new Map();
  for (const triangle of triangles) {
    const root = find(triangle.index);
    if (!groups.has(root)) groups.set(root, []);
    groups.get(root).push(triangle);
  }

  const issues = [];
  if (angleSplitEdges.length > 0) {
    const involved = angleSplitEdges.flatMap((item) => item.triangles);
    const maxAngle = Math.max(...angleSplitEdges.map((item) => item.angleDeg));
    issues.push({
      type: 'angle-split',
      faces: faceNumbers(involved),
      detail: `相邻面夹角最大 ${maxAngle.toFixed(3)}°，超出容差 ${angleToleranceDeg}°，未合并为同一板`,
      resolution: '两侧面各自成板',
    });
  }

  const plates = [];
  const skipped = [];
  for (const [root, groupTriangles] of [...groups.entries()].sort((a, b) => a[0] - b[0])) {
    try {
      plates.push(buildPlate({ mesh, triangles: groupTriangles, referenceUp }));
    } catch (error) {
      if (!(error instanceof PlateError)) throw error;
      for (const triangle of groupTriangles) skipped.push({ faceNumber: triangle.rawNumber, reason: error.message });
    }
  }

  if (skipped.length > 0) {
    const byReason = new Map();
    for (const item of skipped) {
      if (!byReason.has(item.reason)) byReason.set(item.reason, []);
      byReason.get(item.reason).push(item.faceNumber);
    }
    for (const [reason, numbers] of byReason) {
      issues.push({
        type: 'plate-skipped',
        faces: [...new Set(numbers)].sort((a, b) => a - b),
        detail: reasonText(reason),
        resolution: '跳过该板件，其余板件照常导出',
      });
    }
  }

  return { plates, issues, skipped, angleSplitEdges };
}

function angleBetween(a, b) {
  const cosine = Math.max(-1, Math.min(1, Math.abs(dot(a, b))));
  return (Math.acos(cosine) * 180) / Math.PI;
}

function reasonText(reason) {
  if (reason.includes('not closed') || reason.includes('no boundary')) {
    return '无法确定外边界（边界未闭合或存在悬挂边）';
  }
  if (reason.includes('not nest')) return '内环无法归属到外环，无法确定外边界';
  if (reason.includes('area')) return '轮廓面积与三角片面积不一致（边界自交）';
  return reason;
}

function faceNumbers(triangles) {
  return [...new Set(triangles.map((triangle) => triangle.rawNumber))].sort((a, b) => a - b);
}

/**
 * Build one plate from a set of consistently-grouped triangles.
 *
 * The boundary is obtained by directed-edge cancellation: interior
 * triangulation edges appear twice in opposite directions and cancel, so the
 * remaining edges form the true outer contour plus any hole contours. Industrial
 * outlines therefore contain no internal triangle lines.
 */
export function buildPlate({ mesh, triangles, referenceUp }) {
  const positions = mesh.weld.positions;
  const referenceNormal = averageNormal(positions, triangles);
  if (!referenceNormal) throw new PlateError('plate has no stable normal');

  // Orient every triangle to the reference normal and accumulate area.
  const oriented = [];
  let triangleAreaSum = 0;
  for (const triangle of triangles) {
    const unit = triangleNormalUnit(positions, triangle.vertices);
    if (!unit) continue;
    const vertices = dot(unit, referenceNormal) >= 0 ? triangle.vertices : [triangle.vertices[0], triangle.vertices[2], triangle.vertices[1]];
    oriented.push({ triangle, vertices });
    triangleAreaSum += triangle.area;
  }
  if (oriented.length === 0) throw new PlateError('plate has no constructed triangles');

  // Directed edge cancellation.
  const directed = new Map();
  for (const item of oriented) {
    const [a, b, c] = item.vertices;
    for (const [from, to] of [[a, b], [b, c], [c, a]]) {
      const key = `${from}>${to}`;
      const reverse = `${to}>${from}`;
      if (directed.has(reverse)) {
        directed.get(reverse).count += 1;
      } else if (directed.has(key)) {
        directed.get(key).count += 1;
      } else {
        directed.set(key, { a: from, b: to, count: 1 });
      }
    }
  }
  const boundary = [...directed.values()].filter((record) => record.count === 1);
  if (boundary.length === 0) throw new PlateError('plate has no boundary edges');

  const loops = traceLoops(boundary.map((record) => [record.a, record.b]));
  if (!loops) throw new PlateError('plate boundary is not closed (dangling edge)');

  const usedVertices = [...new Set(oriented.flatMap((item) => item.vertices))].sort((a, b) => a - b);
  const frame = chooseFrame(positions[usedVertices[0]], referenceNormal, referenceUp);

  const loopData = loops.map((indices) => {
    const points = indices.map((index) => projectPoint(frame, positions[index]));
    return { indices, points, area: signedArea(points) };
  });
  loopData.sort((a, b) => Math.abs(b.area) - Math.abs(a.area));
  const outer = loopData[0];
  if (outer.area < 0) {
    outer.points.reverse();
    outer.indices.reverse();
    outer.area = -outer.area;
  }
  const holes = [];
  for (const loop of loopData.slice(1)) {
    if (loop.area > 0) {
      loop.points.reverse();
      loop.indices.reverse();
      loop.area = -loop.area;
    }
    if (!pointInPolygon(loop.points[0], outer.points)) throw new PlateError('boundary loops do not nest inside the outer boundary');
    for (const other of holes) {
      if (pointInPolygon(loop.points[0], other.points)) throw new PlateError('nested hole boundary is not supported');
    }
    holes.push(loop);
  }

  const outerArea = Math.abs(outer.area);
  const holeAreas = holes.map((hole) => Math.abs(hole.area));
  const netArea = outerArea - holeAreas.reduce((sum, value) => sum + value, 0);
  const areaTolerance = Math.max(1e-7, triangleAreaSum * 1e-6);
  if (Math.abs(netArea - triangleAreaSum) > areaTolerance) {
    throw new PlateError('contour area does not match the plate triangle area (self-intersecting boundary)');
  }

  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const points of [outer.points, ...holes.map((hole) => hole.points)]) {
    for (const [x, y] of points) {
      if (x < minX) minX = x;
      if (y < minY) minY = y;
      if (x > maxX) maxX = x;
      if (y > maxY) maxY = y;
    }
  }
  const shift = [minX, minY];
  frame.shift = shift;
  const shifted = (points) => points.map(([x, y]) => [x - shift[0], y - shift[1]]);
  const outer2D = shifted(outer.points);
  const hole2D = holes.map((hole) => shifted(hole.points));

  const rawFaceNumbers = facesOf(triangles);
  // 3D anchors must be built from the *shifted* 2D points so they round-trip:
  // unprojectPoint adds frame.shift back before mapping to the plate axes.
  const holeCentroids = hole2D.map((points) => {
    const xy = polygonCentroid(points);
    return { xy, xyz: unprojectPoint(frame, xy) };
  });

  return {
    id: `P${String(rawFaceNumbers[0]).padStart(2, '0')}`,
    rawFaceNumbers,
    faceCount: rawFaceNumbers.length,
    triangleCount: oriented.length,
    area: netArea,
    outerArea,
    holeAreas,
    width: maxX - minX,
    height: maxY - minY,
    // Unit label is attached by analyze(); geometry stays in model numbers.
    units: 'model',
    contour: { outer: outer2D, holes: hole2D },
    frame,
    frameMeta: {
      normal: frame.normal,
      xAxis: frame.xAxis,
      yAxis: frame.yAxis,
      upAxis: frame.upAxis,
      referenceUp: frame.referenceUp,
      fallbackUsed: frame.fallbackUsed,
      fallbackDirection: frame.fallbackDirection,
      origin: frame.origin,
      shift,
    },
    holeCentroids,
    outer3D: outer2D.map((point) => unprojectPoint(frame, point)),
    holes3D: hole2D.map((points) => points.map((point) => unprojectPoint(frame, point))),
    usedVertices,
    triangleIndices: oriented.map((item) => item.triangle.index),
  };
}

function averageNormal(positions, triangles) {
  let sum = [0, 0, 0];
  for (const triangle of triangles) {
    const unit = triangleNormalUnit(positions, triangle.vertices);
    if (!unit) continue;
    sum = add(sum, scale(unit, triangle.area));
  }
  return normalize(sum) ?? faceNormal(positions, triangles[0].vertices);
}

function facesOf(triangles) {
  return [...new Set(triangles.map((triangle) => triangle.rawNumber))].sort((a, b) => a - b);
}

function traceLoops(boundary) {
  const remaining = boundary.map(([a, b]) => ({ a, b, used: false }));
  const loops = [];
  for (const startEdge of remaining) {
    if (startEdge.used) continue;
    const loop = [];
    let edge = startEdge;
    while (edge && !edge.used) {
      edge.used = true;
      loop.push(edge.a);
      const from = edge.b;
      edge = remaining.find((candidate) => !candidate.used && candidate.a === from);
    }
    if (loop.length < 3 || edge) return null;
    loops.push(loop);
  }
  return loops;
}
