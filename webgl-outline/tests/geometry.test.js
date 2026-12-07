import test from 'node:test';
import assert from 'node:assert/strict';
import {
  mat4Identity, mat4Multiply, mat4Perspective, mat4LookAt,
  mat4Translate, transformPoint, vec3Normalize, vec3Cross, averagePoints,
} from '../src/math.js';
import {
  buildBox, buildCylinder, buildLPrism, buildExtrudedPolygon,
  extractFeatureEdges, buildEdgeGeometry,
} from '../src/geometry.js';
import { triangulatePolygon, polygonArea } from '../src/polygon.js';
import { parseColor, rgbToCss, tintColor, normalizeColor } from '../src/color.js';
import { OrbitCamera } from '../src/camera.js';
import { buildScenario, SCENARIOS } from '../src/scenario.js';

test('matrix identity and translation move points as expected', () => {
  const identity = mat4Identity();
  assert.deepEqual(transformPoint(identity, [1, 2, 3]), [1, 2, 3]);
  const translated = mat4Translate(4, -5, 6);
  assert.deepEqual(transformPoint(translated, [1, 2, 3]), [5, -3, 9]);
});

test('matrix multiply matches an explicit row-column sum', () => {
  const a = mat4Translate(1, 2, 3);
  const b = mat4Translate(10, 20, 30);
  const product = mat4Multiply(a, b);
  assert.deepEqual(transformPoint(product, [0, 0, 0]), [11, 22, 33]);
});

test('perspective projection maps the view center onto the negative z axis', () => {
  const view = mat4LookAt([0, 0, 5], [0, 0, 0], [0, 1, 0]);
  const projection = mat4Perspective(Math.PI / 2, 1, 0.1, 100);
  const clip = mat4Multiply(projection, view);
  const point = transformPoint(clip, [0, 0, 0]);
  assert.ok(Math.abs(point[0]) < 1e-6);
  assert.ok(Math.abs(point[1]) < 1e-6);
  // WebGL NDC depth: -1 at the near plane, +1 at the far plane.
  assert.ok(point[2] > 0 && point[2] < 1);
});

test('cross product and normalization keep right-handed orientation', () => {
  const cross = vec3Cross([1, 0, 0], [0, 1, 0]);
  assert.deepEqual(cross, [0, 0, 1]);
  const normalized = vec3Normalize([0, 0, 5]);
  assert.deepEqual(normalized, [0, 0, 1]);
});

test('averagePoints divides by the number of points', () => {
  assert.deepEqual(averagePoints([[0, 0, 0], [2, 4, 6]]), [1, 2, 3]);
});

test('box has twelve feature edges and no triangulation edges', () => {
  const mesh = buildBox(2, 2, 2);
  assert.equal(mesh.edges.length, 12);
  for (const [a, b] of mesh.edges) {
    assert.notEqual(a, b);
    assert.ok(a < 8 && b < 8);
  }
});

test('cylinder keeps only the two rim loops, no cap fan spokes or side seams', () => {
  const segments = 12;
  const mesh = buildCylinder(1, 2, segments);
  // Two rims, `segments` edges each.
  assert.equal(mesh.edges.length, segments * 2);
  const involved = new Set(mesh.edges.flat());
  // Center vertices never belong to a feature edge.
  assert.ok(!involved.has(segments * 2));
  assert.ok(!involved.has(segments * 2 + 1));});

test('L prism keeps only profile/silhouette edges and drops ear diagonals', () => {
  const mesh = buildLPrism(3, 4, 1, 2);
  // Six top rim edges, six bottom rim edges and six vertical corners. Ear
  // diagonals and side-quad diagonals are coplanar triangulation edges.
  assert.equal(mesh.edges.length, 18);
});

