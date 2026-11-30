import test from 'node:test';
import assert from 'node:assert/strict';
import { buildMeshFromPolygons, classifyEdges, edgeKey, weldPositions } from '../src/mesh.js';
import { buildBox, buildHoledBlock, buildSteppedBlock, earClip, extrudePolygon, triangulateWithHoles } from '../src/models.js';
import { parseOBJ } from '../src/obj.js';
import { OrthoCamera, makeViewBasis } from '../src/camera.js';
import { computeView } from '../src/view.js';
import { buildSVG, paintCanvas } from '../src/painters.js';
import { runSelfTest } from '../src/selftest.js';

const VIEWPORT = { width: 900, height: 640 };
const ALL_KINDS = new Set(['outline', 'crease', 'smooth', 'flat']);
const Q3 = (az = -Math.PI / 4, el = Math.PI / 6) => ({ azimuth: az, elevation: el });

test('all built-in acceptance self-checks pass', () => {
  const report = runSelfTest();
  for (const result of report.results) {
    assert.ok(result.ok, `${result.name}: ${result.detail}`);
  }
  assert.equal(report.failed, 0);
});

test('ear clipping triangulates the L profile without interior overlap', () => {
  const l = [
    [0, 0], [4, 0], [4, 1], [1, 1], [1, 3], [0, 3],
  ];
  const tris = earClip(l);
  assert.equal(tris.length, l.length - 2);
  // Polygon area 7; the triangle areas must sum to the same value.
  const triArea = (t) => {
    const pts = t.map((i) => l[i]);
    return Math.abs(
      (pts[1][0] - pts[0][0]) * (pts[2][1] - pts[0][1]) -
      (pts[2][0] - pts[0][0]) * (pts[1][1] - pts[0][1]),
    ) / 2;
  };
  // L polygon area: 4x1 base bar plus 1x2 upper column = 6.
  const total = tris.reduce((sum, t) => sum + triArea(t), 0);
  assert.ok(Math.abs(total - 6) < 1e-9);
});

test('extruded step block is a watertight oriented mesh with coplanar flat edges', () => {
  const mesh = buildSteppedBlock();
  const nonManifold = mesh.edges.filter((e) => e.faces.length !== 2);
  assert.equal(nonManifold.length, 0);
  assert.ok(mesh.edges.some((e) => e.kind === 'flat'));
  assert.ok(mesh.edges.some((e) => e.kind === 'crease'));
  // Every valid face normal is unit length.
  for (const n of mesh.faceNormals) {
    const len = Math.hypot(n[0], n[1], n[2]);
    assert.ok(Math.abs(len - 1) < 1e-6);
  }
});

test('holed block is watertight with zero degenerate faces and correct cap area', () => {
  const mesh = buildHoledBlock();
  assert.equal(mesh.edges.filter((e) => e.faces.length !== 2).length, 0);
  assert.equal([...mesh.validFace].filter((v) => !v).length, 0);
  // 24-sided hole approximates a circle of radius 0.8 inside a 4x3 plate.
  const ring = [];
  for (let i = 0; i < 24; i++) {
    const angle = (2 * Math.PI * i) / 24;
    ring.push([2 + 0.8 * Math.cos(angle), 1.5 + 0.8 * Math.sin(angle)]);
  }
  const { contour, triangles } = triangulateWithHoles([[0, 0], [4, 0], [4, 3], [0, 3]], [ring]);
  const triArea = (t) => {
    const p = t.map((i) => contour[i]);
    return Math.abs(
      (p[1][0] - p[0][0]) * (p[2][1] - p[0][1]) -
      (p[2][0] - p[0][0]) * (p[1][1] - p[0][1]),
    ) / 2;
  };
  assert.equal(triangles.filter((t) => triArea(t) < 1e-12).length, 0);
  const polygonHoleArea = (ring.length / 2) * 0.8 * 0.8 * Math.sin((2 * Math.PI) / ring.length);
  const expected = 12 - polygonHoleArea;
  assert.ok(Math.abs(triangles.reduce((s, t) => s + triArea(t), 0) - expected) < 1e-9);
});

