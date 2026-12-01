// Triangle-mesh representation, clean-up and builders for the wireframe demo.
//
// A mesh is { positions: number[][], triangles: { indices: [i,j,k], group? }[] }.
// Groups tag parts of the model (a hole wall, a step, ...). They are metadata:
// the visibility maths never reads them.

import { add, cross, dot, normalize, scale, sub } from './vec.js';

export class MeshError extends Error {
  constructor(message) {
    super(message);
    this.name = 'MeshError';
  }
}

function assertFiniteArray(values, what) {
  if (!Array.isArray(values)) throw new MeshError(`${what} must be an array`);
  for (const v of values) {
    if (!Number.isFinite(v)) throw new MeshError(`${what} contains a non-finite number`);
  }
}

function checkedPositions(positions) {
  if (!Array.isArray(positions) || positions.length === 0) {
    throw new MeshError('mesh needs at least one vertex');
  }
  return positions.map((p, i) => {
    if (!Array.isArray(p) || p.length !== 3) throw new MeshError(`vertex ${i} must be [x, y, z]`);
    assertFiniteArray(p, `vertex ${i}`);
    return [...p];
  });
}

function checkedTriangles(triangles, vertexCount) {
  if (!Array.isArray(triangles) || triangles.length === 0) {
    throw new MeshError('mesh needs at least one triangle');
  }
  return triangles.map((raw, i) => {
    const indices = raw.indices ?? raw;
    if (!Array.isArray(indices) || indices.length !== 3) {
      throw new MeshError(`triangle ${i} must reference three vertices`);
    }
    for (const index of indices) {
      if (!Number.isInteger(index) || index < 0 || index >= vertexCount) {
        throw new MeshError(`triangle ${i} references missing vertex ${index}`);
      }
    }
    return { indices: [...indices], group: raw.group ?? 'default' };
  });
}

export function createMesh(positions, triangles) {
  const checked = checkedPositions(positions);
  return { positions: checked, triangles: checkedTriangles(triangles, checked.length) };
}

// Same as createMesh but silently drops zero-area triangles. Used by the
// sample builders where an importer may hand us slivers.
export function createSolidMesh(positions, triangles) {
  const checked = checkedPositions(positions);
  const kept = [];
  for (const raw of triangles) {
    const indices = raw.indices ?? raw;
    if (!Array.isArray(indices) || indices.length !== 3) throw new MeshError('triangle must have three indices');
    for (const index of indices) {
      if (!Number.isInteger(index) || index < 0 || index >= checked.length) {
        throw new MeshError(`triangle references missing vertex ${index}`);
      }
    }
    const [a, b, c] = indices.map((i) => checked[i]);
    const normal = cross(sub(b, a), sub(c, a));
    if (!(Math.hypot(normal[0], normal[1], normal[2]) > 1e-12)) continue;
    kept.push({ indices: [...indices], group: raw.group ?? 'default' });
  }
  if (kept.length === 0) throw new MeshError('mesh has no non-degenerate triangles');
  return { positions: checked, triangles: kept };
}

export function meshBounds(mesh) {
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  for (const p of mesh.positions) {
    for (let axis = 0; axis < 3; axis += 1) {
      if (p[axis] < min[axis]) min[axis] = p[axis];
      if (p[axis] > max[axis]) max[axis] = p[axis];
    }
  }
  return {
    min,
    max,
    center: scale(add(min, max), 0.5),
    size: sub(max, min),
    diagonal: Math.hypot(max[0] - min[0], max[1] - min[1], max[2] - min[2]),
  };
}

// Merge vertices that sit within `tolerance` of each other. This is what turns
// an STL-style triangle soup (every triangle owns its three vertices) into a
// connected mesh whose shared edges can be classified. A plain quantised hash
// would split pairs that straddle a cell boundary, so each point is compared
// against the 27 cells around it instead.
export function weldMesh(mesh, { tolerance } = {}) {
  const positions = checkedPositions(mesh.positions);
  const triangles = checkedTriangles(mesh.triangles, positions.length);
  const diagonal = meshBounds({ positions, triangles }).diagonal;
  const toleranceValue = tolerance && Number.isFinite(tolerance) && tolerance > 0
    ? tolerance
    : Math.max(diagonal * 1e-6, 1e-9);
  const toleranceSq = toleranceValue * toleranceValue;

  const sums = [];
  const counts = [];
  const buckets = new Map();
  const remap = new Array(positions.length);
  const cellKey = (ix, iy, iz) => `${ix}|${iy}|${iz}`;
  for (let i = 0; i < positions.length; i += 1) {
    const p = positions[i];
    const ix = Math.floor(p[0] / toleranceValue);
    const iy = Math.floor(p[1] / toleranceValue);
    const iz = Math.floor(p[2] / toleranceValue);
    let found = -1;
    search: for (let dx = -1; dx <= 1; dx += 1) {
      for (let dy = -1; dy <= 1; dy += 1) {
        for (let dz = -1; dz <= 1; dz += 1) {
          const bucket = buckets.get(cellKey(ix + dx, iy + dy, iz + dz));
          if (!bucket) continue;
          for (const candidate of bucket) {
            const q = positions[candidate];
            const ddx = p[0] - q[0], ddy = p[1] - q[1], ddz = p[2] - q[2];
            if (ddx * ddx + ddy * ddy + ddz * ddz <= toleranceSq) {
              found = remap[candidate];
              break search;
            }
          }
        }
      }
    }
    if (found === -1) {
      found = sums.length;
      sums.push([...p]);
      counts.push(1);
      const key = cellKey(ix, iy, iz);
      const bucket = buckets.get(key);
      if (bucket) bucket.push(i);
      else buckets.set(key, [i]);
    } else {
      const target = sums[found];
      target[0] += p[0];
      target[1] += p[1];
      target[2] += p[2];
      counts[found] += 1;
    }
    remap[i] = found;
  }
  const welded = sums.map((sum, i) => [sum[0] / counts[i], sum[1] / counts[i], sum[2] / counts[i]]);

  const keptTriangles = [];
  for (const tri of triangles) {
    const indices = tri.indices.map((i) => remap[i]);
    if (indices[0] === indices[1] || indices[1] === indices[2] || indices[2] === indices[0]) continue;
    const [a, b, c] = indices.map((i) => welded[i]);
    const normal = cross(sub(b, a), sub(c, a));
    if (!(Math.hypot(normal[0], normal[1], normal[2]) > 1e-12)) continue;
    keptTriangles.push({ indices, group: tri.group });
  }
  if (keptTriangles.length === 0) throw new MeshError('mesh has no non-degenerate triangles after welding');
  return { positions: welded, triangles: keptTriangles };
}

