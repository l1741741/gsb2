// View assembly: projection, view-dependent edge classification and the
// single segment list consumed by both the Canvas preview and SVG export.
// Because both painters read the exact same pixel-space segments, the export
// can never drift from what the preview shows.

import { OrthoCamera } from './camera.js';
import { computeEdgeVisibility } from './visibility.js';

export const EDGE_STYLES = Object.freeze({
  outline: { stroke: '#111111', width: 2.2 },
  crease: { stroke: '#1f3a5f', width: 1.6 },
  smooth: { stroke: '#5b6b7a', width: 1.1 },
  flat: { stroke: '#9aa7b2', width: 0.9 },
});

// Hidden lines: dashed, drawn under the solid lines regardless of edge kind.
export const HIDDEN_STYLE = Object.freeze({
  stroke: '#8a8f96',
  width: 1,
  dash: [7, 5],
});

const FRONT_EPS = 1e-6;

// View-dependent role of an edge with two front-facing adjacent faces.
export function edgeViewRole(edge, faceNormals, basis) {
  if (edge.faces.length !== 2) return 'silhouette'; // boundary / non-manifold
  const facing = edge.faces.map((fi) => faceNormals[fi]);
  const signs = facing.map((n) => n[0] * basis.forward[0] + n[1] * basis.forward[1] + n[2] * basis.forward[2]);
  const front = signs.map((s) => s > FRONT_EPS);
  if (front[0] !== front[1]) return 'silhouette';
  return front[0] ? 'front' : 'back';
}

function projectAll(mesh, camera, viewportWidth, viewportHeight) {
  const projected = new Array(mesh.positions.length / 3);
  for (let i = 0; i < projected.length; i++) {
    const point = [mesh.positions[i * 3], mesh.positions[i * 3 + 1], mesh.positions[i * 3 + 2]];
    projected[i] = camera.projectToViewport(point, viewportWidth, viewportHeight);
  }
  return projected;
}

// options:
//   viewport { width, height }
//   camera: an OrthoCamera (a default one is created from angles if omitted)
//   angles { azimuth, elevation }
//   showKinds: Set of edge kinds to include (flat/smooth can be switched off)
//   suppressedKeys: Set of edge keys hidden interactively
export function computeView(mesh, options = {}) {
  const viewport = options.viewport ?? { width: 900, height: 640 };
  const camera = options.camera ?? new OrthoCamera();
  if (options.angles) camera.setAngles(options.angles.azimuth, options.angles.elevation);
  camera.fit(mesh, viewport.width, viewport.height);

  const showKinds = options.showKinds ?? new Set(['outline', 'crease', 'smooth', 'flat']);
  const suppressed = options.suppressedKeys ?? new Set();

  const projected = projectAll(mesh, camera, viewport.width, viewport.height);

  const includeEdge = (edge) => showKinds.has(edge.kind) && !suppressed.has(edge.key);
  const raw = computeEdgeVisibility(mesh, projected, { includeEdge });

  const edges = raw.map((record) => {
    const role = edgeViewRole(record.edge, mesh.faceNormals, camera.basis);
    const base = EDGE_STYLES[record.kind] ?? EDGE_STYLES.flat;
    const segments = record.segments.map((segment) => ({
      ...segment,
      style: segment.visible ? { ...base, dash: null } : { ...HIDDEN_STYLE },
    }));
    return {
      key: record.edge.key,
      kind: record.kind,
      role,
      segments,
      hasVisible: segments.some((s) => s.visible),
      hasHidden: segments.some((s) => !s.visible),
    };
  });

  // Split the list once so painters can draw hidden dashes underneath.
  const hiddenSegments = [];
  const visibleSegments = [];
  for (const edge of edges) {
    for (const segment of edge.segments) {
      (segment.visible ? visibleSegments : hiddenSegments).push(segment);
    }
  }

  return {
    mesh,
    viewport: { ...viewport },
    camera: { azimuth: camera.azimuth, elevation: camera.elevation },
    basis: camera.basis,
    edges,
    hiddenSegments,
    visibleSegments,
    projected,
  };
}

// Re-split a computed view when the hidden-edge toggle changes without
// changing the camera; keeps the visible geometry bit-identical.
export function filterHiddenSegments(view, showHidden) {
  return {
    visibleSegments: view.visibleSegments,
    hiddenSegments: showHidden ? view.hiddenSegments : [],
  };
}
