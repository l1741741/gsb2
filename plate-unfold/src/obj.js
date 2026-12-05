// Minimal OBJ reader for the flattening tool.
//
// Supported: `v x y z [w]` vertices, `f` polygons (v, v/vt, v/vt/vn, negative
// relative indices), `o`/`g` grouping (kept for reporting), and comments.
// Everything else (`v`, `vt`, `vn` beyond position, materials, free-form
// geometry) is ignored because flattening only needs positions and topology.
//
// Vertex *indices* are preserved exactly as written in the file. This matters
// for the duplicate-vertex rule: two plates can share the same physical seam
// while using different vertex numbers, and welding is done later, in
// `weldVertices`, under an explicit tolerance rather than silently here.

export class ObjParseError extends Error {
  constructor(message, line) {
    super(line ? `OBJ line ${line}: ${message}` : message);
    this.name = 'ObjParseError';
    this.line = line;
  }
}

/**
 * @param {string} text raw file contents
 * @param {{name?: string}} [meta]
 * @returns {{
 *   positions: Array<[number, number, number]>,
 *   faces: Array<{ index: number, group: string|null, vertexIndices: number[], sourceLine: number }>,
 *   groups: string[],
 *   stats: { vertexCount: number, faceCount: number, rejectedLineCount: number, duplicateFaceCount: number },
 * }}
 */
export function parseObj(text, meta = {}) {
  if (typeof text !== 'string') throw new TypeError('OBJ source must be a string');
  const positions = [];
  const faces = [];
  const groups = [];
  let currentGroup = null;
  let rejectedLineCount = 0;

  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i];
    const lineNumber = i + 1;
    const line = stripComment(raw).trim();
    if (line === '') continue;
    const tokens = line.split(/\s+/);
    const keyword = tokens[0];
    if (keyword === 'v') {
      const x = Number(tokens[1]);
      const y = Number(tokens[2]);
      const z = Number(tokens[3]);
      if (tokens.length < 4 || !Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) {
        throw new ObjParseError('vertex requires three finite coordinates', lineNumber);
      }
      positions.push([x, y, z]);
      continue;
    }
    if (keyword === 'f') {
      const indices = [];
      for (const token of tokens.slice(1)) {
        const index = parseFaceIndex(token);
        if (index === null) {
          throw new ObjParseError(`unreadable face vertex "${token}"`, lineNumber);
        }
        indices.push(index);
      }
      if (indices.length < 3) {
        throw new ObjParseError('face needs at least three vertices', lineNumber);
      }
      const resolved = indices.map((index) => (index > 0 ? index - 1 : positions.length + index));
      for (const index of resolved) {
        if (index < 0 || index >= positions.length) {
          throw new ObjParseError(`face references missing vertex ${index + 1}`, lineNumber);
        }
      }
      faces.push({
        index: faces.length,
        group: currentGroup,
        vertexIndices: resolved,
        sourceLine: lineNumber,
      });
      continue;
    }
    if (keyword === 'o' || keyword === 'g') {
      currentGroup = tokens.slice(1).join(' ') || null;
      if (currentGroup && !groups.includes(currentGroup)) groups.push(currentGroup);
      continue;
    }
    // Comments, vt, vn, usemtl, mtllib, s, l, p, and anything else: ignored.
    if (keyword === '#') continue;
    rejectedLineCount += 1;
  }

  const duplicateFaceCount = countDuplicateFaces(faces);
  return {
    name: meta.name ?? 'model',
    positions,
    faces,
    groups,
    stats: {
      vertexCount: positions.length,
      faceCount: faces.length,
      rejectedLineCount,
      duplicateFaceCount,
    },
  };
}

function stripComment(line) {
  const hash = line.indexOf('#');
  return hash === -1 ? line : line.slice(0, hash);
}

// Accepts `v`, `v/vt`, `v//vn`, `v/vt/vn`. Returns a signed integer or null.
function parseFaceIndex(token) {
  const head = token.split('/')[0];
  if (!/^[-+]?\d+$/.test(head)) return null;
  const value = Number.parseInt(head, 10);
  return value === 0 ? null : value;
}

function faceKey(face) {
  return [...face.vertexIndices].sort((a, b) => a - b).join(',');
}

export function countDuplicateFaces(faces) {
  const seen = new Map();
  let duplicates = 0;
  for (const face of faces) {
    const key = faceKey(face);
    const first = seen.get(key);
    if (first === undefined) seen.set(key, face.index);
    else duplicates += 1;
  }
  return duplicates;
}

/** Signed area proxy of a 3D polygon via Newell's method; sign follows winding. */
export function polygonNormal(positions, vertexIndices) {
  let nx = 0;
  let ny = 0;
  let nz = 0;
  const count = vertexIndices.length;
  for (let i = 0; i < count; i += 1) {
    const current = positions[vertexIndices[i]];
    const next = positions[vertexIndices[(i + 1) % count]];
    nx += (current[1] - next[1]) * (current[2] + next[2]);
    ny += (current[2] - next[2]) * (current[0] + next[0]);
    nz += (current[0] - next[0]) * (current[1] + next[1]);
  }
  return [nx / 2, ny / 2, nz / 2];
}

export function polygonArea(positions, vertexIndices) {
  const n = polygonNormal(positions, vertexIndices);
  return Math.hypot(n[0], n[1], n[2]);
}
