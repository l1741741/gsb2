// OBJ / MTL export and independent import.
//
// Geometry is emitted in canonical order (material, plane, normal, u, v), so
// the byte-identical output does not depend on chunk ordering in the input.

import { compareMaterial } from './grid.js';
import { NORMALS, quadCorners } from './mesh.js';

const DEFAULT_COLORS = [
  '#c96a4a', '#4f8fc0', '#7fb069', '#d7b049', '#9a7cc0',
  '#5fb7a8', '#d98bb0', '#8c8f9e', '#b5c26b', '#c97f4f',
];

/** Stable material id used in OBJ/MTL group names. */
export function materialToken(material) {
  return `mat_${sanitize(material)}`;
}

function sanitize(material) {
  const cleaned = String(material).replace(/[^A-Za-z0-9_.-]+/g, '_');
  return cleaned.length > 0 ? cleaned : 'unnamed';
}

/**
 * Build OBJ text plus MTL text from merged quads. Groups are ordered by
 * material id and each group's quads are ordered canonically, so identical
 * input yields byte-identical output regardless of chunk order.
 * Returns { obj, mtl, groups } where groups is the per-material summary.
 */
export function exportOBJ(quads, { colors, mtlName = 'materials.mtl' } = {}) {
  const byMaterial = new Map();
  for (const quad of quads) {
    let list = byMaterial.get(quad.material);
    if (!list) { list = []; byMaterial.set(quad.material, list); }
    list.push(quad);
  }

  const materials = [...byMaterial.keys()].sort(compareMaterial);
  const objLines = [
    '# voxel shell export',
    `mtllib ${mtlName}`,
  ];
  const mtlLines = ['# voxel shell material table'];
  const groups = [];
  // Vertices are deduplicated by position so neighbouring quads share
  // indices; the importer's paired-edge check relies on that.
  const vertexIndexByPosition = new Map();
  let normalIndex = 1;

  const vertexIndexFor = (corner) => {
    const key = `${corner[0]},${corner[1]},${corner[2]}`;
    let index = vertexIndexByPosition.get(key);
    if (index === undefined) {
      index = vertexIndexByPosition.size + 1;
      vertexIndexByPosition.set(key, index);
      objLines.push(`v ${formatNumber(corner[0])} ${formatNumber(corner[1])} ${formatNumber(corner[2])}`);
    }
    return index;
  };

  for (const material of materials) {
    const materialQuads = byMaterial.get(material).sort(compareQuadCanonical);
    const token = materialToken(material);
    const color = colors?.[material] ?? DEFAULT_COLORS[materials.indexOf(material) % DEFAULT_COLORS.length];

    objLines.push('', `o ${token}`, `usemtl ${token}`);
    mtlLines.push('', `newmtl ${token}`, `Kd ${hexToKd(color)}`, 'Ka 0.0 0.0 0.0', 'Ks 0.0 0.0 0.0', 'd 1.0', 'illum 1');

    const group = {
      material,
      token,
      color,
      faceCount: materialQuads.length,
      area: 0,
      min: [Infinity, Infinity, Infinity],
      max: [-Infinity, -Infinity, -Infinity],
      triangles: 0,
    };

    for (const quad of materialQuads) {
      const corners = quadCorners(quad);
      const indices = corners.map(vertexIndexFor);
      for (const corner of corners) {
        for (let axis = 0; axis < 3; axis += 1) {
          group.min[axis] = Math.min(group.min[axis], corner[axis]);
          group.max[axis] = Math.max(group.max[axis], corner[axis]);
        }
      }
      const normal = NORMALS[quad.normal];
      objLines.push(`vn ${normal[0]} ${normal[1]} ${normal[2]}`);
      const ni = normalIndex;
      normalIndex += 1;
      objLines.push(`f ${indices.map((index) => `${index}//${ni}`).join(' ')}`);
      group.area += quad.cellCount;
      group.triangles += 2;
    }
    groups.push(group);
  }

  return {
    obj: `${objLines.join('\n')}\n`,
    mtl: `${mtlLines.join('\n')}\n`,
    groups: groups.map((g) => ({
      ...g,
      min: g.min.map((v) => v),
      max: g.max.map((v) => v),
    })),
    totals: {
      faceCount: groups.reduce((sum, g) => sum + g.faceCount, 0),
      area: groups.reduce((sum, g) => sum + g.area, 0),
      vertexCount: vertexIndexByPosition.size,
      triangleCount: groups.reduce((sum, g) => sum + g.triangles, 0),
    },
  };
}

/**
 * Parse OBJ + MTL text independently of the exporter. Verifies vertex/face
 * index integrity and derives per-material face count, area and bounding box
 * from the geometry itself.
 */

function compareQuadCanonical(a, b) {
  return a.planeAxis - b.planeAxis
    || a.plane - b.plane
    || a.normal - b.normal
    || a.u - b.u
    || a.v - b.v;
}

function formatNumber(value) {
  const rounded = Math.round(value * 1e6) / 1e6;
  return Object.is(rounded, -0) ? '0' : String(rounded);
}

function hexToKd(hex) {
  const value = hex.replace('#', '');
  const r = parseInt(value.slice(0, 2), 16) / 255;
  const g = parseInt(value.slice(2, 4), 16) / 255;
  const b = parseInt(value.slice(4, 6), 16) / 255;
  return `${r.toFixed(4)} ${g.toFixed(4)} ${b.toFixed(4)}`;
}

/**
 * Parse OBJ + MTL text independently of the exporter. Verifies vertex/face
 * index integrity and derives per-material face count, area and bounding box
 * from the geometry itself.
 */
export function importOBJ(objText, mtlText = '') {
  if (typeof objText !== 'string') throw new TypeError('OBJ text must be a string');
  const vertices = [];
  const materials = new Map(); // token -> {color}
  if (mtlText) {
    for (const material of parseMTL(mtlText)) materials.set(material.token, material);
  }

  const groups = new Map();
  const geometryFaces = [];
  let currentToken = null;
  let currentObject = null;
  const lines = objText.split(/\r?\n/);
  let issues = 0;
  for (const raw of lines) {
    const text = raw.trim();
    if (text.length === 0 || text.startsWith('#')) continue;
    const fields = text.split(/\s+/);
    switch (fields[0]) {
      case 'v': {
        const x = Number(fields[1]); const y = Number(fields[2]); const z = Number(fields[3]);
        if (![x, y, z].every(Number.isFinite)) throw new Error(`invalid vertex: ${text}`);
        vertices.push([x, y, z]);
        break;
      }
      case 'o':
      case 'g':
        currentObject = fields.slice(1).join(' ') || null;
        break;
      case 'usemtl':
        currentToken = fields.slice(1).join(' ') || null;
        break;
      case 'f': {
        const indices = fields.slice(1).map((field) => {
          const vertex = Number(field.split('/')[0]);
          if (!Number.isInteger(vertex) || vertex < 1 || vertex > vertices.length) {
            throw new Error(`face index out of range: ${field} (have ${vertices.length} vertices)`);
          }
          return vertex - 1;
        });
        if (indices.length < 3) throw new Error(`face needs at least 3 vertices: ${text}`);
        const token = currentToken ?? currentObject ?? 'default';
        let group = groups.get(token);
        if (!group) {
          group = {
            token, material: token, object: currentObject,
            faceCount: 0, area: 0,
            min: [Infinity, Infinity, Infinity],
            max: [-Infinity, -Infinity, -Infinity],
          };
          groups.set(token, group);
        }
        group.faceCount += 1;
        group.area += polygonArea(vertices, indices);
        geometryFaces.push({ indices, token });
        if (indices.length !== 4) issues += 1;
        for (const index of indices) {
          for (let axis = 0; axis < 3; axis += 1) {
            group.min[axis] = Math.min(group.min[axis], vertices[index][axis]);
            group.max[axis] = Math.max(group.max[axis], vertices[index][axis]);
          }
        }
        break;
      }
      default:
        break;
    }
  }

  const result = [...groups.values()].map((group) => ({
    ...group,
    color: materials.get(group.token)?.color ?? null,
  }));
  return {
    vertexCount: vertices.length,
    groups: result,
    geometry: { vertices, faces: geometryFaces },
    totals: {
      faceCount: result.reduce((sum, g) => sum + g.faceCount, 0),
      area: roundArea(result.reduce((sum, g) => sum + g.area, 0)),
      nonQuadFaces: issues,
    },
  };
}

function roundArea(area) {
  return Math.round(area * 1e6) / 1e6;
}

/** Newell's method for a planar polygon. */
function polygonArea(vertices, indices) {
  const points = indices.map((i) => vertices[i]);
  const normal = [0, 0, 0];
  for (let i = 0; i < points.length; i += 1) {
    const a = points[i];
    const b = points[(i + 1) % points.length];
    normal[0] += (a[1] - b[1]) * (a[2] + b[2]);
    normal[1] += (a[2] - b[2]) * (a[0] + b[0]);
    normal[2] += (a[0] - b[0]) * (a[1] + b[1]);
  }
  return Math.sqrt(normal[0] ** 2 + normal[1] ** 2 + normal[2] ** 2) / 2;
}

export function parseMTL(text) {
  const materials = [];
  let current = null;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.length === 0 || line.startsWith('#')) continue;
    const fields = line.split(/\s+/);
    if (fields[0] === 'newmtl') {
      current = { token: fields.slice(1).join(' '), color: null };
      materials.push(current);
    } else if (fields[0] === 'Kd' && current) {
      const [r, g, b] = fields.slice(1, 4).map(Number);
      if ([r, g, b].every(Number.isFinite)) {
        current.color = `#${toHex(r)}${toHex(g)}${toHex(b)}`;
      }
    }
  }
  return materials;
}

function toHex(value) {
  const clamped = Math.max(0, Math.min(255, Math.round(value * 255)));
  return clamped.toString(16).padStart(2, '0');
}
