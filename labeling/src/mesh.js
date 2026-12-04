// 三角面网格：盒体 / 圆柱体构建、变换与射线求交。
// 三角形统一采用外向环绕（从外侧看为逆时针），便于背面剔除。

import { add, cross, dot, EPSILON, normalize, rotateAround, scale, sub, vec3 } from './math3d.js';

// 三角形：{ a, b, c, normal, partId, surfaceId, color }
export function makeTriangle(a, b, c, meta = {}) {
  const normal = normalize(cross(sub(b, a), sub(c, a)));
  return {
    a: { ...a },
    b: { ...b },
    c: { ...c },
    normal,
    partId: meta.partId ?? null,
    surfaceId: meta.surfaceId ?? null,
    color: meta.color ?? '#8aa0ad',
  };
}

// 盒体：center 为中心，size 为三轴半长（即全宽 2*size.x）。
// 每个面拆成两个三角形，surfaceId 形如 `<partId>:face:<方向>`。
export function buildBox(center, size, partId, colors = {}) {
  const { x: cx, y: cy, z: cz } = center;
  const { x: hx, y: hy, z: hz } = size;
  const corners = {
    lbn: vec3(cx - hx, cy - hy, cz - hz),
    rbn: vec3(cx + hx, cy - hy, cz - hz),
    rtn: vec3(cx + hx, cy + hy, cz - hz),
    ltn: vec3(cx - hx, cy + hy, cz - hz),
    lbf: vec3(cx - hx, cy - hy, cz + hz),
    rbf: vec3(cx + hx, cy - hy, cz + hz),
    rtf: vec3(cx + hx, cy + hy, cz + hz),
    ltf: vec3(cx - hx, cy + hy, cz + hz),
  };
  const color = (face) => colors[face] ?? colors.default ?? '#8aa0ad';
  const faces = [
    // 前面 +Z，从 +Z 看逆时针
    ['front', [corners.lbf, corners.rbf, corners.rtf], [corners.lbf, corners.rtf, corners.ltf]],
    // 后面 -Z
    ['back', [corners.rbn, corners.lbn, corners.ltn], [corners.rbn, corners.ltn, corners.rtn]],
    // 右面 +X
    ['right', [corners.rbf, corners.rbn, corners.rtn], [corners.rbf, corners.rtn, corners.rtf]],
    // 左面 -X
    ['left', [corners.lbn, corners.lbf, corners.ltf], [corners.lbn, corners.ltf, corners.ltn]],
    // 顶面 +Y
    ['top', [corners.ltf, corners.rtf, corners.rtn], [corners.ltf, corners.rtn, corners.ltn]],
    // 底面 -Y
    ['bottom', [corners.lbn, corners.rbn, corners.rbf], [corners.lbn, corners.rbf, corners.lbf]],
  ];
  const triangles = [];
  for (const [face, tri1, tri2] of faces) {
    const meta = { partId, surfaceId: `${partId}:face:${face}`, color: color(face) };
    triangles.push(makeTriangle(tri1[0], tri1[1], tri1[2], meta));
    triangles.push(makeTriangle(tri2[0], tri2[1], tri2[2], meta));
  }
  return triangles;
}

// 圆柱体：沿 +Y 轴，center 为底面圆心。
export function buildCylinder(center, radius, height, segments, partId, color = '#9db4c2') {
  const triangles = [];
  const bottom = { ...center };
  const top = add(center, vec3(0, height, 0));
  const ringBottom = [];
  const ringTop = [];
  for (let i = 0; i < segments; i += 1) {
    const angle = (i / segments) * Math.PI * 2;
    const dx = Math.cos(angle) * radius;
    const dz = Math.sin(angle) * radius;
    ringBottom.push(add(bottom, vec3(dx, 0, dz)));
    ringTop.push(add(top, vec3(dx, 0, dz)));
  }
  for (let i = 0; i < segments; i += 1) {
    const j = (i + 1) % segments;
    const sideMeta = { partId, surfaceId: `${partId}:face:side`, color };
    // 外向法线：i->j 绕 +Y，从外侧看逆时针
    triangles.push(makeTriangle(ringBottom[i], ringTop[i], ringTop[j], sideMeta));
    triangles.push(makeTriangle(ringBottom[i], ringTop[j], ringBottom[j], sideMeta));
    // 顶盖（+Y 朝外，从上方看逆时针）
    triangles.push(
      makeTriangle(top, ringTop[j], ringTop[i], { partId, surfaceId: `${partId}:face:top`, color }),
    );
    // 底盖（-Y 朝外）
    triangles.push(
      makeTriangle(bottom, ringBottom[i], ringBottom[j], { partId, surfaceId: `${partId}:face:bottom`, color }),
    );
  }
  return triangles;
}

// 将一组三角形绕 pivot/axis 旋转，返回新数组（不修改输入）。
export function rotateTriangles(triangles, pivot, axis, angle) {
  return triangles.map((t) => {
    const a = rotateAround(t.a, pivot, axis, angle);
    const b = rotateAround(t.b, pivot, axis, angle);
    const c = rotateAround(t.c, pivot, axis, angle);
    return makeTriangle(a, b, c, { partId: t.partId, surfaceId: t.surfaceId, color: t.color });
  });
}

// 射线与三角形求交（Möller–Trumbore）。
// cullBack=true 时忽略从背面击中的三角形。返回命中信息或 null。
// tMin 为近侧容差：锚点贴在表面上时，相邻共面三角形可能在极小距离处被击中，
// 0.02 个世界单位（场景单位为米，即 2cm）以内的命中视为贴面噪声而非遮挡。
export function raycastTriangle(ray, triangle, { cullBack = true, tMin = 0.02 } = {}) {
  const edge1 = sub(triangle.b, triangle.a);
  const edge2 = sub(triangle.c, triangle.a);
  const p = cross(ray.direction, edge2);
  const det = dot(edge1, p);
  if (cullBack) {
    if (det < EPSILON) return null; // 背面
  } else if (Math.abs(det) < EPSILON) {
    return null;
  }
  const invDet = 1 / det;
  const tv = sub(ray.origin, triangle.a);
  const u = dot(tv, p) * invDet;
  if (u < -EPSILON || u > 1 + EPSILON) return null;
  const q = cross(tv, edge1);
  const v = dot(ray.direction, q) * invDet;
  if (v < -EPSILON || u + v > 1 + EPSILON) return null;
  const t = dot(edge2, q) * invDet;
  if (t < tMin) return null;
  return {
    t,
    point: add(ray.origin, scale(ray.direction, t)),
    triangle,
  };
}

// 对整个场景求交，返回最近命中（可排除指定 surfaceId，用于“锚点贴面不误遮”）。
export function raycastScene(ray, triangles, { excludeSurfaceIds = [], cullBack = true } = {}) {
  let nearest = null;
  for (const triangle of triangles) {
    if (excludeSurfaceIds.includes(triangle.surfaceId)) continue;
    const hit = raycastTriangle(ray, triangle, { cullBack });
    if (hit && (!nearest || hit.t < nearest.t)) nearest = hit;
  }
  return nearest;
}
