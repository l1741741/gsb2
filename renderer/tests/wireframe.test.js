import test from 'node:test';
import assert from 'node:assert/strict';

import { createSolidMesh, prepareMesh, weldMesh, orientMesh, meshBounds, mergeMeshes } from '../src/wireframe/mesh.js';
import { createStepBlock, createDrilledPlate } from '../src/wireframe/solids.js';
import { createCamera, createOrbitCamera, projectPoint, orbitEyeDirection, describeCamera } from '../src/wireframe/camera.js';
import { buildTopology, creaseCosine } from '../src/wireframe/topology.js';
import { buildWireframe, createProjection, isPointOccluded } from '../src/wireframe/visibility.js';
import { layoutWireframe, toSVG, parseSVGLines, measureSegments } from '../src/wireframe/svg.js';
import { generateWireframe } from '../src/wireframe/index.js';
import { parseOBJ, parseSTL, parseJSONMesh, parseMeshFile } from '../src/wireframe/mesh-io.js';

// ---------------------------------------------------------------------------
// fixtures

// A 2x2x2 box split into triangles, built as a triangle soup (each triangle
// owns its vertices) so welding is exercised.
function soupBox(min = [-1, -1, -1], max = [1, 1, 1], group = 'box') {
  const [x0, y0, z0] = min;
  const [x1, y1, z1] = max;
  const v = [
    [x0, y0, z0], [x1, y0, z0], [x1, y1, z0], [x0, y1, z0],
    [x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1],
  ];
  const quads = [
    [0, 3, 2, 1], [4, 5, 6, 7], [0, 1, 5, 4], [2, 3, 7, 6], [1, 2, 6, 5], [3, 0, 4, 7],
  ];
  const positions = [];
  const triangles = [];
  for (const [a, b, c, d] of quads) {
    for (const tri of [[a, b, c], [a, c, d]]) {
      const base = positions.length;
      positions.push([...v[tri[0]]], [...v[tri[1]]], [...v[tri[2]]]);
      triangles.push({ indices: [base, base + 1, base + 2], group });
    }
  }
  return { positions, triangles };
}

// A blocker in front of a long bar: from the front the bar's top and bottom
// edges are visible, hidden, visible along their length.
function barBehindBlocker() {
  const blockA = soupBox([-1, -2, -0.5], [1, 2, 0.5], 'blocker');
  // With the camera looking down -Y and +Z as up, screen x is -world x and
  // screen y is world z. The bar spans the blocker's screen footprint in x but
  // sits behind it in depth (larger y).
  const blockB = soupBox([-3, -3.15, -0.15], [3, -2.85, 0.15], 'bar');
  const scene = prepareMesh(mergeMeshes(blockA, blockB));
  return { scene, front: createCamera({ eye: [0, 20, 0], target: [0, 0, 0], up: [0, 0, 1] }) };
}

// ---------------------------------------------------------------------------
// mesh clean-up

test('welding turns a triangle soup into a connected, closed mesh', () => {
  const raw = soupBox();
  assert.equal(raw.positions.length, 36);
  const welded = weldMesh(raw);
  assert.equal(welded.positions.length, 8, 'the eight box corners should be welded');
  const topology = buildTopology(welded);
  assert.equal(topology.edges.length, 18, 'a triangulated box has 12 box edges + 6 face diagonals');
  const kinds = topology.edges.reduce((acc, edge) => {
    acc[edge.kind] = (acc[edge.kind] ?? 0) + 1;
    return acc;
  }, {});
  assert.equal(kinds.boundary, undefined, 'welding must close the mesh');
  assert.equal(kinds.smooth, 6, 'the six face diagonals are coplanar');
  assert.equal(kinds.crease, 12, 'the twelve box edges are creases');
});

