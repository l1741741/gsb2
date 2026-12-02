import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parseOBJ, parseASCIISTL, parseBinarySTL, parseMeshJson, parseMeshFile, MeshLoadError,
} from '../src/core/loaders.js';
import { createModel } from '../src/core/model.js';

test('OBJ：解析单位注释、g 分组、四边形扇形三角化与原始面映射', () => {
  const text = [
    '# 铸件样例',
    '# units: mm',
    'o casting',
    'g top-face',
    'v 0 0 0',
    'v 10 0 0',
    'v 10 10 0',
    'v 0 10 0',
    'f 1 2 3 4',
    'g side',
    'v 0 0 0',
    'v 10 0 0',
    'v 10 0 10',
    'v 0 0 10',
    'f 5 6 7 8',
  ].join('\n');
  const doc = parseOBJ(text, { sourceName: 'casting.obj' });
  assert.equal(doc.units, 'mm');
  assert.equal(doc.indices.length, 12, '两个四边形各三角化为 2 个三角面（每面 3 索引，共 4 三角）');
  assert.equal(doc.indices.length / 3, 4);
  assert.deepEqual(doc.sourceFaces, [0, 0, 1, 1]);
  assert.equal(doc.groups.length, 2);
  assert.deepEqual(doc.groups[0].faces, [0, 1]);
  assert.deepEqual(doc.groups[1].faces, [2, 3]);

  const model = createModel(doc);
  assert.equal(model.totalFaces, 4);
  // 两个 10×10 四边形（共面各自），总面积 200。
  assert.ok(Math.abs(model.totalArea - 200) < 1e-9, `总面积 ${model.totalArea}`);
});

test('OBJ 支持中文单位注释（全角冒号）与负索引', () => {
  const text = [
    '# 单位：厘米',
    'v 0 0 0', 'v 1 0 0', 'v 0 1 0',
    'f -3 -2 -1',
  ].join('\n');
  const doc = parseOBJ(text);
  assert.equal(doc.units, 'cm');
  assert.deepEqual([...doc.indices], [0, 1, 2]);
  const model = createModel(doc);
  assert.ok(Math.abs(model.nodes[0].faceArea[0] - 0.5) < 1e-12);
});

test('ASCII STL：解析顶点并在建模时焊接，面积正确', () => {
  const text = [
    'solid triangle',
    'facet normal 0 0 1',
    '  outer loop',
    '    vertex 0 0 0',
    '    vertex 10 0 0',
    '    vertex 0 10 0',
    '  endloop',
    'endfacet',
    'endsolid triangle',
  ].join('\n');
  const doc = parseASCIISTL(text, { unit: 'mm', sourceName: 't.stl' });
  assert.equal(doc.indices.length, 3);
  assert.ok(doc.weldTolerance > 0);
  const model = createModel(doc);
  assert.equal(model.totalFaces, 1);
  assert.ok(Math.abs(model.nodes[0].faceArea[0] - 50) < 1e-6);
});

test('二进制 STL：按长度自洽解析并正确读取 float32 顶点', () => {
  const buffer = new ArrayBuffer(84 + 50);
  const dv = new DataView(buffer);
  dv.setUint32(80, 1, true);
  let off = 84;
  dv.setFloat32(off, 0, true); dv.setFloat32(off + 4, 0, true); dv.setFloat32(off + 8, 1, true);
  off += 12;
  const verts = [0, 0, 0, 10, 0, 0, 0, 10, 0];
  for (const v of verts) { dv.setFloat32(off, v, true); off += 4; }
  dv.setUint16(off, 0, true);

  const doc = parseBinarySTL(buffer, { unit: 'mm', sourceName: 'bin.stl' });
  const model = createModel(doc);
  assert.equal(model.totalFaces, 1);
  assert.ok(Math.abs(model.nodes[0].faceArea[0] - 50) < 1e-4);
});

test('parseMeshFile 按扩展名/内容路由，JSON 原生描述符可直接建模', () => {
  const doc = parseMeshFile('sample.castmesh.json', JSON.stringify({
    format: 'cast-coating-mesh/1',
    name: 'x', units: 'mm',
    positions: [0, 0, 0, 1, 0, 0, 0, 1, 0],
    indices: [0, 1, 2],
  }));
  const model = createModel(doc);
  assert.equal(model.totalFaces, 1);

  assert.throws(() => parseMeshJson(JSON.stringify({ format: 'cast-coating-selection/1' })), /选区文件/);
  assert.throws(() => parseMeshFile('bad.xyz', 'not a mesh'), /不支持的文件类型/);
  assert.ok(MeshLoadError.prototype instanceof Error);
});
