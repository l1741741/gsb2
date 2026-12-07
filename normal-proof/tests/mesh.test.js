import test from 'node:test';
import assert from 'node:assert/strict';
import { angleDeg, cross, normalize, sub } from '../src/vec3.js';
import { createMesh, FACE_KIND_DEGENERATE, FACE_KIND_VALID, edgeKey } from '../src/mesh.js';

const unitSquare = () => createMesh(
  [[0, 0, 0], [1, 0, 0], [1, 1, 0], [0, 1, 0]],
  [[0, 1, 2], [0, 2, 3]],
  { name: 'sq' },
);

test('定向面法线遵循顶点绕序（右手定则）', () => {
  const mesh = unitSquare();
  assert.deepEqual(mesh.faces[0].normal, [0, 0, 1]);
  const reversed = createMesh(
    [[0, 0, 0], [1, 0, 0], [1, 1, 0]],
    [[0, 2, 1]],
  );
  assert.deepEqual(reversed.faces[0].normal, [0, 0, -1]);
});

test('面面积为叉积长度的一半，共线三角面判为退化并报告原编号', () => {
  const mesh = createMesh(
    [[0, 0, 0], [2, 0, 0], [1, 0, 0], [1, 1, 0]],
    [
      [0, 1, 3], // 面积 1
      [0, 1, 2], // 共线，退化，原编号 2
    ],
  );
  assert.equal(mesh.faces[0].kind, FACE_KIND_VALID);
  assert.ok(Math.abs(mesh.faces[0].area - 1) < 1e-12);
  assert.equal(mesh.faces[1].kind, FACE_KIND_DEGENERATE);
  assert.equal(mesh.faces[1].originalIndex, 2);
  assert.equal(mesh.faces[1].normal, null);
});

test('重复顶点索引与越界索引被拒绝', () => {
  assert.throws(() => createMesh([[0, 0, 0], [1, 0, 0]], [[0, 0, 1]]), RangeError);
  assert.throws(() => createMesh([[0, 0, 0], [1, 0, 0]], [[0, 1, 9]]), RangeError);
});

test('非有限坐标被拒绝', () => {
  assert.throws(() => createMesh([[0, 0, NaN], [1, 0, 0], [1, 1, 0]], [[0, 1, 2]]), TypeError);
});

test('硬边表规范化为无向键，非法条目报错', () => {
  const mesh = createMesh(
    [[0, 0, 0], [1, 0, 0], [1, 1, 0]],
    [[0, 1, 2]],
    { hardEdges: [[2, 0]] },
  );
  assert.ok(mesh.hardEdges.has(edgeKey(0, 2)));
  assert.throws(() => createMesh(
    [[0, 0, 0], [1, 0, 0], [1, 1, 0]],
    [[0, 1, 2]],
    { hardEdges: [[0]] },
  ), TypeError);
});

test('面与顶点顺序及材质在构造后保持不变', () => {
  const positions = [[0, 0, 0], [1, 0, 0], [1, 1, 0], [0, 1, 0]];
  const faces = [
    { indices: [0, 3, 2], material: 'm-b' },
    { indices: [0, 2, 1], material: 'm-a' },
  ];
  const mesh = createMesh(positions, faces);
  assert.deepEqual(mesh.faces.map((f) => f.indices), [[0, 3, 2], [0, 2, 1]]);
  assert.deepEqual(mesh.faces.map((f) => f.material), ['m-b', 'm-a']);
});

test('叉积与夹角工具数值正确', () => {
  assert.deepEqual(cross([1, 0, 0], [0, 1, 0]), [0, 0, 1]);
  assert.ok(Math.abs(angleDeg(normalize([1, 0, 0]), normalize([0, 1, 0])) - 90) < 1e-12);
  assert.equal(angleDeg([0, 0, 0], [1, 0, 0]), null);
  assert.ok(Math.abs(sub([3, 2, 1], [1, 1, 1])[0] - 2) < 1e-12);
});