test('orientMesh makes a mesh consistently outward-facing', () => {
  const welded = weldMesh(soupBox());
  const broken = { positions: welded.positions, triangles: welded.triangles.map((t, i) => (
    i % 3 === 0 ? { ...t, indices: [t.indices[0], t.indices[2], t.indices[1]] } : t
  )) };
  const fixed = orientMesh(broken);
  // every interior edge must be traversed in opposite directions by its faces
  const directed = new Map();
  for (const tri of fixed.triangles) {
    for (let k = 0; k < 3; k += 1) {
      const key = `${tri.indices[k]}>${tri.indices[(k + 1) % 3]}`;
      directed.set(key, (directed.get(key) ?? 0) + 1);
    }
  }
  for (const [key, count] of directed) {
    const [a, b] = key.split('>');
    const reverse = directed.get(`${b}>${a}`) ?? 0;
    assert.equal(count, 1, `directed edge ${key} appears once`);
    assert.equal(reverse, 1, `directed edge ${b}>${a} must exist for a consistent orientation`);
  }
});

test('meshBounds reports the expected extents', () => {
  const bounds = meshBounds(createStepBlock({ stepCount: 1, width: 3, depth: 4, rise: 1 }));
  assert.ok(bounds.diagonal > 0);
  assert.equal(bounds.center.length, 3);
});

// ---------------------------------------------------------------------------
// camera / projection

test('orbit direction maps azimuth/elevation to a unit vector', () => {
  const direction = orbitEyeDirection(0, 0);
  assert.ok(Math.abs(direction[0] - 1) < 1e-12);
  assert.ok(Math.abs(direction[1]) < 1e-12);
  assert.ok(Math.abs(direction[2]) < 1e-12);
  const up = orbitEyeDirection(0, 90);
  assert.ok(Math.abs(up[2] - 1) < 1e-12);
});

test('projectPoint returns finite view coordinates or null, never NaN', () => {
  const camera = createOrbitCamera({ azimuthDeg: 30, elevationDeg: 20, distance: 10 });
  for (const point of [[0, 0, 0], [1, 2, 3], [-5, 4, -2]]) {
    const projected = projectPoint(camera, point);
    assert.ok(projected);
    assert.ok(Number.isFinite(projected.x) && Number.isFinite(projected.y) && Number.isFinite(projected.depth));
  }
  assert.equal(projectPoint(camera, [Number.NaN, 0, 0]), null);
  assert.equal(projectPoint(camera, [Infinity, 0, 0]), null);
});

test('a camera looking along its own up axis still yields a valid basis', () => {
  const camera = createCamera({ eye: [0, 0, 10], target: [0, 0, 0], up: [0, 0, 1] });
  assert.ok(camera.basis.right);
  assert.ok(camera.basis.up);
  const projected = projectPoint(camera, [1, 1, 0]);
  assert.ok(Number.isFinite(projected.x) && Number.isFinite(projected.y));
});

test('degenerate camera definitions are rejected', () => {
  assert.throws(() => createCamera({ eye: [0, 0, 0], target: [0, 0, 0] }), /coincide/);
});

// ---------------------------------------------------------------------------
// edge classification

test('crease threshold moves edges between smooth and crease', () => {
  // Two triangles sharing the X axis with a 30° angle between their normals.
  const tent = {
    positions: [[0, 0, 0], [1, 0, 0], [0, 1, 0], [0, Math.cos(Math.PI / 6), Math.sin(Math.PI / 6)]],
    triangles: [{ indices: [0, 1, 2] }, { indices: [0, 1, 3] }],
  };
  const tolerant = buildTopology(tent, { creaseAngleDeg: 45 });
  const strict = buildTopology(tent, { creaseAngleDeg: 20 });
  assert.equal(tolerant.edges[0].kind, 'smooth', 'a 30° fold is below the 45° threshold');
  assert.equal(strict.edges[0].kind, 'crease', 'a 30° fold is above the 20° threshold');
  assert.ok(Math.abs(creaseCosine(60) - 0.5) < 1e-12);
  assert.throws(() => creaseCosine(180), /crease angle/);
});

