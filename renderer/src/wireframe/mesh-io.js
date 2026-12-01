// Local mesh import. Supports the three formats a product engineer is likely
// to have on hand:
//
//   .stl  ASCII and binary (triangle soup; welded on import)
//   .obj  vertices + polygonal faces (fan-triangulated)
//   .json { positions: [[x,y,z]...], triangles: [[i,j,k]...] } or
//         { positions, triangles: [{ indices, group }] }
//
// Parsers return a raw mesh; callers should pass it through prepareMesh() to
// weld shared positions and repair winding.

import { MeshError, createMesh } from './mesh.js';

export function parseMeshFile(name, data) {
  const lower = String(name ?? '').toLowerCase();
  if (lower.endsWith('.stl')) return parseSTL(data);
  if (lower.endsWith('.obj')) return parseOBJ(data);
  if (lower.endsWith('.json')) return parseJSONMesh(data);
  // Try to be forgiving about unknown extensions: text OBJ/STL first, then JSON.
  if (typeof data === 'string') {
    const trimmed = data.trimStart();
    if (trimmed.startsWith('{')) return parseJSONMesh(data);
    if (/^(solid|facet|vertex)\b/m.test(trimmed)) return parseSTL(data);
    if (/^v\s/m.test(trimmed) || /^f\s/m.test(trimmed)) return parseOBJ(data);
  }
  if (data instanceof ArrayBuffer || ArrayBuffer.isView(data)) return parseSTL(data);
  throw new MeshError(`unsupported mesh format: ${name}`);
}

function asBuffer(data) {
  if (data instanceof ArrayBuffer) return data;
  if (ArrayBuffer.isView(data)) return data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength);
  return null;
}

function asText(data) {
  if (typeof data === 'string') return data;
  const buffer = asBuffer(data);
  if (!buffer) throw new MeshError('expected text or binary mesh data');
  return new TextDecoder('utf-8').decode(buffer);
}

function looksBinarySTL(buffer) {
  if (!buffer || buffer.byteLength < 84) return false;
  const view = new DataView(buffer);
  const count = view.getUint32(80, true);
  return 84 + count * 50 <= buffer.byteLength && count > 0;
}

export function parseSTL(data) {
  const buffer = asBuffer(data);
  if (buffer && looksBinarySTL(buffer)) return parseBinarySTL(buffer);
  return parseAsciiSTL(asText(data));
}

function parseBinarySTL(buffer) {
  const view = new DataView(buffer);
  const count = view.getUint32(80, true);
  if (!Number.isInteger(count) || count <= 0) throw new MeshError('binary STL declares no triangles');
  if (84 + count * 50 > buffer.byteLength) throw new MeshError('binary STL is truncated');
  const positions = [];
  const triangles = [];
  let offset = 84;
  for (let i = 0; i < count; i += 1) {
    offset += 12; // facet normal, recomputed from geometry later
    const base = positions.length;
    for (let v = 0; v < 3; v += 1) {
      positions.push([
        view.getFloat32(offset, true),
        view.getFloat32(offset + 4, true),
        view.getFloat32(offset + 8, true),
      ]);
      offset += 12;
    }
    offset += 2; // attribute byte count
    triangles.push({ indices: [base, base + 1, base + 2], group: 'stl' });
  }
  return createMesh(positions, triangles);
}

function parseAsciiSTL(text) {
  const vertices = [];
  const triangles = [];
  let current = [];
  for (const line of text.split(/\r?\n/)) {
    const match = line.trim().match(/^vertex\s+(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)\s+(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)\s+(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/);
    if (!match) continue;
    current.push([Number(match[1]), Number(match[2]), Number(match[3])]);
    if (current.length === 3) {
      const base = vertices.length;
      vertices.push(...current);
      triangles.push({ indices: [base, base + 1, base + 2], group: 'stl' });
      current = [];
    }
  }
  if (triangles.length === 0) throw new MeshError('ASCII STL contains no triangles');
  return createMesh(vertices, triangles);
}

function splitFaceToken(token) {
  // "12/34/56", "12//56", "12" -> 0-based index
  const raw = Number(token.split('/')[0]);
  if (!Number.isInteger(raw) || raw === 0) throw new MeshError(`OBJ face index "${token}" is invalid`);
  return raw > 0 ? raw - 1 : raw; // negative indices are relative, resolved by caller
}

export function parseOBJ(text) {
  if (typeof text !== 'string') throw new MeshError('OBJ input must be text');
  const positions = [];
  const triangles = [];
  let group = 'obj';
  let vertexOffset = 0;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const parts = line.split(/\s+/);
    const keyword = parts[0];
    if (keyword === 'v') {
      if (parts.length < 4) throw new MeshError(`OBJ vertex "${line}" is malformed`);
      const x = Number(parts[1]), y = Number(parts[2]), z = Number(parts[3]);
      if (![x, y, z].every(Number.isFinite)) throw new MeshError(`OBJ vertex "${line}" is not numeric`);
      positions.push([x, y, z]);
    } else if (keyword === 'g' || keyword === 'o') {
      group = parts.slice(1).join(' ') || keyword;
    } else if (keyword === 'f') {
      if (parts.length < 4) continue;
      const indices = parts.slice(1).map((token) => {
        const index = splitFaceToken(token);
        const resolved = index < 0 ? positions.length + index : index;
        if (resolved < 0 || resolved >= positions.length) throw new MeshError(`OBJ face references missing vertex "${token}"`);
        return resolved;
      });
      for (let i = 1; i < indices.length - 1; i += 1) {
        triangles.push({ indices: [indices[0], indices[i], indices[i + 1]], group });
      }
    }
  }
  if (positions.length === 0 || triangles.length === 0) throw new MeshError('OBJ contains no usable faces');
  return createMesh(positions, triangles);
}

export function parseJSONMesh(data) {
  let parsed;
  if (typeof data === 'string') {
    try {
      parsed = JSON.parse(data);
    } catch (error) {
      throw new MeshError(`JSON mesh is not valid JSON: ${error.message}`);
    }
  } else {
    parsed = data;
  }
  if (!parsed || typeof parsed !== 'object') throw new MeshError('JSON mesh must be an object');
  const positions = parsed.positions ?? parsed.vertices;
  let triangles = parsed.triangles ?? parsed.faces ?? parsed.indices;
  if (!Array.isArray(positions) || !Array.isArray(triangles)) {
    throw new MeshError('JSON mesh needs "positions" and "triangles" arrays');
  }
  if (triangles.length > 0 && !Array.isArray(triangles[0]) && typeof triangles[0] === 'object') {
    triangles = triangles.map((tri) => ({ indices: tri.indices ?? tri, group: tri.group ?? 'json' }));
  }
  return createMesh(
    positions.map((p) => [Number(p[0]), Number(p[1]), Number(p[2])]),
    triangles.map((tri) => (Array.isArray(tri) ? { indices: tri, group: 'json' } : tri)),
  );
}
