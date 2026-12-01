// One-call pipeline used by the demo, the CLI and the tests:
//   mesh (triangle soup or clean) + camera -> classified, split 2D segments + SVG.

import { buildTopology, DEFAULT_CREASE_ANGLE_DEG } from './topology.js';
import { buildWireframe } from './visibility.js';
import { layoutWireframe, toSVG } from './svg.js';
import { MeshError, prepareMesh } from './mesh.js';

export { MeshError };
export { DEFAULT_CREASE_ANGLE_DEG };
export { createCamera, createOrbitCamera, describeCamera, eyeDirection, projectPoint } from './camera.js';
export { prepareMesh, mergeMeshes, meshBounds, createMesh } from './mesh.js';
export { createStepBlock, createDrilledPlate, createBar } from './solids.js';

export const DEFAULTS = Object.freeze({
  creaseAngleDeg: DEFAULT_CREASE_ANGLE_DEG,
  showTriangulation: false,
  showHidden: true,
  width: 720,
  height: 540,
  padding: 36,
});

// `mesh` may be an already prepared mesh or a raw triangle soup. `prepare`
// welds duplicated vertices and repairs winding for imported data; the sample
// solids are already prepared.
export function generateWireframe(mesh, camera, {
  creaseAngleDeg = DEFAULTS.creaseAngleDeg,
  showTriangulation = DEFAULTS.showTriangulation,
  showHidden = DEFAULTS.showHidden,
  width = DEFAULTS.width,
  height = DEFAULTS.height,
  padding = DEFAULTS.padding,
  prepare = false,
  style,
  hiddenBias,
} = {}) {
  if (!camera || !camera.basis) throw new MeshError('generateWireframe needs a camera');
  const source = prepare ? prepareMesh(mesh, { centre: false }) : mesh;
  const topology = buildTopology(source, { creaseAngleDeg });
  const wireframe = buildWireframe(topology, camera, { showTriangulation, hiddenBias });
  const layout = layoutWireframe(wireframe.segments, { width, height, padding, style });
  const svg = toSVG(layout, { showHidden });
  return {
    topology,
    wireframe,
    layout,
    svg,
    stats: {
      ...wireframe.stats,
      visibleSegments: layout.segments.filter((s) => !s.hidden).length,
      hiddenSegments: layout.segments.filter((s) => s.hidden).length,
    },
  };
}

export function generateSVG(mesh, camera, options = {}) {
  return generateWireframe(mesh, camera, options).svg;
}