test('coplanar face diagonals are suppressed unless triangulation is requested', () => {
  const plate = createDrilledPlate();
  const camera = createOrbitCamera({ azimuthDeg: 35, elevationDeg: 25, distance: 30 });
  const without = buildWireframe(buildTopology(plate), camera, { showTriangulation: false });
  const withTri = buildWireframe(buildTopology(plate), camera, { showTriangulation: true });
  const count = (wireframe, kind) => wireframe.segments.filter((s) => s.kind === kind).length;
  assert.equal(count(without, 'triangulation'), 0);
  assert.ok(count(withTri, 'triangulation') > 0, 'requesting triangulation must add coplanar edges');
  assert.ok(count(withTri, 'crease') > 0);
  assert.ok(count(withTri, 'silhouette') > 0);
});

test('silhouette edges are the ones whose two faces disagree about facing', () => {
  const blocked = createStepBlock();
  const camera = createOrbitCamera({ azimuthDeg: 45, elevationDeg: 30, distance: 30 });
  const topology = buildTopology(blocked);
  const wireframe = buildWireframe(topology, camera);
  const direction = [
    camera.eye[0] - camera.target[0],
    camera.eye[1] - camera.target[1],
    camera.eye[2] - camera.target[2],
  ];
  const length = Math.hypot(...direction);
  const unit = direction.map((v) => v / length);
  for (const segment of wireframe.segments) {
    if (segment.kind !== 'silhouette') continue;
    const edge = topology.edges[segment.edge];
    const facing = edge.faces.map((i) => {
      const normal = topology.triangles[i].normal;
      return normal[0] * unit[0] + normal[1] * unit[1] + normal[2] * unit[2];
    });
    assert.equal(facing.length, 2);
    assert.ok(facing[0] * facing[1] < 0, 'silhouette faces must face opposite ways');
  }
  assert.ok(wireframe.segments.some((s) => s.kind === 'silhouette'), 'the fixture must produce silhouettes');
});

test('the stepped block is a watertight staircase, not a ramp', () => {
  const mesh = createStepBlock();
  const topology = buildTopology(mesh);
  assert.equal(topology.edges.filter((edge) => edge.kind === 'boundary' || edge.kind === 'non-manifold').length, 0);
  // Seen from the side (camera on +X, up +Z) screen y is world Z. A three-step
  // staircase has exactly four distinct heights and three vertical risers.
  const { layout } = generateWireframe(mesh, createOrbitCamera({ azimuthDeg: 0, elevationDeg: 0, distance: 20 }));
  const heights = new Set(layout.segments.map((segment) => Math.round(segment.start.y * 100) / 100));
  assert.equal(heights.size, 4, `expected four tread heights, saw ${[...heights].join(',')}`);
  const vertical = layout.segments.filter((segment) => Math.abs(segment.start.x - segment.end.x) < 0.01);
  assert.ok(vertical.length >= 3, 'each riser must project to a vertical line');
});

// ---------------------------------------------------------------------------
// partial occlusion

test('an edge hidden halfway is split, not averaged', () => {
  const { scene, front } = barBehindBlocker();
  const topology = buildTopology(scene);
  const wireframe = buildWireframe(topology, front);
  const barEdges = [...new Set(wireframe.segments.filter((s) => s.groups.includes('bar')).map((s) => s.edge))];
  assert.ok(barEdges.length > 0, 'the bar must contribute edges');
  const splitEdges = barEdges.filter((edge) => {
    const pieces = wireframe.segments.filter((segment) => segment.edge === edge);
    return pieces.length >= 3;
  });
  assert.ok(splitEdges.length > 0, 'a bar edge must be split into several pieces');

  // The bar spans x = -3..3; the blocker spans x = -1..1 and is 1.3 units
  // nearer to the eye. The top and bottom bar edges must be V-H-V.
  const horizontal = barEdges
    .map((edge) => wireframe.segments.filter((segment) => segment.edge === edge))
    .filter((pieces) => pieces.length >= 3
      && Math.abs(pieces[0].start.y - pieces[0].end.y) < 1e-9)
    .sort((a, b) => a[0].start.x - b[0].start.x);
  assert.ok(horizontal.length >= 2, 'the bar top and bottom edges must be split');
  const pattern = horizontal[0].map((segment) => (segment.hidden ? 'H' : 'V')).join('');
  assert.equal(pattern, 'VHV', 'the bar edge must be visible, hidden over the blocker, visible again');
  const hiddenPiece = horizontal[0].find((segment) => segment.hidden);
  assert.ok(hiddenPiece.start.x < 1 + 1e-6 && hiddenPiece.end.x > -1 - 1e-6,
    'the hidden piece must cover the blocker footprint');
  assert.ok(hiddenPiece.t0 > 1e-6 && hiddenPiece.t1 < 1 - 1e-6,
    'the hidden piece is interior to the edge, not an endpoint');
});

