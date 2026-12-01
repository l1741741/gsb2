// Sample solids for the wireframe tool. Both are closed, outward-wound triangle
// meshes so "inside" has a meaning for the occlusion test.
//
// The stepped block exercises creases, coplanar triangle fans and silhouette
// edges in all three principal directions. The drilled plate exercises a hole:
// its inner wall is partly hidden, partly visible, and its rim is a set of
// coplanar edges shared by the front/back face and the wall.

import { MeshError, createSolidMesh, orientMesh, prepareMesh } from './mesh.js';

// Build a closed box from a min/max pair. Faces are emitted with outward
// winding (counter-clockwise seen from outside), two triangles per quad.
function boxTriangles(min, max, group) {
  const [x0, y0, z0] = min;
  const [x1, y1, z1] = max;
  const positions = [
    [x0, y0, z0], [x1, y0, z0], [x1, y1, z0], [x0, y1, z0],
    [x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1],
  ];
  const quads = [
    [0, 3, 2, 1], // bottom, outward -Z
    [4, 5, 6, 7], // top, outward +Z
    [0, 1, 5, 4], // front, outward -Y
    [2, 3, 7, 6], // back, outward +Y
    [1, 2, 6, 5], // right, outward +X
    [3, 0, 4, 7], // left, outward -X
  ];
  const triangles = [];
  for (const [a, b, c, d] of quads) {
    triangles.push({ indices: [a, b, c], group }, { indices: [a, c, d], group });
  }
  return { positions, triangles };
}

