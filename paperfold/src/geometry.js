// 面-面接触几何：区分三种关系
//   adjacent  共享折缝的正常邻接（沿折缝始终接合，不参与穿插判定）
//   touch     没有折缝，仅在边/顶点处贴到一起（共面重叠面积为 0 的零体积接触）
//   crossing  真的互相穿过：三角片在空间中相交且存在体积，或共面区域有正面积重叠
//
// 全部判定都是纯函数，只依赖当前进度的世界坐标，便于往返重复测试。

import { applyMat, cross, dot, normalize, sub, vec } from './math3d.js';

const EPS = 1e-9;

function tol(points) {
  let span = 0;
  for (const p of points) {
    span = Math.max(span, Math.abs(p[0]), Math.abs(p[1]), Math.abs(p[2]));
  }
  return Math.max(1e-8, span * 1e-8);
}

// ---------- 二维耳切三角化（输入为逆时针简单多边形） ----------

function earTriangulate(points2) {
  const n = points2.length;
  if (n === 3) return [[0, 1, 2]];
  const indices = points2.map((_, i) => i);
  const area2 = (a, b, c) =>
    (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
  const pointInTriangle = (p, a, b, c) => {
    const d1 = area2(p, a, b);
    const d2 = area2(p, b, c);
    const d3 = area2(p, c, a);
    const hasNeg = d1 < -EPS || d2 < -EPS || d3 < -EPS;
    const hasPos = d1 > EPS || d2 > EPS || d3 > EPS;
    return !(hasNeg && hasPos);
  };
  const triangles = [];
  let guard = n * n;
  while (indices.length > 3 && guard > 0) {
    guard -= 1;
    let clipped = false;
    for (let k = 0; k < indices.length; k += 1) {
      const i0 = indices[(k - 1 + indices.length) % indices.length];
      const i1 = indices[k];
      const i2 = indices[(k + 1) % indices.length];
      const a = points2[i0];
      const b = points2[i1];
      const c = points2[i2];
      if (area2(a, b, c) <= EPS) continue;
      let containsVertex = false;
      for (const idx of indices) {
        if (idx === i0 || idx === i1 || idx === i2) continue;
        if (pointInTriangle(points2[idx], a, b, c)) {
          containsVertex = true;
          break;
        }
      }
      if (containsVertex) continue;
      triangles.push([i0, i1, i2]);
      indices.splice(k, 1);
      clipped = true;
      break;
    }
    if (!clipped) break; // 兜底：理论上简单多边形总能耳切
  }
  if (indices.length === 3) triangles.push([indices[0], indices[1], indices[2]]);
  if (!triangles.length) {
    for (let i = 1; i + 1 < n; i += 1) triangles.push([0, i, i + 1]);
  }
  return triangles;
}

export function triangulateFace(model, faceId) {
  const face = model.faceIndex.get(faceId);
  return earTriangulate(face.point2).map(([i, j, k]) => [
    face.vertices[i],
    face.vertices[j],
    face.vertices[k],
  ]);
}

// ---------- 平面与三角形相交（Möller，无区间求交，只需布尔答案） ----------

function planeOf(points) {
  const normal = normalize(cross(sub(points[1], points[0]), sub(points[2], points[0])));
  return { normal, d: -dot(normal, points[0]) };
}

function trianglesIntersect(t1, t2) {
  // 共面情形由调用方走二维裁剪，这里只处理空间相交。
  // 标准 Möller：两个三角形各自与对方平面相交得到一条线段，
  // 两条线段都位于两平面的交线 L 上，投影到 L 的公共方向后比较区间。
  const planes = [planeOf(t1), planeOf(t2)];
  const signed = (plane, p) => dot(plane.normal, p) + plane.d;
  const d1 = t1.map((p) => signed(planes[1], p));
  const d2 = t2.map((p) => signed(planes[0], p));
  const eps = tol([...t1, ...t2]);
  const straddle = (arr) => arr.some((d) => d > eps) && arr.some((d) => d < -eps);
  if (!straddle(d1) || !straddle(d2)) return false;

  const planeSection = (tri, distances) => {
    const pts = [];
    for (let i = 0; i < 3; i += 1) {
      const j = (i + 1) % 3;
      const a = distances[i];
      const b = distances[j];
      if ((a > eps && b < -eps) || (a < -eps && b > eps)) {
        const r = a / (a - b);
        pts.push([
          tri[i][0] + r * (tri[j][0] - tri[i][0]),
          tri[i][1] + r * (tri[j][1] - tri[i][1]),
          tri[i][2] + r * (tri[j][2] - tri[i][2]),
        ]);
      }
    }
    return pts.length === 2 ? pts : null;
  };
  const seg1 = planeSection(t1, d1);
  const seg2 = planeSection(t2, d2);
  if (!seg1 || !seg2) return false;
  // 两平面交线方向，两条截线段都沿这条直线。
  const axis = normalize(cross(planes[0].normal, planes[1].normal));
  const i1 = seg1.map((p) => dot(p, axis)).sort((a, b) => a - b);
  const i2 = seg2.map((p) => dot(p, axis)).sort((a, b) => a - b);
  return Math.max(i1[0], i2[0]) <= Math.min(i1[1], i2[1]) + eps;
}

// ---------- 共面多边形：二维投影重叠面积（正面积才算穿） ----------

function projectTo2D(points, normal) {
  const axis = Math.abs(normal[0]) < 0.8 ? vec(1, 0, 0) : vec(0, 1, 0);
  const u = normalize(cross(axis, normal));
  const v = cross(normal, u);
  return points.map((p) => [dot(p, u), dot(p, v)]);
}

function clipPolygon(subject, clip) {
  let output = subject.map((p) => [...p]);
  const inside = (p, a, b) =>
    (b[0] - a[0]) * (p[1] - a[1]) - (b[1] - a[1]) * (p[0] - a[0]) >= -EPS;
  const intersection = (start, end, a, b) => {
    const d1 = sub(end, start);
    const d2 = sub(b, a);
    const denom = d1[0] * d2[1] - d1[1] * d2[0];
    if (Math.abs(denom) < EPS) return [...start];
    const r = ((a[0] - start[0]) * d2[1] - (a[1] - start[1]) * d2[0]) / denom;
    return [start[0] + r * d1[0], start[1] + r * d1[1]];
  };
  for (let i = 0; i < clip.length; i += 1) {
    if (!output.length) break;
    const a = clip[i];
    const b = clip[(i + 1) % clip.length];
    const input = output;
    output = [];
    for (let k = 0; k < input.length; k += 1) {
      const start = input[k];
      const end = input[(k + 1) % input.length];
      const inStart = inside(start, a, b);
      const inEnd = inside(end, a, b);
      if (inEnd) {
        if (!inStart) output.push(intersection(start, end, a, b));
        output.push(end);
      } else if (inStart) {
        output.push(intersection(start, end, a, b));
      }
    }
  }
  return output;
}

function polygonArea2(points) {
  let sum = 0;
  for (let i = 0; i < points.length; i += 1) {
    const a = points[i];
    const b = points[(i + 1) % points.length];
    sum += a[0] * b[1] - b[0] * a[1];
  }
  return Math.abs(sum) / 2;
}

function coplanarOverlap(polyA, polyB, normal) {
  const a2 = projectTo2D(polyA, normal);
  const b2 = projectTo2D(polyB, normal);
  const overlap = clipPolygon(a2, b2);
  if (overlap.length < 3) return { area: 0, areaScale: 1 };
  return { area: polygonArea2(overlap), areaScale: 1 };
}

// ---------- 面级接触分类 ----------

export function classifyContacts(model, state) {
  const faces = model.faces;
  const world = new Map();
  const triangles = new Map();
  for (const face of faces) {
    const pts = face.vertices.map((vid) => {
      const v = model.vertexList[model.vertexIndex.get(vid)];
      const local = vec(v.x, v.y, 0);
      const { R, p } = state.transforms.get(face.id);
      return [applyMat(R, local)[0] + p[0], applyMat(R, local)[1] + p[1], applyMat(R, local)[2] + p[2]];
    });
    world.set(face.id, pts);
    triangles.set(face.id, triangulateFace(model, face.id).map((tri) =>
      tri.map((vid) => {
        const index = face.vertices.indexOf(vid);
        return pts[index];
      })));
  }

  const adjacentPairs = new Set();
  for (const crease of model.creases) {
    adjacentPairs.add([crease.a, crease.b].sort().join('|'));
  }

  const contacts = [];
  for (let i = 0; i < faces.length; i += 1) {
    for (let j = i + 1; j < faces.length; j += 1) {
      const idA = faces[i].id;
      const idB = faces[j].id;
      const key = [idA, idB].sort().join('|');
      if (adjacentPairs.has(key)) {
        contacts.push({ faceA: idA, faceB: idB, type: 'adjacent' });
        continue;
      }
      const ptsA = world.get(idA);
      const ptsB = world.get(idB);
      const eps = tol([...ptsA, ...ptsB]);
      const planeA = planeOf(ptsA);
      const distancesB = ptsB.map((p) => dot(planeA.normal, p) + planeA.d);
      const coplanar = distancesB.every((d) => Math.abs(d) <= eps);

      if (coplanar) {
        const { area } = coplanarOverlap(ptsA, ptsB, planeA.normal);
        if (area > eps) {
          contacts.push({ faceA: idA, faceB: idB, type: 'crossing', coplanar: true, overlapArea: area });
        } else if (boundariesTouch(ptsA, ptsB, eps)) {
          contacts.push({ faceA: idA, faceB: idB, type: 'touch' });
        }
        continue;
      }

      const straddleB = distancesB.some((d) => d > eps) && distancesB.some((d) => d < -eps);
      const planeB = planeOf(ptsB);
      const distancesA = ptsA.map((p) => dot(planeB.normal, p) + planeB.d);
      const straddleA = distancesA.some((d) => d > eps) && distancesA.some((d) => d < -eps);
      if (straddleA && straddleB) {
        let hit = false;
        for (const ta of triangles.get(idA)) {
          for (const tb of triangles.get(idB)) {
            if (trianglesIntersect(ta, tb)) {
              hit = true;
              break;
            }
          }
          if (hit) break;
        }
        if (hit) {
          contacts.push({ faceA: idA, faceB: idB, type: 'crossing' });
          continue;
        }
      }
      if (boundariesTouch(ptsA, ptsB, eps)) {
        contacts.push({ faceA: idA, faceB: idB, type: 'touch' });
      }
    }
  }
  return contacts;
}

// 非穿透贴合：任一面的顶点落在另一面上（内部或边界），或两条边在端点外相交于一点。
function boundariesTouch(ptsA, ptsB, eps) {
  const pointInPolygon3D = (p, poly, normal) => {
    if (Math.abs(dot(normal, p) + planeOf(poly).d) > eps) return false;
    const p2 = projectTo2D([...poly, p], normal);
    const q = p2[p2.length - 1];
    const ring = p2.slice(0, -1);
    let inside = false;
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i, i += 1) {
      const xi = ring[i][0];
      const yi = ring[i][1];
      const xj = ring[j][0];
      const yj = ring[j][1];
      const intersect =
        yi > q[1] !== yj > q[1] &&
        q[0] < ((xj - xi) * (q[1] - yi)) / (yj - yi) + xi;
      if (intersect) inside = !inside;
    }
    return inside;
  };
  const planeA = planeOf(ptsA);
  const planeB = planeOf(ptsB);
  for (const p of ptsB) {
    if (pointInPolygon3D(p, ptsA, planeA.normal)) return true;
  }
  for (const p of ptsA) {
    if (pointInPolygon3D(p, ptsB, planeB.normal)) return true;
  }
  return segmentsCross(ptsA, ptsB, eps);
}

function segmentsCross(polyA, polyB, eps) {
  const segmentsOf = (poly) => poly.map((p, i) => [p, poly[(i + 1) % poly.length]]);
  for (const [a0, a1] of segmentsOf(polyA)) {
    for (const [b0, b1] of segmentsOf(polyB)) {
      const da = sub(a1, a0);
      const db = sub(b1, b0);
      const w = sub(a0, b0);
      const normal = cross(da, db);
      if (dot(normal, normal) < eps * eps) continue; // 平行线
      if (Math.abs(dot(normal, w)) > eps * length3(normal)) continue;
      const denom = dot(normal, normal);
      const r = dot(cross(w, db), normal) / denom;
      const s = dot(cross(w, da), normal) / denom;
      if (r >= -eps && r <= 1 + eps && s >= -eps && s <= 1 + eps) return true;
    }
  }
  return false;
}

function length3(a) {
  return Math.hypot(a[0], a[1], a[2]);
}

export function contactMap(contacts) {
  const map = new Map();
  for (const c of contacts) {
    map.set([c.faceA, c.faceB].sort().join('|'), c);
  }
  return map;
}