test('crease threshold reclassification changes only the smooth/crease boundary', () => {
  const mesh = buildHoledBlock();
  const defaultCrease = mesh.edges.filter((e) => e.kind === 'crease').length;
  classifyEdges(mesh, Math.PI / 2); // everything below 180deg becomes a crease
  const allCrease = mesh.edges.filter((e) => e.kind === 'crease' || e.kind === 'outline').length;
  assert.ok(allCrease >= defaultCrease);
  classifyEdges(mesh, 0); // only coplanar edges stay flat; rest are creases
  assert.ok(mesh.edges.every((e) => e.kind === 'flat' || e.kind === 'crease' || e.kind === 'outline'));
});

test('vertex welding merges coincident points and keeps distinct ones', () => {
  const raw = [0, 0, 0, 1, 0, 0, 1.0000000001, 0, 0, 0, 0, 0];
  const { positions, indices } = weldPositions(raw);
  assert.equal(positions.length / 3, 2);
  assert.deepEqual(indices, [0, 1, 1, 0]);
  assert.equal(edgeKey(2, 10), edgeKey(10, 2));
});

test('partial occlusion: one edge yields both a solid and a dashed segment', () => {
  const mesh = buildSteppedBlock();
  const view = computeView(mesh, { viewport: VIEWPORT, angles: Q3(-0.75, 0.45), showKinds: ALL_KINDS });
  const partial = view.edges.filter((e) => e.hasVisible && e.hasHidden);
  assert.ok(partial.length >= 1, 'expected at least one split edge');
  for (const edge of partial) {
    // The hidden and visible portions share the split parameterization, so
    // their pixel endpoints must meet rather than overlap.
    const hidden = edge.segments.filter((s) => !s.visible);
    const visible = edge.segments.filter((s) => s.visible);
    assert.ok(hidden.length >= 1 && visible.length >= 1);
    const meets = hidden.some((h) =>
      visible.some((v) =>
        Math.hypot(h.x0 - v.x1, h.y0 - v.y1) < 1e-6 ||
        Math.hypot(h.x1 - v.x0, h.y1 - v.y0) < 1e-6),
    );
    assert.ok(meets, 'split segments must join at the cut point');
  }
});

test('occlusion is per-segment, not whole-edge average depth', () => {
  // Two stacked boxes: an edge of the far box crosses behind the near one.
  // A whole-edge average depth test would mislabel the protruding parts.
  const positions = [];
  const polys = [];
  const addBox = (ox, oy, oz, sx, sy, sz) => {
    const base = positions.length / 3;
    const v = [
      [ox, oy, oz], [ox + sx, oy, oz], [ox + sx, oy + sy, oz], [ox, oy + sy, oz],
      [ox, oy, oz + sz], [ox + sx, oy, oz + sz], [ox + sx, oy + sy, oz + sz], [ox, oy + sy, oz + sz],
    ];
    positions.push(...v.flat());
    const f = (list) => list.map((i) => base + i);
    polys.push(
      f([0, 3, 2]), f([0, 2, 1]),       // bottom
      f([4, 5, 6]), f([4, 6, 7]),       // top
      f([0, 1, 5]), f([0, 5, 4]),       // front
      f([2, 3, 7]), f([2, 7, 6]),       // back
      f([1, 2, 6]), f([1, 6, 5]),       // right
      f([3, 0, 4]), f([3, 4, 7]),       // left
    );
  };
  addBox(0, 0, 0, 4, 1, 1);       // long low box
  addBox(1.2, -0.2, 1.0, 1.2, 1.4, 1.2); // blocker hovering over its middle
  const mesh = buildMeshFromPolygons(positions, polys);
  const view = computeView(mesh, {
    viewport: VIEWPORT,
    angles: { azimuth: -Math.PI / 2, elevation: 0.2 },
    showKinds: ALL_KINDS,
  });
  const partial = view.edges.filter((e) => e.hasVisible && e.hasHidden);
  assert.ok(partial.length >= 1);
  // The split edge must keep visible portions on both parameter sides.
  const splitWithTwoSolidEnds = partial.some((e) => {
    const vis = e.segments.filter((s) => s.visible);
    const hid = e.segments.filter((s) => !s.visible);
    return vis.length >= 2 && hid.length >= 1;
  });
  assert.ok(splitWithTwoSolidEnds, 'edge should stay visible where it protrudes beyond the blocker');
});

