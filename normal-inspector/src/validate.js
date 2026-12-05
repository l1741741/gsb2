// Face-level mesh validation. Every problem is reported against the original
// OBJ face number (sourceFace, 1-based f-line order) plus the 0-based
// triangle index, so the exported report can be matched back to the asset.

import { isFiniteVec, length } from './vec3.js';

const ERROR_LABELS = {
  'index-out-of-range': '顶点/UV/法线索引越界',
  'uv-missing': '缺少 UV，无法求切线方向',
  'uv-degenerate': 'UV 面积为零或共线，无法求切线方向',
  'normal-missing': '缺少顶点法线',
  'normal-invalid': '顶点法线失效（零长度或非有限值）',
  'position-invalid': '顶点坐标非有限值',
};

export function errorLabel(type) {
  return ERROR_LABELS[type] ?? type;
}

export function validateMesh(mesh, options = {}) {
  const uvEpsilon = options.uvEpsilon ?? 1e-12;
  const badFaces = [];
  const counts = {};

  mesh.faces.forEach((face, faceIndex) => {
    const errors = [];
    let indicesOk = true;

    face.corners.forEach((corner, ci) => {
      if (corner.p < 0 || corner.p >= mesh.positions.length) {
        errors.push({ type: 'index-out-of-range', element: 'v', index: corner.p, corner: ci });
        indicesOk = false;
      }
      if (corner.t < -1 || corner.t >= mesh.uvs.length) {
        errors.push({ type: 'index-out-of-range', element: 'vt', index: corner.t, corner: ci });
        indicesOk = false;
      }
      if (corner.n < -1 || corner.n >= mesh.normals.length) {
        errors.push({ type: 'index-out-of-range', element: 'vn', index: corner.n, corner: ci });
        indicesOk = false;
      }
    });

    if (indicesOk) {
      const uvIndices = face.corners.map((c) => c.t);
      if (uvIndices.some((i) => i === -1)) {
        errors.push({ type: 'uv-missing' });
      } else {
        const [a, b, c] = uvIndices.map((i) => mesh.uvs[i]);
        const uvArea2 = (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
        if (!Number.isFinite(uvArea2) || Math.abs(uvArea2) <= uvEpsilon) {
          errors.push({ type: 'uv-degenerate', uvArea2 });
        }
      }

      face.corners.forEach((corner, ci) => {
        if (corner.n === -1) {
          errors.push({ type: 'normal-missing', corner: ci });
        } else {
          const n = mesh.normals[corner.n];
          if (!isFiniteVec(n) || length(n) < 1e-6) {
            errors.push({ type: 'normal-invalid', corner: ci, value: n });
          }
        }
        const p = mesh.positions[corner.p];
        if (!isFiniteVec(p)) {
          errors.push({ type: 'position-invalid', corner: ci, value: p });
        }
      });
    }

    if (errors.length > 0) {
      for (const e of errors) counts[e.type] = (counts[e.type] ?? 0) + 1;
      badFaces.push({
        face: faceIndex,
        sourceFace: face.sourceFace,
        line: face.line,
        errors,
      });
    }
  });

  return {
    ok: badFaces.length === 0,
    faceCount: mesh.faces.length,
    badFaces,
    counts,
  };
}