// Ear clipping for a simple polygon. Returns triangles as index triples. The
// input must be CCW; callers should normalise the winding first.
function triangulatePolygon(points) {
  const n = points.length;
  if (n < 3) return [];
  if (n === 3) return [[0, 1, 2]];
  const remaining = Array.from({ length: n }, (_, i) => i);
  const triangles = [];
  const cross2 = (a, b, c) => (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
  const inside = (a, b, c, p) => {
    const d1 = cross2(a, b, p);
    const d2 = cross2(b, c, p);
    const d3 = cross2(c, a, p);
    const hasNeg = d1 < -1e-12 || d2 < -1e-12 || d3 < -1e-12;
    const hasPos = d1 > 1e-12 || d2 > 1e-12 || d3 > 1e-12;
    return !(hasNeg && hasPos);
  };
  let guard = 0;
  while (remaining.length > 3 && guard < n * n) {
    guard += 1;
    let clipped = false;
    for (let k = 0; k < remaining.length; k += 1) {
      const i0 = remaining[(k + remaining.length - 1) % remaining.length];
      const i1 = remaining[k];
      const i2 = remaining[(k + 1) % remaining.length];
      const a = points[i0], b = points[i1], c = points[i2];
      if (cross2(a, b, c) <= 1e-12) continue; // reflex or collinear
      let contains = false;
      for (const other of remaining) {
        if (other === i0 || other === i1 || other === i2) continue;
        if (inside(a, b, c, points[other])) { contains = true; break; }
      }
      if (contains) continue;
      triangles.push([i0, i1, i2]);
      remaining.splice(k, 1);
      clipped = true;
      break;
    }
    if (!clipped) return null;
  }
  if (remaining.length === 3) triangles.push([...remaining]);
  return triangles;
}

// Extrude a CCW (y, z) profile along X. Returns a closed mesh with shared
// vertices, so neighbouring faces have real shared edges to classify.
function extrudeProfile(profile, { xMin, xMax }) {
  const source = profile.map(([y, z]) => [y, z]);
  const area = source.reduce((sum, [y, z], i) => {
    const [y2, z2] = source[(i + 1) % source.length];
    return sum + (y * z2 - y2 * z);
  }, 0);
  if (area < 0) source.reverse();
  const capTriangles = triangulatePolygon(source);
  if (!capTriangles) throw new MeshError('profile could not be triangulated');
  const positions = [];
  for (const [y, z] of source) {
    positions.push([xMin, y, z], [xMax, y, z]);
  }
  const triangles = [];
  // Caps: the front cap is at xMin, its outward normal is -X; the back cap is
  // at xMax, outward +X. orientMesh() later fixes any accidental flips.
  for (const [a, b, c] of capTriangles) {
    triangles.push({ indices: [2 * a, 2 * c, 2 * b], group: 'cap' });
    triangles.push({ indices: [2 * a + 1, 2 * b + 1, 2 * c + 1], group: 'cap' });
  }
  // Side quads: one per profile edge.
  for (let i = 0; i < source.length; i += 1) {
    const j = (i + 1) % source.length;
    triangles.push({ indices: [2 * i, 2 * i + 1, 2 * j + 1], group: 'side' });
    triangles.push({ indices: [2 * i, 2 * j + 1, 2 * j], group: 'side' });
  }
  return orientMesh({ positions, triangles });
}

// A stepped block: a staircase profile extruded along X. The profile is a
// simple polygon, so the mesh is watertight and every edge has exactly two
// adjacent faces. The coplanar triangles of the caps produce "smooth" edges
// that the renderer suppresses unless triangulation is requested.
export function createStepBlock({ stepCount = 3, width = 3, depth = 3.6, rise = 0.8 } = {}) {
  if (!Number.isInteger(stepCount) || stepCount < 1) throw new MeshError('stepCount must be a positive integer');
  if (!(depth > 0 && rise > 0 && width > 0)) throw new MeshError('step dimensions must be positive');
  const y0 = -depth / 2;
  const ys = Array.from({ length: stepCount + 1 }, (_, i) => y0 + i * (depth / stepCount));
  // CCW profile in the (y, z) plane: along the floor, up the tall end, then
  // back over the treads. Each step contributes a horizontal tread and a
  // vertical riser; emitting only one point per step would make a ramp.
  const profile = [[ys[0], 0], [ys[stepCount], 0], [ys[stepCount], stepCount * rise]];
  for (let i = stepCount - 1; i >= 1; i -= 1) {
    profile.push([ys[i], (i + 1) * rise]); // tread at the taller step's level
    profile.push([ys[i], i * rise]); // riser down to this step's level
  }
  profile.push([ys[0], rise]);
  const mesh = extrudeProfile(profile, { xMin: -width / 2, xMax: width / 2 });
  return prepareMesh(mesh, { orient: true });
}

// A rectangular plate with a square through-hole. The front and back faces are
// split into bands around the hole; after welding, the seams between coplanar
// bands become smooth edges and the hole rim becomes a ring of true creases.
export function createDrilledPlate({
  width = 5,
  depth = 4,
  thickness = 0.7,
  hole = 1.4,
  holeX = 0,
  holeY = 0,
} = {}) {
  if (!(width > hole && depth > hole && thickness > 0)) {
    throw new MeshError('plate must be larger than its hole and have positive thickness');
  }
  const x0 = -width / 2, x1 = width / 2;
  const y0 = -depth / 2, y1 = depth / 2;
  const z0 = -thickness / 2, z1 = thickness / 2;
  const hx0 = holeX - hole / 2, hx1 = holeX + hole / 2;
  const hy0 = holeY - hole / 2, hy1 = holeY + hole / 2;
  if (hx0 <= x0 || hx1 >= x1 || hy0 <= y0 || hy1 >= y1) throw new MeshError('hole must lie inside the plate');

  const positions = [];
  const triangles = [];
  const quad = (a, b, c, d, group) => {
    const base = positions.length;
    positions.push([...a], [...b], [...c], [...d]);
    triangles.push({ indices: [base, base + 1, base + 2], group });
    triangles.push({ indices: [base, base + 2, base + 3], group });
  };

  // Front face (z1, outward +Z). Eight coplanar bands around the hole.
  quad([x0, y0, z1], [hx0, y0, z1], [hx0, hy0, z1], [x0, hy0, z1], 'front');
  quad([hx0, y0, z1], [hx1, y0, z1], [hx1, hy0, z1], [hx0, hy0, z1], 'front');
  quad([hx1, y0, z1], [x1, y0, z1], [x1, hy0, z1], [hx1, hy0, z1], 'front');
  quad([x0, hy0, z1], [hx0, hy0, z1], [hx0, hy1, z1], [x0, hy1, z1], 'front');
  quad([hx1, hy0, z1], [x1, hy0, z1], [x1, hy1, z1], [hx1, hy1, z1], 'front');
  quad([x0, hy1, z1], [hx0, hy1, z1], [hx0, y1, z1], [x0, y1, z1], 'front');
  quad([hx0, hy1, z1], [hx1, hy1, z1], [hx1, y1, z1], [hx0, y1, z1], 'front');
  quad([hx1, hy1, z1], [x1, hy1, z1], [x1, y1, z1], [hx1, y1, z1], 'front');

  // Back face (z0, outward -Z): reverse each quad's winding.
  quad([x0, hy0, z0], [hx0, hy0, z0], [hx0, y0, z0], [x0, y0, z0], 'back');
  quad([hx0, hy0, z0], [hx1, hy0, z0], [hx1, y0, z0], [hx0, y0, z0], 'back');
  quad([hx1, hy0, z0], [x1, hy0, z0], [x1, y0, z0], [hx1, y0, z0], 'back');
  quad([x0, hy1, z0], [x0, hy0, z0], [hx0, hy0, z0], [hx0, hy1, z0], 'back');
  quad([hx1, hy0, z0], [hx1, hy1, z0], [x1, hy1, z0], [x1, hy0, z0], 'back');
  quad([x0, y1, z0], [x0, hy1, z0], [hx0, hy1, z0], [hx0, y1, z0], 'back');
  quad([hx0, hy1, z0], [hx1, hy1, z0], [hx1, y1, z0], [hx0, y1, z0], 'back');
  quad([hx1, hy1, z0], [x1, hy1, z0], [x1, y1, z0], [hx1, y1, z0], 'back');

  // Hole wall (outward normal points into the cavity).
  quad([hx0, hy0, z1], [hx1, hy0, z1], [hx1, hy0, z0], [hx0, hy0, z0], 'hole');
  quad([hx1, hy0, z1], [hx1, hy1, z1], [hx1, hy1, z0], [hx1, hy0, z0], 'hole');
  quad([hx1, hy1, z1], [hx0, hy1, z1], [hx0, hy1, z0], [hx1, hy1, z0], 'hole');
  quad([hx0, hy1, z1], [hx0, hy0, z1], [hx0, hy0, z0], [hx0, hy1, z0], 'hole');

  // Outer skin. The walls are split where the hole's bands meet the outer
  // edge, so the rim shares real vertices with the front/back bands. A single
  // long wall quad would leave T-junctions, and every rim edge would then look
  // like an open-mesh boundary to the topological classifier.
  const xBands = [[x0, hx0], [hx0, hx1], [hx1, x1]];
  const yBands = [[y0, hy0], [hy0, hy1], [hy1, y1]];
  for (const [xa, xb] of xBands) {
    quad([xa, y0, z0], [xb, y0, z0], [xb, y0, z1], [xa, y0, z1], 'rim'); // -Y, outward -Y
    quad([xb, y1, z0], [xa, y1, z0], [xa, y1, z1], [xb, y1, z1], 'rim'); // +Y, outward +Y
  }
  for (const [ya, yb] of yBands) {
    quad([x0, yb, z0], [x0, ya, z0], [x0, ya, z1], [x0, yb, z1], 'rim'); // -X, outward -X
    quad([x1, ya, z0], [x1, yb, z0], [x1, yb, z1], [x1, ya, z1], 'rim'); // +X, outward +X
  }

  return prepareMesh(createSolidMesh(positions, triangles), { orient: true });
}

// A long thin bar. Placed behind a blocker it produces a long edge that is
// visible, hidden and visible again along its length - the case that defeats
// whole-edge depth sorting.
export function createBar({ length = 4, width = 0.35, height = 0.3 } = {}) {
  const built = boxTriangles([-length / 2, -width / 2, -height / 2], [length / 2, width / 2, height / 2], 'bar');
  return prepareMesh(createSolidMesh(built.positions, built.triangles), { orient: true });
}
