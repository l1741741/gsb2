// Surface extraction and greedy face merging.
//
// A face exists only where a solid voxel meets empty space. Every face has an
// orientation (one of six normals) and carries the solid voxel's material.
// Merging is greedy, in a canonical coordinate-sorted order, and only joins
// coplanar faces with the same orientation and material. Because a merged
// rectangle is only built from cells that exist in the same plane, merging
// never crosses a material boundary or spans a hole.

import { compareMaterial } from './grid.js';

// Normal vectors indexed 0..5. The index is the stable orientation id.
export const NORMALS = [
  [-1, 0, 0], [1, 0, 0],
  [0, -1, 0], [0, 1, 0],
  [0, 0, -1], [0, 0, 1],
];

export const NORMAL_NAMES = ['-x', '+x', '-y', '+y', '-z', '+z'];

function compareKeys(a, b) {
  const [ax, ay, az] = a.split(',').map(Number);
  const [bx, by, bz] = b.split(',').map(Number);
  return ax - bx || ay - by || az - bz;
}

function compareUv(a, b) {
  const [au, av] = a.split(',').map(Number);
  const [bu, bv] = b.split(',').map(Number);
  return au - bu || av - bv;
}

function comparePlanes(a, b) {
  return a.planeAxis - b.planeAxis
    || a.plane - b.plane
    || a.normal - b.normal
    || compareMaterial(a.material, b.material);
}

/** Faces of each solid voxel whose 6-neighbour is empty. Not merged. */
export function extractFaces(grid) {
  const faces = [];
  for (const key of [...grid.keys()].sort(compareKeys)) {
    const [x, y, z] = key.split(',').map(Number);
    const material = grid.solid(x, y, z);
    if (material === null) continue;
    const cube = [x, y, z];
    for (let normal = 0; normal < NORMALS.length; normal += 1) {
      const n = NORMALS[normal];
      if (grid.occupied(x + n[0], y + n[1], z + n[2])) continue;
      const axis = n[0] !== 0 ? 0 : n[1] !== 0 ? 1 : 2;
      const inPlane = [0, 1, 2].filter((a) => a !== axis);
      faces.push({
        planeAxis: axis,
        plane: cube[axis] + (n[axis] > 0 ? 1 : 0),
        normal,
        material,
        uAxis: inPlane[0],
        vAxis: inPlane[1],
        u: cube[inPlane[0]],
        v: cube[inPlane[1]],
        // A raw face is the unmerged 1x1 case of a quad, so the same
        // projection and picking code works on both representations.
        du: 1,
        dv: 1,
        cellCount: 1,
        voxel: { x, y, z },
      });
    }
  }
  return faces;
}

/**
 * Merge coplanar faces that share orientation and material. The order is
 * canonical (plane axis, plane, normal, material, then u/v), so the output is
 * independent of input order.
 */
export function mergeFaces(faces) {
  const planes = new Map();
  for (const face of faces) {
    const key = `${face.planeAxis}|${face.plane}|${face.normal}|${face.material}`;
    let plane = planes.get(key);
    if (!plane) {
      plane = {
        planeAxis: face.planeAxis,
        plane: face.plane,
        normal: face.normal,
        material: face.material,
        uAxis: face.uAxis,
        vAxis: face.vAxis,
        cells: new Map(),
      };
      planes.set(key, plane);
    }
    plane.cells.set(`${face.u},${face.v}`, face);
  }

  const quads = [];
  for (const plane of [...planes.values()].sort(comparePlanes)) {
    const cells = plane.cells;
    for (const uvKey of [...cells.keys()].sort(compareUv)) {
      if (!cells.has(uvKey)) continue;
      const [u, v] = uvKey.split(',').map(Number);

      let width = 1;
      while (cells.has(`${u + width},${v}`)) width += 1;

      let height = 1;
      let grew = true;
      while (grew) {
        for (let du = 0; du < width; du += 1) {
          if (!cells.has(`${u + du},${v + height}`)) {
            grew = false;
            break;
          }
        }
        if (grew) height += 1;
      }

      const cellsUsed = [];
      for (let dv = 0; dv < height; dv += 1) {
        for (let du = 0; du < width; du += 1) {
          const key = `${u + du},${v + dv}`;
          const face = cells.get(key);
          if (face) cellsUsed.push(face.voxel);
          cells.delete(key);
        }
      }

      quads.push({
        planeAxis: plane.planeAxis,
        plane: plane.plane,
        normal: plane.normal,
        material: plane.material,
        uAxis: plane.uAxis,
        vAxis: plane.vAxis,
        u,
        v,
        du: width,
        dv: height,
        cellCount: width * height,
        // Source voxels behind this quad, ordered canonically. Lets a preview
        // resolve a merged face back to the voxels that produced it.
        voxels: cellsUsed.sort((a, b) => a.x - b.x || a.y - b.y || a.z - b.z),
      });
    }
  }
  return quads;
}