test('middle of an edge is hidden while both ends stay visible (VHV split)', () => {
  // Two plates stacked along z: a short front plate covers only the middle
  // of a taller rear plate. A whole-edge average depth would get this wrong.
  const positions = [];
  const polys = [];
  const plate = (cx, cy, cz, w, h, t) => {
    const base = positions.length / 3;
    const v = [
      [cx - w / 2, cy - h / 2, cz - t / 2], [cx + w / 2, cy - h / 2, cz - t / 2],
      [cx + w / 2, cy + h / 2, cz - t / 2], [cx - w / 2, cy + h / 2, cz - t / 2],
      [cx - w / 2, cy - h / 2, cz + t / 2], [cx + w / 2, cy - h / 2, cz + t / 2],
      [cx + w / 2, cy + h / 2, cz + t / 2], [cx - w / 2, cy + h / 2, cz + t / 2],
    ];
    positions.push(...v.flat());
    const f = (list) => list.map((i) => base + i);
    polys.push(
      f([0, 3, 2]), f([0, 2, 1]), f([4, 5, 6]), f([4, 6, 7]),
      f([0, 1, 5]), f([0, 5, 4]), f([2, 3, 7]), f([2, 7, 6]),
      f([1, 2, 6]), f([1, 6, 5]), f([3, 0, 4]), f([3, 4, 7]),
    );
  };
  plate(0, 0, 0, 2, 4, 0.4);
  plate(0, 0, 1, 2, 1.6, 0.4);
  const mesh = buildMeshFromPolygons(positions, polys);
  const view = computeView(mesh, {
    viewport: { width: 600, height: 600 },
    angles: { azimuth: 0, elevation: 1.4 },
    showKinds: ALL_KINDS,
  });
  const partial = view.edges.filter((e) => e.hasVisible && e.hasHidden);
  assert.ok(partial.length >= 1);
  const vhv = partial.some((edge) => {
    const ordered = [...edge.segments].sort((a, b) => (a.y0 - b.y0) || (a.x0 - b.x0));
    return ordered.length >= 3 &&
      ordered[0].visible &&
      ordered.some((s) => !s.visible) &&
      ordered[ordered.length - 1].visible;
  });
  assert.ok(vhv, 'expected a visible-hidden-visible segment pattern');
});

test('hidden toggle only removes hidden segments; visible geometry is untouched', () => {
  const mesh = buildHoledBlock();
  const view = computeView(mesh, { viewport: VIEWPORT, angles: Q3(-0.8, 0.4), showKinds: ALL_KINDS });
  assert.ok(view.hiddenSegments.length > 0);
  const svgWith = buildSVG(view, { showHidden: true });
  const svgWithout = buildSVG(view, { showHidden: false });
  assert.ok(svgWith.includes('stroke-dasharray'));
  assert.ok(!svgWithout.includes('stroke-dasharray'));
  assert.ok(svgWithout.includes('<g id="visible-edges">'));
  // Visible lines appear identically in both exports.
  for (const segment of view.visibleSegments) {
    assert.ok(svgWithout.includes(`x1="${Math.round(segment.x0 * 10000) / 10000}"`));
  }
  assert.ok(svgWith.length > svgWithout.length);
});

test('degenerate edge-on projection emits no zero-length or non-finite segments', () => {
  const mesh = buildBox(2, 2, 2);
  const view = computeView(mesh, {
    viewport: VIEWPORT,
    angles: { azimuth: 0, elevation: 0 },
    showKinds: ALL_KINDS,
  });
  for (const edge of view.edges) {
    for (const s of edge.segments) {
      assert.ok([s.x0, s.y0, s.x1, s.y1].every(Number.isFinite));
      assert.ok(Math.hypot(s.x1 - s.x0, s.y1 - s.y0) >= 1e-7);
    }
  }
  assert.ok(!/NaN|Infinity/.test(buildSVG(view)));
});

test('same view computed twice is bit-identical', () => {
  const mesh = buildSteppedBlock();
  const a = computeView(mesh, { viewport: VIEWPORT, angles: Q3(1.1, 0.5), showKinds: ALL_KINDS });
  const b = computeView(mesh, { viewport: VIEWPORT, angles: Q3(1.1, 0.5), showKinds: ALL_KINDS });
  assert.equal(JSON.stringify(a.edges), JSON.stringify(b.edges));
  assert.equal(buildSVG(a), buildSVG(b));
});

