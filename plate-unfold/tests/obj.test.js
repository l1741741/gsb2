import test from 'node:test';
import assert from 'node:assert/strict';
import { parseObj, polygonArea, polygonNormal } from '../src/obj.js';
import { prepareMesh } from '../src/topology.js';
import { weldVertices } from '../src/topology.js';

test('parses vertices, faces, groups and face index forms', () => {
  const text = [
    'v 0 0 0',
    'v 1 0 0',
    'v 1 1 0',
    'v 0 1 0',
    'g bottom',
    'f 1/1 2/2 3/3',
    'f 1//9 3//9 4//9',
  ].join('\n');
  const parsed = parseObj(text);
  assert.equal(parsed.positions.length, 4);
  assert.equal(parsed.faces.length, 2);
  assert.deepEqual(parsed.faces[0].vertexIndices, [0, 1, 2]);
  assert.deepEqual(parsed.faces[1].vertexIndices, [0, 2, 3]);
  assert.equal(parsed.faces[0].group, 'bottom');
  assert.deepEqual(parsed.groups, ['bottom']);
});

test('supports negative (relative) face indices', () => {
  const parsed = parseObj(['v 0 0 0', 'v 1 0 0', 'v 1 1 0', 'f -3 -2 -1'].join('\n'));
  assert.deepEqual(parsed.faces[0].vertexIndices, [0, 1, 2]);
});

test('rejects malformed faces with the source line number', () => {
  assert.throws(() => parseObj('v 0 0 0\nv 1 0 0\nf 1 2 0'), /line 3/);
  assert.throws(() => parseObj('v 0 0 0\nv 1 0 0\nf 1 2 9'), /missing vertex/);
  assert.throws(() => parseObj('v 0 0 0\nf 1 2 3'), /missing vertex/);
});

test('ignores unknown statements and counts them', () => {
  const parsed = parseObj('v 0 0 0\nv 1 0 0\nv 1 1 0\nf 1 2 3\ns 1\nusemtl steel\n# comment');
  assert.equal(parsed.stats.rejectedLineCount, 2);
  assert.equal(parsed.faces.length, 1);
});

test('polygon normal follows winding', () => {
  const positions = [[0, 0, 0], [1, 0, 0], [1, 1, 0], [0, 1, 0]];
  const ccw = polygonNormal(positions, [0, 1, 2, 3]);
  const cw = polygonNormal(positions, [0, 3, 2, 1]);
  assert.ok(ccw[2] > 0);
  assert.ok(cw[2] < 0);
  assert.ok(Math.abs(polygonArea(positions, [0, 1, 2, 3]) - 1) < 1e-12);
});

test('concave OBJ polygons are ear-clipped into non-crossing triangles', () => {
  const parsed = parseObj([
    'v 0 0 0', 'v 10 0 0', 'v 10 4 0', 'v 4 4 0', 'v 4 10 0', 'v 0 10 0',
    'f 1 2 3 4 5 6',
  ].join('\n'));
  const mesh = prepareMesh(parsed, { tolerance: 0.05 });
  assert.equal(mesh.triangles.length, 4);
  // L shape: 10x10 minus 6x6 = 64; fan triangulation would give 80.
  const total = mesh.triangles.reduce((sum, triangle) => sum + triangle.area, 0);
  assert.ok(Math.abs(total - 64) < 1e-9);
});

test('welding is positional: duplicate indices weld under tolerance', () => {
  const positions = [
    [0, 0, 0], [1, 0, 0], [1, 1, 0],
    [1, 0, 0], [1, 1, 0], // duplicate numbering of two seam vertices
  ];
  const zero = weldVertices(positions, 0);
  assert.equal(zero.count, 3);
  assert.equal(zero.map[3], zero.map[1]);
  assert.equal(zero.map[4], zero.map[2]);

  const jitter = weldVertices(
    [[0, 0, 0], [1, 0, 0], [1, 1, 0], [1.0000001, 0, 0]],
    0.001,
  );
  assert.equal(jitter.count, 3);
});

test('welding merges positions within tolerance but not beyond it', () => {
  // 0 and 0.01 weld at 0.011; 0.03 stays apart, so the chain gives two groups.
  const positions = [[0, 0, 0], [0, 0, 0.01], [0, 0, 0.03]];
  assert.equal(weldVertices(positions, 0.005).count, 3);
  assert.equal(weldVertices(positions, 0.011).count, 2);
  assert.equal(weldVertices(positions, 0.03).count, 1);
  assert.equal(weldVertices(positions, 0).count, 3);
});