test('per-segment visibility agrees with a brute-force depth scan', () => {
  const { scene, front } = barBehindBlocker();
  const topology = buildTopology(scene);
  const projection = createProjection(topology, front);
  const wireframe = buildWireframe(topology, front);
  const bias = Math.max(topology.modelDiagonal * 1e-5, 1e-9);
  const bruteOccluded = (x, y, depth) => {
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
  };
  let checked = 0;
  for (const segment of wireframe.segments) {
    for (let k = 1; k < 10; k += 1) {
      const t = k / 10;
      const x = segment.start.x + (segment.end.x - segment.start.x) * t;
      const y = segment.start.y + (segment.end.y - segment.start.y) * t;
      const depth = segment.start.depth + (segment.end.depth - segment.start.depth) * t;
      assert.equal(isPointOccluded(projection, x, y, depth, bias), bruteOccluded(x, y, depth),
        `segment ${segment.edge} at t=${t} disagrees with brute force`);
      checked += 1;
    }
  }
  assert.ok(checked > 0);
});

test('the drilled plate shows partial occlusion of the hole wall', () => {
  const plate = createDrilledPlate();
  const camera = createOrbitCamera({ azimuthDeg: 35, elevationDeg: 25, distance: 30 });
  const wireframe = buildWireframe(buildTopology(plate), camera);
  const holeSegments = wireframe.segments.filter((segment) => segment.groups.includes('hole'));
  assert.ok(holeSegments.length > 0, 'the hole wall must contribute edges');
  assert.ok(holeSegments.some((segment) => segment.hidden), 'part of the far hole wall is hidden');
  assert.ok(holeSegments.some((segment) => !segment.hidden), 'part of the near hole wall is visible');
});

// ---------------------------------------------------------------------------
// SVG output

test('SVG export matches the preview geometry exactly', () => {
  const plate = createDrilledPlate();
  const camera = createOrbitCamera({ azimuthDeg: 50, elevationDeg: 20, distance: 30 });
  const result = generateWireframe(plate, camera, { width: 800, height: 600 });
  const lines = parseSVGLines(result.svg);
  assert.equal(lines.length, result.layout.segments.length);
  for (let i = 0; i < lines.length; i += 1) {
    const segment = result.layout.segments[i];
    assert.ok(Math.abs(lines[i].x1 - segment.start.x) < 0.01);
    assert.ok(Math.abs(lines[i].y1 - segment.start.y) < 0.01);
    assert.ok(Math.abs(lines[i].x2 - segment.end.x) < 0.01);
    assert.ok(Math.abs(lines[i].y2 - segment.end.y) < 0.01);
    assert.equal(lines[i].hidden, segment.hidden);
    assert.equal(lines[i].kind, segment.kind);
  }
  // The preview consumes layout.segments directly, so checking the layout
  // against the SVG is exactly "preview == export", not a re-derivation.
  for (let i = 0; i < lines.length; i += 1) {
    assert.ok(Math.abs(lines[i].x1 - result.layout.segments[i].start.x) < 0.01);
    assert.ok(Math.abs(lines[i].y1 - result.layout.segments[i].start.y) < 0.01);
  }
});

