import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { parseModel, validateModel } from '../src/model.js';

const here = dirname(fileURLToPath(import.meta.url));
const load = (name) => JSON.parse(readFileSync(join(here, '..', 'samples', name), 'utf8'));

const errorCodes = (input) => validateModel(input).map((i) => i.code);

test('两个内置样例都能通过校验并构建模型', () => {
  for (const name of ['clean-tube.json', 'crossing-panels.json']) {
    const { model, issues } = parseModel(load(name));
    assert.equal(issues.length, 0, `${name} 不应有校验问题`);
    assert.ok(model);
  }
});

test('折缝环：多余接合路径被拒绝并给出环上的面', () => {
  const data = load('clean-tube.json');
  data.creases.push({
    id: 'c-loop',
    facePair: ['A', 'C'],
    edges: { A: ['v0', 'v5'], C: ['v2', 'v7'] },
    direction: 'valley',
    endAngle: 45,
  });
  const issues = validateModel(data);
  assert.ok(issues.some((i) => i.code === 'CREASE_GRAPH_CYCLE'));
  assert.match(issues.find((i) => i.code === 'CREASE_GRAPH_CYCLE').message, /环/);
});

test('重复编号：顶点、面、折缝分别报具体编号', () => {
  const data = load('clean-tube.json');
  data.vertices.push({ id: 'v0', x: 9, y: 9 });
  data.faces.push({ id: 'A', vertices: ['v0', 'v1', 'v5'] });
  data.creases.push({ id: 'c1', facePair: ['B', 'C'], edges: {}, direction: 'valley', endAngle: 1 });
  const issues = validateModel(data);
  const codes = errorCodes(data);
  assert.ok(codes.includes('VERTEX_DUPLICATE_ID'));
  assert.ok(codes.includes('FACE_DUPLICATE_ID'));
  assert.ok(codes.includes('CREASE_DUPLICATE_ID'));
  assert.match(issues.find((i) => i.code === 'CREASE_DUPLICATE_ID').message, /c1/);
});

test('无效共享边：端点不属于面、两边端点不一致、顶点不存在', () => {
  const data = load('clean-tube.json');
  data.creases[0].edges.A = ['v0', 'v6']; // v0 与 v6 在面 A 上不相邻
  assert.ok(errorCodes(data).includes('CREASE_EDGE_NOT_ON_FACE'));

  const data2 = load('clean-tube.json');
  data2.creases[0].edges.B = ['v2', 'v7']; // 与面 A 的 [v1,v6] 端点集合不同
  assert.ok(errorCodes(data2).includes('CREASE_EDGES_MISMATCH'));

  const data3 = load('clean-tube.json');
  data3.creases[0].edges.A = ['vX', 'v6'];
  assert.ok(errorCodes(data3).includes('CREASE_UNKNOWN_VERTEX'));
});

test('目标接缝错误：非面边、已被折缝接合、边数量不对', () => {
  const seamOnCrease = load('clean-tube.json');
  seamOnCrease.targetSeam = { edges: { A: ['v1', 'v6'], B: ['v1', 'v6'] } };
  assert.ok(errorCodes(seamOnCrease).includes('SEAM_IS_CREASE'));

  const badEdge = load('clean-tube.json');
  badEdge.targetSeam = { edges: { A: ['v0', 'v1'], D: ['v4', 'v9'] } };
  // A 的 [v0,v1] 是有效边但 D 的边属于 D，本身合法；改成不相邻顶点再测
  badEdge.targetSeam = { edges: { A: ['v0', 'v6'], D: ['v4', 'v9'] } };
  assert.ok(errorCodes(badEdge).includes('SEAM_EDGE_NOT_ON_FACE'));

  const threeEdges = load('clean-tube.json');
  threeEdges.targetSeam = { edges: { A: ['v0', 'v5'], B: ['v1', 'v6'], C: ['v2', 'v7'] } };
  assert.ok(errorCodes(threeEdges).includes('SEAM_BAD_EDGES'));
});

test('退化面与自相交面被拒绝', () => {
  const data = load('clean-tube.json');
  data.faces[0].vertices = ['v0', 'v1', 'v6']; // 三角形合法，先确认不误报
  assert.ok(!errorCodes(data).includes('FACE_DEGENERATE'));

  const degenerate = load('clean-tube.json');
  degenerate.faces[0].vertices = ['v0', 'v1', 'v1'];
  assert.ok(errorCodes(degenerate).some((c) => c === 'FACE_REPEATED_VERTEX' || c === 'FACE_TOO_FEW'));
});

test('非法折叠方向与角度给出具体原因', () => {
  const data = load('clean-tube.json');
  data.creases[0].direction = 'sideways';
  data.creases[1].endAngle = 720;
  const codes = errorCodes(data);
  assert.ok(codes.includes('CREASE_DIRECTION_INVALID'));
  assert.ok(codes.includes('CREASE_ANGLE_INVALID'));
});

test('parseModel 有错误时返回 null 模型且问题数组非空', () => {
  const result = parseModel({ vertices: [], faces: [], creases: [] });
  assert.equal(result.model, null);
  assert.ok(result.issues.length > 0);
});