function edgeKey(a, b) {
  return a < b ? `${a}:${b}` : `${b}:${a}`;
}

// Make every triangle agree with its neighbour across shared edges, then pick
// the global sign from the signed volume. Robust for watertight meshes, and a
// no-op for the samples (which are already outward-wound).
export function orientMesh(mesh) {
  const positions = mesh.positions;
  const triangles = mesh.triangles.map((t) => ({ indices: [...t.indices], group: t.group }));
  const neighbours = new Map();
  const addNeighbour = (key, value) => {
    const list = neighbours.get(key);
    if (list) list.push(value);
    else neighbours.set(key, [value]);
  };
  triangles.forEach((tri, index) => {
    for (let e = 0; e < 3; e += 1) {
      addNeighbour(edgeKey(tri.indices[e], tri.indices[(e + 1) % 3]), index);
    }
  });

  const flipped = new Array(triangles.length).fill(false);
  const visited = new Array(triangles.length).fill(false);
  for (let seed = 0; seed < triangles.length; seed += 1) {
    if (visited[seed]) continue;
    visited[seed] = true;
    const queue = [seed];
    while (queue.length > 0) {
      const current = queue.pop();
      const tri = triangles[current];
      for (let e = 0; e < 3; e += 1) {
        const a = tri.indices[e];
        const b = tri.indices[(e + 1) % 3];
        for (const neighbour of neighbours.get(edgeKey(a, b)) ?? []) {
          if (neighbour === current || visited[neighbour]) continue;
          const other = triangles[neighbour];
          let sameDirection = false;
          for (let k = 0; k < 3; k += 1) {
            if (other.indices[k] === a && other.indices[(k + 1) % 3] === b) sameDirection = true;
          }
          if (sameDirection) {
            other.indices = [other.indices[0], other.indices[2], other.indices[1]];
            flipped[neighbour] = !flipped[neighbour];
          }
          visited[neighbour] = true;
          queue.push(neighbour);
        }
      }
    }
  }

  let volume = 0;
  for (const tri of triangles) {
    const [a, b, c] = tri.indices.map((i) => positions[i]);
    volume += dot(a, cross(b, c));
  }
  if (volume < 0) {
    for (const tri of triangles) tri.indices = [tri.indices[0], tri.indices[2], tri.indices[1]];
  }
  return { positions: positions.map((p) => [...p]), triangles };
}

// Concatenate meshes without welding; useful for scene-style tests.
export function mergeMeshes(...meshes) {
  if (meshes.length === 0) throw new MeshError('mergeMeshes needs at least one mesh');
  const positions = [];
  const triangles = [];
  for (const mesh of meshes) {
    const offset = positions.length;
    for (const p of mesh.positions) positions.push([...p]);
    for (const t of mesh.triangles) {
      triangles.push({ indices: t.indices.map((i) => i + offset), group: t.group ?? 'default' });
    }
  }
  return { positions, triangles };
}

// Move a mesh so its bounding-box centre sits at the origin. Used by the UI so
// that camera targets are predictable after loading an arbitrary file.
export function centreMesh(mesh) {
  const { center } = meshBounds(mesh);
  return {
    positions: mesh.positions.map((p) => [p[0] - center[0], p[1] - center[1], p[2] - center[2]]),
    triangles: mesh.triangles.map((t) => ({ indices: [...t.indices], group: t.group })),
  };
}

// Normalise an imported file: weld duplicated vertices, fix winding, centre.
export function prepareMesh(mesh, { tolerance, orient = true, centre = false } = {}) {
  const solid = createSolidMesh(mesh.positions, mesh.triangles);
  let result = weldMesh(solid, { tolerance });
  if (orient) result = orientMesh(result);
  if (centre) result = centreMesh(result);
  return result;
}