test('hidden lines are painted under visible lines in both views', () => {
  const plate = createDrilledPlate();
  const camera = createOrbitCamera({ azimuthDeg: 35, elevationDeg: 25, distance: 30 });
  const result = generateWireframe(plate, camera, { showTriangulation: true });
  const hiddenFlags = result.layout.segments.map((segment) => segment.hidden);
  const firstVisible = hiddenFlags.indexOf(false);
  assert.ok(firstVisible > 0, 'there must be hidden lines before the visible ones');
  assert.ok(hiddenFlags.slice(0, firstVisible).every(Boolean), 'hidden lines come first');
  assert.ok(hiddenFlags.slice(firstVisible).every((flag) => !flag), 'visible lines come last');
  // and the SVG follows the same order
  const svgFlags = parseSVGLines(result.svg).map((line) => line.hidden);
  assert.deepEqual(svgFlags, hiddenFlags);
});

test('hiding occlusion removes dashed lines but keeps the view box stable', () => {
  const plate = createDrilledPlate();
  const camera = createOrbitCamera({ azimuthDeg: 35, elevationDeg: 25, distance: 30 });
  const withHidden = generateWireframe(plate, camera, { width: 640, height: 480 });
  const withoutHidden = generateWireframe(plate, camera, { width: 640, height: 480, showHidden: false });
  const visibleWith = parseSVGLines(withHidden.svg).filter((line) => !line.hidden);
  const visibleWithout = parseSVGLines(withoutHidden.svg);
  assert.equal(visibleWithout.length, visibleWith.length);
  assert.equal(visibleWithout.every((line) => !line.hidden), true);
  assert.deepEqual(withHidden.layout.bounds, withoutHidden.layout.bounds,
    'toggling hidden lines must not rescale or recentre the drawing');
  assert.deepEqual(
    visibleWith.map(({ x1, y1, x2, y2, kind }) => ({ x1, y1, x2, y2, kind })),
    visibleWithout.map(({ x1, y1, x2, y2, kind }) => ({ x1, y1, x2, y2, kind })),
  );
});

test('hidden lines are dashed and visible lines are solid', () => {
  const plate = createDrilledPlate();
  const camera = createOrbitCamera({ azimuthDeg: 35, elevationDeg: 25, distance: 30 });
  const { svg } = generateWireframe(plate, camera);
  const hiddenLines = [...svg.matchAll(/<line class="hidden"[^>]*>/g)].map((m) => m[0]);
  assert.ok(hiddenLines.length > 0);
  assert.ok(hiddenLines.every((line) => line.includes('stroke-dasharray="')));
  const visibleLines = [...svg.matchAll(/<line class="visible"[^>]*>/g)].map((m) => m[0]);
  assert.ok(visibleLines.length > 0);
  assert.ok(visibleLines.every((line) => !line.includes('stroke-dasharray')));
});

test('silhouettes, creases and triangulation are visually distinguishable', () => {
  const { svg } = generateWireframe(createStepBlock(), createOrbitCamera({ azimuthDeg: 40, elevationDeg: 25, distance: 30 }), {
    showTriangulation: true,
  });
  const widths = {};
  for (const line of parseSVGLines(svg)) {
    if (line.hidden) continue;
    widths[line.kind] = widths[line.kind] ?? new Set();
    widths[line.kind].add(line.width);
  }
  assert.ok(widths.silhouette && widths.crease && widths.triangulation);
  assert.ok([...widths.silhouette][0] > [...widths.crease][0]);
  assert.ok([...widths.crease][0] > [...widths.triangulation][0]);
});