/** Four corner positions of a quad, wound counter-clockwise from outside. */
export function quadCorners(quad) {
  const base = [0, 0, 0];
  base[quad.planeAxis] = quad.plane;
  const { uAxis, vAxis, u, v, du, dv } = quad;
  const corners = [[u, v], [u + du, v], [u + du, v + dv], [u, v + dv]].map(([uu, vv]) => {
    const p = [...base];
    p[uAxis] = uu;
    p[vAxis] = vv;
    return p;
  });
  if (!windsTo(corners, NORMALS[quad.normal])) corners.reverse();
  return corners;
}

function windsTo(corners, normal) {
  const e1 = [corners[1][0] - corners[0][0], corners[1][1] - corners[0][1], corners[1][2] - corners[0][2]];
  const e2 = [corners[2][0] - corners[0][0], corners[2][1] - corners[0][1], corners[2][2] - corners[0][2]];
  const cross = [
    e1[1] * e2[2] - e1[2] * e2[1],
    e1[2] * e2[0] - e1[0] * e2[2],
    e1[0] * e2[1] - e1[1] * e2[0],
  ];
  return cross[0] * normal[0] + cross[1] * normal[1] + cross[2] * normal[2] > 0;
}

/**
 * Empty cells reachable from outside the bounding volume through 6-neighbour
 * moves. Empty cells that only touch the exterior diagonally are not included,
 * so a void sealed off except for a corner contact is treated as enclosed.
 */
export function outsideEmptyCells(grid) {
  if (grid.bounds.empty) return new Set();
  const min = grid.bounds.min;
  const max = grid.bounds.max;
  const lo = [min[0] - 1, min[1] - 1, min[2] - 1];
  const hi = [max[0] + 1, max[1] + 1, max[2] + 1];
  const visited = new Set();
  const stack = [];
  const push = (x, y, z) => {
    if (grid.occupied(x, y, z)) return;
    const key = `${x},${y},${z}`;
    if (visited.has(key)) return;
    visited.add(key);
    stack.push([x, y, z]);
  };

  // Seed the whole one-cell-thick shell around the box.
  for (let x = lo[0]; x <= hi[0]; x += 1) {
    for (let y = lo[1]; y <= hi[1]; y += 1) {
      push(x, y, lo[2]); push(x, y, hi[2]);
    }
  }
  for (let y = lo[1]; y <= hi[1]; y += 1) {
    for (let z = lo[2]; z <= hi[2]; z += 1) {
      push(lo[0], y, z); push(hi[0], y, z);
    }
  }
  for (let z = lo[2]; z <= hi[2]; z += 1) {
    for (let x = lo[0]; x <= hi[0]; x += 1) {
      push(x, lo[1], z); push(x, hi[1], z);
    }
  }

  while (stack.length > 0) {
    const [x, y, z] = stack.pop();
    for (const n of NORMALS) {
      const nx = x + n[0]; const ny = y + n[1]; const nz = z + n[2];
      if (nx < lo[0] || nx > hi[0] || ny < lo[1] || ny > hi[1] || nz < lo[2] || nz > hi[2]) continue;
      push(nx, ny, nz);
    }
  }
  return visited;
}

function faceNeighbour(face) {
  const n = NORMALS[face.normal];
  return `${face.voxel.x + n[0]},${face.voxel.y + n[1]},${face.voxel.z + n[2]}`;
}

/** Drop faces that border an empty cell sealed off from the exterior. */
export function dropCavityWalls(grid, faces) {
  const outside = outsideEmptyCells(grid);
  return faces.filter((face) => outside.has(faceNeighbour(face)));
}

/**
 * Full pipeline: exposed faces -> optional cavity-wall removal -> merge -> stats.
 * `keepCavityWalls: false` removes the inward-facing walls of voids that are
 * enclosed except for corner-only contact.
 */
export function buildMesh(grid, { keepCavityWalls = true } = {}) {
  let faces = extractFaces(grid);
  if (!keepCavityWalls) faces = dropCavityWalls(grid, faces);
  const quads = mergeFaces(faces);
  return { faces, quads, stats: summarize(quads) };
}

function summarize(quads) {
  const groups = new Map();
  let totalArea = 0;
  for (const quad of quads) {
    totalArea += quad.cellCount;
    let entry = groups.get(quad.material);
    if (!entry) {
      entry = {
        material: quad.material,
        faceCount: 0,
        cellCount: 0,
        area: 0,
        min: [Infinity, Infinity, Infinity],
        max: [-Infinity, -Infinity, -Infinity],
      };
      groups.set(quad.material, entry);
    }
    entry.faceCount += 1;
    entry.cellCount += quad.cellCount;
    entry.area += quad.cellCount;
    for (const corner of quadCorners(quad)) {
      for (let axis = 0; axis < 3; axis += 1) {
        entry.min[axis] = Math.min(entry.min[axis], corner[axis]);
        entry.max[axis] = Math.max(entry.max[axis], corner[axis]);
      }
    }
  }
  const materials = [...groups.values()]
    .sort((a, b) => compareMaterial(a.material, b.material))
    .map((entry) => ({
      ...entry,
      min: entry.min.map((v) => v),
      max: entry.max.map((v) => v),
    }));
  return { totalArea, totalFaces: quads.length, materials };
}
