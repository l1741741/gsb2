import test from 'node:test';
import assert from 'node:assert/strict';
import { createModel, fnv1aHex } from '../src/core/model.js';
import { weldPositions } from '../src/core/topology.js';
import { floodRegion, computeStats, Selection } from '../src/core/selection.js';

function descriptor(positions, indices, extra = {}) {
  return { format: 'cast-coating-mesh/1', name: 'topo-test', units: 'mm', positions, indices, ...extra };
}

const ALL_PASS = { maxAngleDeg: 180, stopOnGroup: false, stopOnAnnotation: false, stopAtNonManifold: true };

test('两片只共享一个顶点、不共享边时，泛洪不会从一片串到另一片', () => {
  // A：z=0 平面上 10×10 方形（顶点 0..3）。
  // B：x=0 平面上向 -y/-z 延伸的方形，仅以顶点 0=(0,0,0) 与 A 共用索引。
  const positions = [
    0, 0, 0, 10, 0, 0, 10, 10, 0, 0, 10, 0,
    0, 0, -10, 0, -10, -10, 0, -10, 0,
  ];
  const indices = [
    0, 1, 2, 0, 2, 3,   // A 四边形（2 三角）
    0, 4, 5, 0, 5, 6,   // B 四边形（2 三角）
  ];
  const model = createModel(descriptor(positions, indices));
  assert.equal(model.totalFaces, 4);
  assert.equal(model.nonManifoldEdges.length, 0, '没有非流形边');
  assert.equal(model.vertexContacts.length, 1, '检测到 1 个仅顶点接触点');

  const fromA = floodRegion(model, 'main', 0, ALL_PASS);
  assert.equal(fromA.size, 2, '从 A 起始只覆盖 A 的两个三角面');
  const fromB = floodRegion(model, 'main', 2, ALL_PASS);
  assert.equal(fromB.size, 2, '从 B 起始只覆盖 B 的两个三角面');
});

test('三条面共享同一条边时被识别为非流形边（关联面数 3）', () => {
  const positions = [
    0, 0, 0, 10, 0, 0,     // 共享边 v0-v1
    5, 5, 0,               // 叶片 1 第三点
    5, 0, 5,               // 叶片 2
    5, -5, 5,              // 叶片 3
  ];
  const indices = [0, 1, 2, 0, 1, 3, 0, 1, 4];
  const model = createModel(descriptor(positions, indices));
  assert.equal(model.nonManifoldEdges.length, 1);
  assert.equal(model.nonManifoldEdges[0].count, 3);
  assert.equal(model.nonManifoldEdges[0].kind, 'nonmanifold');
  // 默认规则下不从非流形边扩散。
  const blocked = floodRegion(model, 'main', 0, { ...ALL_PASS, stopAtNonManifold: true });
  assert.equal(blocked.size, 1);
  // 显式允许时可以跨过。
  const crossed = floodRegion(model, 'main', 0, { ...ALL_PASS, stopAtNonManifold: false });
  assert.equal(crossed.size, 3);
});

test('非均匀缩放实例按变换后的实际表面计算面积与边长', () => {
  // 局部直角三角形：直角边 1×1，面积 0.5。
  const positions = [0, 0, 0, 1, 0, 0, 0, 1, 0];
  const indices = [0, 1, 2];
  const model = createModel(descriptor(positions, indices, {
    transform: { scale: [2, 3, 4], translation: [0, 0, 0] },
  }));
  const node = model.nodes[0];
  assert.ok(Math.abs(node.faceArea[0] - 3) < 1e-12, `变换后面积应为 3，实际 ${node.faceArea[0]}`);
  // 变换后三边：2、3、√13；用选区统计边界长度核对。
  const sel = new Selection(model, ['main#0']);
  const stats = computeStats(model, sel);
  assert.ok(Math.abs(stats.areaUnit2 - 3) < 1e-12);
  assert.ok(Math.abs(stats.boundaryLengthUnit - (2 + 3 + Math.sqrt(13))) < 1e-10);
  assert.ok(Math.abs(stats.areaM2 - 3 * 1e-6) < 1e-15, 'mm 坐标下面积换算 m²');
});

test('焊接把坐标量化重合的 STL 式独立顶点合并', () => {
  const positions = [0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 1, 0];
  const indices = [0, 1, 2, 3, 4, 5];
  const welded = weldPositions(positions, indices, 1e-9);
  assert.equal(welded.weldedVertexCount, 3);
  assert.deepEqual([...welded.indices], [0, 1, 2, 0, 1, 2]);
});

test('指纹对几何敏感且稳定', () => {
  const a = fnv1aHex('abc');
  const b = fnv1aHex('abc');
  const c = fnv1aHex('abd');
  assert.equal(a, b);
  assert.notEqual(a, c);
  const m1 = createModel(descriptor([0, 0, 0, 1, 0, 0, 0, 1, 0], [0, 1, 2]));
  const m2 = createModel(descriptor([0, 0, 0, 1, 0, 0, 0, 1, 0], [0, 1, 2]));
  const m3 = createModel(descriptor([0, 0, 0, 2, 0, 0, 0, 1, 0], [0, 1, 2]));
  assert.equal(m1.fingerprint, m2.fingerprint);
  assert.notEqual(m1.fingerprint, m3.fingerprint);
});