test('projection degeneracies never produce NaN or Infinity coordinates', () => {
  // Look straight down an axis so many edges project onto a point.
  const cases = [
    createCamera({ eye: [0, 0, 30], target: [0, 0, 0], up: [0, 0, 1] }),
    createCamera({ eye: [30, 0, 0], target: [0, 0, 0], up: [0, 0, 1] }),
    createOrbitCamera({ azimuthDeg: 0, elevationDeg: 90, distance: 30 }),
  ];
  for (const camera of cases) {
    const { svg, layout } = generateWireframe(createStepBlock(), camera, { showTriangulation: true });
    assert.ok(!/NaN|Infinity/.test(svg), 'SVG must not contain non-finite numbers');
    for (const segment of layout.segments) {
      assert.ok(Number.isFinite(segment.start.x) && Number.isFinite(segment.start.y));
      assert.ok(Number.isFinite(segment.end.x) && Number.isFinite(segment.end.y));
    }
    const parsed = parseSVGLines(svg);
    assert.ok(parsed.length > 0);
    for (const line of parsed) {
      assert.ok([line.x1, line.y1, line.x2, line.y2].every(Number.isFinite));
    }
  }
});

test('layoutWireframe drops zero-length and non-finite segments', () => {
  const layout = layoutWireframe([
    { kind: 'crease', hidden: false, start: { x: 0, y: 0 }, end: { x: 1, y: 0 } },
    { kind: 'crease', hidden: false, start: { x: 0, y: 0 }, end: { x: 0, y: 0 } },
    { kind: 'crease', hidden: false, start: { x: Number.NaN, y: 0 }, end: { x: 1, y: 1 } },
    { kind: 'crease', hidden: true, start: { x: 0, y: 1 }, end: { x: 1, y: 1 } },
  ], { width: 100, height: 100 });
  assert.equal(layout.segments.length, 2);
  assert.equal(layout.dropped, 2);
  // The unit square is scaled to fill the 100x100 canvas minus 24px padding
  // on each side, then shrunk by the 6% margin: 52 / 1.06 ≈ 49.06.
  assert.ok(Math.abs(measureSegments(layout.segments).width - (52 / 1.06)) < 0.01);
});

test('an empty drawing still produces a valid SVG shell', () => {
  const svg = toSVG(layoutWireframe([]));
  assert.ok(svg.startsWith('<?xml'));
  assert.ok(svg.includes('<svg'));
  assert.equal(parseSVGLines(svg).length, 0);
  assert.ok(!/NaN/.test(svg));
});

// ---------------------------------------------------------------------------
// determinism

function segmentSignature(result) {
  return result.layout.segments.map((s) => [
    s.kind, s.hidden, s.edge, s.t0.toFixed(9), s.t1.toFixed(9),
    s.start.x, s.start.y, s.end.x, s.end.y,
  ].join(','));
}

test('two runs with the same view produce identical output', () => {
  const plate = createDrilledPlate();
  const cameraA = createOrbitCamera({ azimuthDeg: 35, elevationDeg: 25, distance: 40 });
  const cameraB = createOrbitCamera({ azimuthDeg: 35, elevationDeg: 25, distance: 40 });
  const first = generateWireframe(plate, cameraA, { showTriangulation: true });
  const second = generateWireframe(plate, cameraB, { showTriangulation: true });
  assert.deepEqual(segmentSignature(first), segmentSignature(second));
  assert.equal(first.svg, second.svg);
});

test('generating does not mutate the source mesh', () => {
  const plate = createDrilledPlate();
  const before = JSON.stringify(plate);
  generateWireframe(plate, createOrbitCamera({ azimuthDeg: 10, elevationDeg: 10, distance: 20 }), { showTriangulation: true });
  assert.equal(JSON.stringify(plate), before);
});

// ---------------------------------------------------------------------------
// importers

test('OBJ import handles polygons, negative indices and groups', () => {
  const obj = [
    'v 0 0 0', 'v 1 0 0', 'v 1 1 0', 'v 0 1 0', 'v 0 0 1', 'v 1 0 1', 'v 1 1 1', 'v 0 1 1',
    'g box',
    'f 1 2 3 4', 'f 5 8 7 6', 'f 1 5 6 2', 'f 2 6 7 3', 'f 3 7 8 4', 'f 5 1 4 8',
    'f -8 -5 -4',
  ].join('\n');
  const mesh = parseOBJ(obj);
  assert.equal(mesh.positions.length, 8);
  assert.ok(mesh.triangles.length >= 12);
  assert.ok(mesh.triangles.every((t) => t.group === 'box'));
});

