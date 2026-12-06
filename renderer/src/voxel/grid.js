// Sparse voxel grid built from parsed records.
//
// The grid is the single source of truth for face extraction. Records are
// resolved deterministically (per coordinate, never per chunk) so that the
// result does not depend on chunk ordering or line order.

import { parseVoxels } from './parse.js';

export function coordKey(x, y, z) {
  return `${x},${y},${z}`;
}

/**
 * Build a sparse grid from a source string or an already parsed object.
 * Returns:
 *   solid(x,y,z) -> material | null
 *   occupied(x,y,z) -> boolean
 *   bounds -> { min: [x,y,z], max: [x,y,z], size: [dx,dy,dz] }
 *   materials -> sorted list of material ids present
 *   diagnostics -> duplicates, conflicts, materials, lines
 */
export function buildGrid(input) {
  const parsed = typeof input === 'string' ? parseVoxels(input) : input;
  if (!parsed || !Array.isArray(parsed.voxels)) {
    throw new TypeError('buildGrid needs a parsed voxel source');
  }

  const perCoord = new Map(); // key -> { x, y, z, records: [{material,line,chunk}] }
  for (const record of parsed.voxels) {
    const key = coordKey(record.x, record.y, record.z);
    let entry = perCoord.get(key);
    if (!entry) {
      entry = { x: record.x, y: record.y, z: record.z, records: [] };
      perCoord.set(key, entry);
    }
    entry.records.push({ material: record.material, line: record.line, chunk: record.chunk });
  }
  const duplicates = [];
  const conflicts = [];
  const resolved = new Map();

  for (const [key, entry] of perCoord) {
    const materials = new Set(entry.records.map((r) => r.material));
    if (materials.size > 1) {
      // Deterministic winner: lexicographically smallest material id.
      const winner = [...materials].sort(compareMaterial)[0];
      conflicts.push({
        x: entry.x, y: entry.y, z: entry.z,
        materials: [...materials].sort(compareMaterial),
        chosen: winner,
        lines: entry.records.map((r) => r.line).sort((a, b) => a - b),
      });
      resolved.set(key, winner);
    } else {
      const material = entry.records[0].material;
      if (entry.records.length > 1) {
        duplicates.push({
          x: entry.x, y: entry.y, z: entry.z,
          material,
          lines: entry.records.map((r) => r.line).sort((a, b) => a - b),
        });
      }
      resolved.set(key, material);
    }
  }

  const coords = [...resolved.keys()];
  const xyz = coords.map((key) => {
    const [x, y, z] = key.split(',').map(Number);
    return [x, y, z];
  });

  let bounds;
  if (xyz.length === 0) {
    bounds = { min: [0, 0, 0], max: [-1, -1, -1], size: [0, 0, 0], empty: true };
  } else {
    const min = [Infinity, Infinity, Infinity];
    const max = [-Infinity, -Infinity, -Infinity];
    for (const [x, y, z] of xyz) {
      min[0] = Math.min(min[0], x); min[1] = Math.min(min[1], y); min[2] = Math.min(min[2], z);
      max[0] = Math.max(max[0], x); max[1] = Math.max(max[1], y); max[2] = Math.max(max[2], z);
    }
    bounds = {
      min, max,
      size: [max[0] - min[0] + 1, max[1] - min[1] + 1, max[2] - min[2] + 1],
      empty: false,
    };
  }

  const materials = new Set();
  for (const material of resolved.values()) materials.add(material);

  const grid = {
    bounds,
    materials: [...materials].sort(compareMaterial),
    diagnostics: {
      duplicateCount: duplicates.length,
      conflictCount: conflicts.length,
      duplicates,
      conflicts,
      lineCount: parsed.diagnostics?.lines ?? 0,
      materialCount: materials.size,
      solidCount: resolved.size,
    },
    chunks: parsed.chunks ?? [],
    solid(x, y, z) {
      return resolved.get(coordKey(x, y, z)) ?? null;
    },
    occupied(x, y, z) {
      return resolved.has(coordKey(x, y, z));
    },
    keys() {
      return coords;
    },
  };
  return grid;
}

export function compareMaterial(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Material statistics over solid voxels only (no faces involved). */
export function materialVoxelStats(grid) {
  const stats = new Map();
  for (const key of grid.keys()) {
    const [x, y, z] = key.split(',').map(Number);
    const material = grid.solid(x, y, z);
    if (material === null) continue;
    let entry = stats.get(material);
    if (!entry) {
      entry = { material, voxelCount: 0, min: [Infinity, Infinity, Infinity], max: [-Infinity, -Infinity, -Infinity] };
      stats.set(material, entry);
    }
    entry.voxelCount += 1;
    for (let axis = 0; axis < 3; axis += 1) {
      const value = [x, y, z][axis];
      entry.min[axis] = Math.min(entry.min[axis], value);
      entry.max[axis] = Math.max(entry.max[axis], value);
    }
  }
  return [...stats.values()]
    .sort((a, b) => compareMaterial(a.material, b.material));
}
