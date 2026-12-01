// Numerical cross-check of the analytic visibility solver: sample each edge
// densely, classify by brute force, and report any disagreement with the
// analytic piece list.
import { createStepBlock, createDrilledPlate, createBar } from '../src/wireframe/solids.js';
import { mergeMeshes } from '../src/wireframe/mesh.js';
import { createOrbitCamera } from '../src/wireframe/camera.js';
import { buildTopology } from '../src/wireframe/topology.js';
import { createProjection, isPointOccluded, buildWireframe } from '../src/wireframe/visibility.js';
import { projectPoint } from '../src/wireframe/camera.js';

function bruteOccluded(projection, x, y, depth, bias) {
  // independent of the grid: scan every projected triangle
  for (const tri of projection.triangles) {
    const { a, b, c, area } = tri;
    const wa = ((b.x - x) * (c.y - y) - (c.x - x) * (b.y - y)) / area;
    const wb = ((c.x - x) * (a.y - y) - (a.x - x) * (c.y - y)) / area;
    const wc = 1 - wa - wb;
    if (wa < -1e-7 || wb < -1e-7 || wc < -1e-7) continue;
    const z = wa * tri.depths[0] + wb * tri.depths[1] + wc * tri.depths[2];
    if (z < depth - bias) return true;
  }
  return false;
}

function check(label, mesh, cam) {
  const topo = buildTopology(mesh);
  const wf = buildWireframe(topo, cam, { showTriangulation: false });
  const proj = createProjection(topo, cam);
  const bias = Math.max(topo.modelDiagonal * 1e-5, 1e-9);
  let mismatches = 0;
  let checks = 0;
  for (const segment of wf.segments) {
    for (let k = 1; k < 20; k += 1) {
      const t = k / 20;
      const x = segment.start.x + (segment.end.x - segment.start.x) * t;
      const y = segment.start.y + (segment.end.y - segment.start.y) * t;
      const z = segment.start.depth + (segment.end.depth - segment.start.depth) * t;
      const expected = bruteOccluded(proj, x, y, z, bias);
      checks += 1;
      if (expected !== segment.hidden) mismatches += 1;
    }
  }
  console.log(label, 'segments', wf.segments.length, 'checks', checks, 'mismatches', mismatches, wf.stats);
}

const block = createStepBlock();
const plate = createDrilledPlate();
const blocker = createStepBlock({ stepCount: 1, width: 2, depth: 4, rise: 1 });
const blk = { positions: blocker.positions.map(([x, y, z]) => [x, y, z - 0.5]), triangles: blocker.triangles };
const bar = createBar({ length: 6 });
const barBack = { positions: bar.positions.map(([x, y, z]) => [x, y, z - 2]), triangles: bar.triangles };
const scene = mergeMeshes(blk, barBack);

for (const [az, el] of [[35, 25], [90, 0], [0, 0], [150, 20], [-60, 40]]) {
  check(`step az${az} el${el}`, block, createOrbitCamera({ azimuthDeg: az, elevationDeg: el, distance: 40 }));
  check(`plate az${az} el${el}`, plate, createOrbitCamera({ azimuthDeg: az, elevationDeg: el, distance: 40 }));
}
check('bar scene front', scene, createOrbitCamera({ azimuthDeg: 90, elevationDeg: 0, distance: 40 }));