test('ASCII and binary STL import produce the same triangle count', () => {
  const ascii = [
    'solid box',
    'facet normal 0 0 1', 'outer loop',
    'vertex 0 0 0', 'vertex 1 0 0', 'vertex 0 1 0',
    'endloop', 'endfacet',
    'facet normal 0 0 1', 'outer loop',
    'vertex 1 0 0', 'vertex 1 1 0', 'vertex 0 1 0',
    'endloop', 'endfacet',
    'endsolid box',
  ].join('\n');
  const asciiMesh = parseSTL(ascii);
  assert.equal(asciiMesh.triangles.length, 2);

  const buffer = new ArrayBuffer(84 + 50 * 2);
  const view = new DataView(buffer);
  view.setUint32(80, 2, true);
  const coords = [
    [0, 0, 0], [1, 0, 0], [0, 1, 0],
    [1, 0, 0], [1, 1, 0], [0, 1, 0],
  ];
  for (let i = 0; i < coords.length; i += 1) {
    const [x, y, z] = coords[i];
    const facet = Math.floor(i / 3);
    const base = 84 + facet * 50 + 12 + (i % 3) * 12;
    view.setFloat32(base, x, true);
    view.setFloat32(base + 4, y, true);
    view.setFloat32(base + 8, z, true);
  }
  const binaryMesh = parseSTL(buffer);
  assert.equal(binaryMesh.triangles.length, 2);
  assert.deepEqual(binaryMesh.positions, asciiMesh.positions);
});

test('JSON mesh import accepts both index and object triangles', () => {
  const plain = parseJSONMesh('{"positions":[[0,0,0],[1,0,0],[0,1,0]],"triangles":[[0,1,2]]}');
  assert.equal(plain.triangles.length, 1);
  const grouped = parseJSONMesh({
    positions: [[0, 0, 0], [1, 0, 0], [0, 1, 0]],
    triangles: [{ indices: [0, 1, 2], group: 'part-a' }],
  });
  assert.equal(grouped.triangles[0].group, 'part-a');
  assert.throws(() => parseJSONMesh('{"positions":[]}'), /positions/);
});

test('parseMeshFile dispatches by extension and content', () => {
  const json = '{"positions":[[0,0,0],[1,0,0],[0,1,0]],"triangles":[[0,1,2]]}';
  assert.equal(parseMeshFile('part.json', json).triangles.length, 1);
  const obj = 'v 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3\n';
  assert.equal(parseMeshFile('part.obj', obj).triangles.length, 1);
  assert.equal(parseMeshFile('mystery', obj).triangles.length, 1);
  assert.throws(() => parseMeshFile('part.gltf', 'x'), /unsupported/);
});

// ---------------------------------------------------------------------------
// validation

test('invalid options fail loudly instead of producing garbage output', () => {
  const plate = createDrilledPlate();
  const camera = createOrbitCamera({ azimuthDeg: 0, elevationDeg: 0, distance: 10 });
  assert.throws(() => generateWireframe(null, camera), /mesh/);
  assert.throws(() => generateWireframe(plate, null), /camera/);
  assert.throws(() => generateWireframe(plate, camera, { creaseAngleDeg: 200 }), /crease angle/);
  assert.throws(() => layoutWireframe([], { width: 0 }), /width/);
  assert.throws(() => createDrilledPlate({ hole: 10 }), /hole/);
  assert.throws(() => createSolidMesh([[0, 0, 0], [1, 0, 0], [0, 1, 0]], [[0, 1, 9]]), /vertex/);
});

test('describeCamera round-trips the orbit angles', () => {
  const camera = createOrbitCamera({ azimuthDeg: 125, elevationDeg: -20, distance: 12 });
  const described = describeCamera(camera);
  assert.ok(Math.abs(described.azimuthDeg - 125) < 1e-6);
  assert.ok(Math.abs(described.elevationDeg - (-20)) < 1e-6);
});