test('view basis is orthonormal and faces the requested direction', () => {
  const basis = makeViewBasis(0.6, 0.3);
  const close = (x, y) => Math.abs(x - y) < 1e-12;
  for (const axis of [basis.right, basis.up, basis.forward]) {
    assert.ok(close(Math.hypot(...axis), 1));
  }
  assert.ok(close(basis.right[0] * basis.up[0] + basis.right[1] * basis.up[1] + basis.right[2] * basis.up[2], 0));
});

test('flat edges can be hidden while outlines and creases remain', () => {
  const mesh = buildSteppedBlock();
  const angles = Q3();
  const full = computeView(mesh, { viewport: VIEWPORT, angles, showKinds: ALL_KINDS });
  const noFlat = computeView(mesh, {
    viewport: VIEWPORT,
    angles,
    showKinds: new Set(['outline', 'crease', 'smooth']),
  });
  assert.ok(full.edges.some((e) => e.kind === 'flat'));
  assert.ok(!noFlat.edges.some((e) => e.kind === 'flat'));
  const creaseCount = (v) => v.edges.filter((e) => e.kind === 'crease').length;
  assert.equal(creaseCount(full), creaseCount(noFlat));
});

test('suppressed edge keys remove one edge without touching neighbors', () => {
  const mesh = buildHoledBlock();
  const angles = Q3();
  const full = computeView(mesh, { viewport: VIEWPORT, angles, showKinds: ALL_KINDS });
  const target = full.edges.find((e) => e.segments.length > 0);
  const trimmed = computeView(mesh, {
    viewport: VIEWPORT,
    angles,
    showKinds: ALL_KINDS,
    suppressedKeys: new Set([target.key]),
  });
  assert.ok(!trimmed.edges.some((e) => e.key === target.key));
  assert.equal(trimmed.edges.length, full.edges.length - 1);
});

test('OBJ parser handles v//vn forms, relative indices and rejects bad input', () => {
  const obj = [
    'v 0 0 0', 'v 1 0 0', 'v 1 1 0', 'v 0 1 0',
    'f 1//1 2//2 3//3',
    'f -3 -2 -1',
  ].join('\n');
  const parsed = parseOBJ(obj);
  assert.deepEqual(parsed.polygons[0], [0, 1, 2]);
  // Relative indices count back from the current vertex total (4 vertices).
  assert.deepEqual(parsed.polygons[1], [1, 2, 3]);
  assert.throws(() => parseOBJ(''), /empty/);
  assert.throws(() => parseOBJ('v 0 0\nf 1 2 3'), /numeric/);
  assert.throws(() => parseOBJ('v 0 0 0\nf 1 2 0'), /invalid/);
});

test('canvas painter issues solid and dashed stroke groups through the same segments', () => {
  const calls = [];
  const ctx = {
    save() { calls.push('save'); },
    restore() { calls.push('restore'); },
    fillRect() {},
    beginPath() {},
    moveTo() {},
    lineTo() {},
    stroke() { calls.push(`stroke:${this.strokeStyle}:dash=${this.setLineDashValue.join(',')}`); },
    setLineDash(value) { this.setLineDashValue = value; },
    fillStyle: '', strokeStyle: '', lineWidth: 1, lineCap: '', lineJoin: '',
  };
  const mesh = buildHoledBlock();
  const view = computeView(mesh, { viewport: VIEWPORT, angles: Q3(-0.7, 0.35), showKinds: ALL_KINDS });
  paintCanvas(ctx, view);
  const dashed = calls.filter((c) => c.includes('7,5'));
  const solid = calls.filter((c) => c.endsWith('dash='));
  assert.equal(dashed.length, view.hiddenSegments.length);
  assert.equal(solid.length, view.visibleSegments.length);
});

test('camera fit keeps the projection inside the viewport with padding', () => {
  const mesh = buildSteppedBlock();
  const camera = new OrthoCamera(0.9, 0.2);
  camera.fit(mesh, VIEWPORT.width, VIEWPORT.height, 40);
  const view = computeView(mesh, { camera, viewport: VIEWPORT, showKinds: ALL_KINDS });
  for (const s of [...view.visibleSegments, ...view.hiddenSegments]) {
    for (const [x, y] of [[s.x0, s.y0], [s.x1, s.y1]]) {
      assert.ok(x >= 39 && x <= VIEWPORT.width - 39);
      assert.ok(y >= 39 && y <= VIEWPORT.height - 39);
    }
  }
});