test('crease threshold lets coplanar diagonals disappear but keeps right angles', () => {
  // Two coplanar triangles sharing edge 1-2: the diagonal is dropped while the
  // quad's four boundary edges survive.
  const positions = new Float32Array([
    0, 0, 0, 1, 0, 0, 0, 1, 0, 1, 1, 0,
  ]);
  const indices = Uint32Array.from([0, 1, 2, 1, 3, 2]);
  const flat = extractFeatureEdges(positions, indices, 35);
  assert.ok(!flat.some(([a, b]) => a === 1 && b === 2));
  assert.equal(flat.length, 4);

  // Folded at 90 degrees around the same shared edge -> it becomes a crease.
  const folded = new Float32Array([
    0, 0, 0, 1, 0, 0, 0, 1, 0, 1, 0, 1,
  ]);
  const creases = extractFeatureEdges(folded, indices, 35);
  assert.ok(creases.some(([a, b]) => a === 1 && b === 2));
});

test('edge geometry emits one quad (4 vertices, 6 indices) per feature edge', () => {
  const mesh = buildBox(1, 1, 1);
  const geometry = buildEdgeGeometry(mesh);
  assert.equal(geometry.vertices.length / geometry.stride, mesh.edges.length * 4);
  assert.equal(geometry.indices.length, mesh.edges.length * 6);
  // Side signs alternate around the strip.
  assert.equal(geometry.vertices[6], -1);
  assert.equal(geometry.vertices[geometry.stride + 6], 1);
});

test('ear clipping triangulates the L profile without dropping vertices', () => {
  const profile = [[0, 0], [3, 0], [3, 1], [1, 1], [1, 4], [0, 4]];
  const triangles = triangulatePolygon(profile);
  assert.equal(triangles.length, profile.length - 2);
  const coveredArea = triangles.reduce((sum, [a, b, c]) => {
    return sum + Math.abs(polygonArea([profile[a], profile[b], profile[c]]));
  }, 0);
  assert.ok(Math.abs(coveredArea - Math.abs(polygonArea(profile))) < 1e-9);
});

test('extruded polygon rejects degenerate input', () => {
  assert.throws(() => buildExtrudedPolygon([[0, 0], [1, 0]], 1), /at least three/);
});

test('color parsing supports hex, shorthand hex, rgb() and named colors', () => {
  assert.deepEqual(parseColor('#ff8800'), [255, 136, 0]);
  assert.deepEqual(parseColor('#abc'), [170, 187, 204]);
  assert.deepEqual(parseColor('rgb(10, 20, 30)'), [10, 20, 30]);
  assert.deepEqual(parseColor('white'), [255, 255, 255]);
  assert.equal(rgbToCss([255, 136, 0]), '#ff8800');
  assert.deepEqual(normalizeColor('#00ff00'), [0, 1, 0]);
  assert.throws(() => parseColor('not-a-color'), /unsupported color/);
});

test('tint palette cycles deterministically and differs between indices', () => {
  assert.equal(tintColor(0), tintColor(8));
  assert.notEqual(tintColor(0), tintColor(1));
});

test('orbit camera rotates, dollies and rebuilds stable eye positions', () => {
  const camera = new OrbitCamera();
  camera.reset({ eye: [0, 0, 5], center: [0, 0, 0] });
  assert.deepEqual(camera.eye(), [0, 0, 5]);
  camera.dolly(0.5);
  assert.equal(camera.radius, 2.5);
  camera.dolly(10);
  assert.equal(camera.radius, camera.maxRadius);
  camera.rotate(Math.PI / 2, 0);
  const eye = camera.eye();
  assert.ok(Math.abs(eye[0] - camera.maxRadius) < 1e-6);
  assert.ok(Math.abs(eye[2]) < 1e-6);
});

test('every built-in scenario assembles four parts and selectable ids', () => {
  for (const meta of SCENARIOS) {
    const scenario = buildScenario(meta.id);
    assert.equal(scenario.parts.length, 4);
    assert.deepEqual(scenario.parts.map((part) => part.id), [0, 1, 2, 3]);
    for (const part of scenario.parts) {
      assert.ok(part.mesh.positions.length > 0);
      assert.ok(part.mesh.edges.length >= 8);
      assert.equal(part.model.length, 16);
    }
    for (const id of scenario.selection) {
      assert.ok(scenario.parts.some((part) => part.id === id));
    }
  }
});
