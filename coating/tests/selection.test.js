import test from 'node:test';
import assert from 'node:assert/strict';
import { createModel } from '../src/core/model.js';
import {
  Selection, floodRegion, computeStats, faceKey,
} from '../src/core/selection.js';
import {
  buildSelectionDocument, parseSelectionDocument, applySelectionDocument,
} from '../src/core/serialize.js';

// 2×2 单位网格平面（z=0），顶点索引 v(x,y)=y*3+x。
function gridDescriptor(withAnnotation = false) {
  const positions = [];
  for (let y = 0; y <= 2; y++) for (let x = 0; x <= 2; x++) positions.push(x, y, 0);
  const indices = [];
  const cellFaces = {};
  for (let cy = 0; cy < 2; cy++) {
    for (let cx = 0; cx < 2; cx++) {
      const v = (x, y) => y * 3 + x;
      const f0 = indices.length / 3;
      indices.push(v(cx, cy), v(cx + 1, cy), v(cx + 1, cy + 1));
      indices.push(v(cx, cy), v(cx + 1, cy + 1), v(cx, cy + 1));
      cellFaces[`${cx},${cy}`] = [f0, f0 + 1];
    }
  }
  const annotationEdges = withAnnotation
    ? [[0, 1], [1, 4], [4, 3], [3, 0]] // 左下角 cell(0,0) 的四条边
    : [];
  return {
    descriptor: { format: 'cast-coating-mesh/1', name: 'grid', units: 'mm', positions, indices, annotationEdges },
    cellFaces,
  };
}

const NO_BARRIERS = { maxAngleDeg: 180, stopOnGroup: false, stopOnAnnotation: false, stopAtNonManifold: true };

test('整片共面网格：面积 4、边界周长 8', () => {
  const { descriptor, cellFaces } = gridDescriptor();
  const model = createModel(descriptor);
  const seed = cellFaces['0,0'][0];
  const keys = floodRegion(model, 'main', seed, { maxAngleDeg: 0, stopOnGroup: false, stopOnAnnotation: false });
  assert.equal(keys.size, 8);
  const stats = computeStats(model, new Selection(model, keys));
  assert.ok(Math.abs(stats.areaUnit2 - 4) < 1e-12);
  assert.ok(Math.abs(stats.boundaryLengthUnit - 8) < 1e-12);
  assert.equal(stats.boundaryEdgeCount, 8);
});

test('标注边界把泛洪限制在单个网格单元；减选后 L 形选区边界仍为 8', () => {
  const { descriptor, cellFaces } = gridDescriptor(true);
  const model = createModel(descriptor);
  const cell00 = cellFaces['0,0'];

  const isolated = floodRegion(model, 'main', cell00[0], {
    maxAngleDeg: 180, stopOnGroup: false, stopOnAnnotation: true,
  });
  assert.deepEqual([...isolated].sort(), [faceKey('main', cell00[0]), faceKey('main', cell00[1])].sort());

  // 全选后减去 cell(0,0)：剩余三个单元组成 L 形。
  const sel = Selection.empty(model);
  sel.selectAll();
  sel.subtract(isolated);
  assert.equal(sel.size, 6);
  const stats = computeStats(model, sel);
  assert.ok(Math.abs(stats.areaUnit2 - 3) < 1e-12, 'L 形面积 3');
  assert.ok(Math.abs(stats.boundaryLengthUnit - 8) < 1e-12,
    `L 形周长应为 8（外轮廓去掉 2 条外边、增加 2 条切口边），实际 ${stats.boundaryLengthUnit}`);
});

test('加选并集、单脸切换、反选、清除行为正确', () => {
  const { descriptor, cellFaces } = gridDescriptor();
  const model = createModel(descriptor);
  const sel = Selection.empty(model);
  const a = floodRegion(model, 'main', cellFaces['0,0'][0], { maxAngleDeg: 0, stopOnGroup: false, stopOnAnnotation: false });
  sel.union(a);
  assert.equal(sel.size, 8); // 共面网格一次性全连通
  sel.toggle('main', cellFaces['1,1'][0]);
  assert.equal(sel.size, 7);
  assert.equal(sel.has('main', cellFaces['1,1'][0]), false);
  sel.toggle('main', cellFaces['1,1'][0]);
  assert.equal(sel.size, 8);
  sel.clear();
  assert.equal(sel.size, 0);
  sel.invert();
  assert.equal(sel.size, 8);
});

test('分组停止：跨分组不扩散', () => {
  const { descriptor, cellFaces } = gridDescriptor();
  descriptor.groups = [
    { id: 'g0', name: '左下', faces: cellFaces['0,0'] },
    { id: 'g1', name: '其余', faces: [
      ...cellFaces['1,0'], ...cellFaces['0,1'], ...cellFaces['1,1'],
    ] },
  ];
  const model = createModel(descriptor);
  const keys = floodRegion(model, 'main', cellFaces['0,0'][0], {
    maxAngleDeg: 180, stopOnGroup: true, stopOnAnnotation: false,
  });
  assert.equal(keys.size, 2, '被分组边界限制在左下单元');
});

test('选区文档导出 -> 解析 -> 新模型应用，键集合与统计一致；指纹不匹配被拒绝', () => {
  const { descriptor } = gridDescriptor(true);
  const model = createModel(descriptor);
  const keys = floodRegion(model, 'main', 0, { maxAngleDeg: 180, stopOnGroup: false, stopOnAnnotation: true });
  const sel = new Selection(model, keys);
  const doc = buildSelectionDocument(model, sel, { maxAngleDeg: 180, stopOnAnnotation: true }, null, '2026-01-01T00:00:00Z');
  const text = JSON.stringify(doc);

  const reparsed = parseSelectionDocument(text);
  const fresh = createModel(JSON.parse(JSON.stringify(descriptor)));
  const restored = applySelectionDocument(fresh, reparsed);
  assert.equal(restored.size, sel.size);
  for (const k of sel.keys) assert.ok(restored.keys.has(k));
  const s1 = computeStats(model, sel);
  const s2 = computeStats(fresh, restored);
  assert.ok(Math.abs(s1.areaUnit2 - s2.areaUnit2) < 1e-12);
  assert.ok(Math.abs(s1.boundaryLengthUnit - s2.boundaryLengthUnit) < 1e-12);

  // 篡改指纹后严格模式应报错。
  const tampered = JSON.parse(text);
  tampered.mesh.fingerprint = 'deadbeef';
  assert.throws(() => applySelectionDocument(model, tampered), /指纹不一致/);
});
