import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { parseModel } from '../src/model.js';
import { solveState } from '../src/kinematics.js';
import { classifyContacts, contactMap, triangulateFace } from '../src/geometry.js';

const here = dirname(fileURLToPath(import.meta.url));
const load = (name) => parseModel(JSON.parse(readFileSync(join(here, '..', 'samples', name), 'utf8'))).model;

const pairKey = (a, b) => [a, b].sort().join('|');

test('耳切三角化覆盖多边形全部顶点且不重不漏', () => {
  const model = load('clean-tube.json');
  for (const face of model.faces) {
    const tris = triangulateFace(model, face.id);
    assert.equal(tris.length, face.vertices.length - 2);
    const used = [...new Set(tris.flat())].sort();
    assert.deepEqual(used, [...face.vertices].sort());
  }
});

test('正常合拢样例全程没有真正穿插，只有邻接与 t=1 的自由边贴合', () => {
  const model = load('clean-tube.json');
  for (const t of [0, 0.1, 0.25, 0.5, 0.75, 0.9, 1]) {
    const contacts = classifyContacts(model, solveState(model, t));
    const crossing = contacts.filter((c) => c.type === 'crossing');
    assert.deepEqual(crossing, [], `t=${t} 不应出现穿插`);
    const adjacent = contacts.filter((c) => c.type === 'adjacent');
    assert.equal(adjacent.length, model.creases.length);
  }
  const finalContacts = contactMap(classifyContacts(model, solveState(model, 1)));
  const seamContact = finalContacts.get(pairKey('A', 'D'));
  assert.ok(seamContact, '合拢后 A 与 D 应被识别为接触');
  assert.equal(seamContact.type, 'touch');
});

test('穿插样例：前段无接触，越过临界进度后标记真穿过并给出涉及的面', () => {
  const model = load('crossing-panels.json');
  const early = contactMap(classifyContacts(model, solveState(model, 0.5)));
  assert.equal(early.get(pairKey('B', 'C'))?.type, undefined);

  const late = contactMap(classifyContacts(model, solveState(model, 0.95)));
  const hit = late.get(pairKey('B', 'C'));
  assert.ok(hit, 'B 与 C 应在 t=0.95 发生接触');
  assert.equal(hit.type, 'crossing');
  assert.deepEqual([hit.faceA, hit.faceB].sort(), ['B', 'C']);
});

test('穿插判定在往返后可重复：同一 t 多次求解结果一致', () => {
  const model = load('crossing-panels.json');
  const judge = (t) => classifyContacts(model, solveState(model, t))
    .filter((c) => c.type === 'crossing')
    .map((c) => pairKey(c.faceA, c.faceB))
    .sort();
  const baseline = judge(0.95);
  for (let k = 0; k < 6; k += 1) {
    for (const t of [0, 0.3, 0.6, 0.9, 1, 0.7, 0.4, 0.95]) judge(t);
  }
  assert.deepEqual(judge(0.95), baseline);
});

test('正常邻接不会被误判为穿插：折缝两侧即使夹角很小也只算 adjacent', () => {
  const model = load('crossing-panels.json');
  for (const t of [0.01, 0.2, 0.5]) {
    const contacts = contactMap(classifyContacts(model, solveState(model, t)));
    assert.equal(contacts.get(pairKey('A', 'B'))?.type, 'adjacent');
    assert.equal(contacts.get(pairKey('A', 'C'))?.type, 'adjacent');
  }
});

test('折缝邻接直接归 adjacent；没有折缝且相互分开的面不产生接触', () => {
  const input = {
    vertices: [
      { id: 'a0', x: -1, y: -1 }, { id: 'a1', x: 1, y: -1 },
      { id: 'a2', x: 1, y: 1 }, { id: 'a3', x: -1, y: 1 },
      { id: 'b1', x: 3, y: -1 }, { id: 'b2', x: 3, y: 1 },
    ],
    faces: [
      { id: 'P', vertices: ['a0', 'a1', 'a2', 'a3'] },
      { id: 'Q', vertices: ['a1', 'b1', 'b2', 'a2'] },
    ],
    creases: [
      { id: 'h', facePair: ['P', 'Q'], edges: { P: ['a1', 'a2'], Q: ['a2', 'a1'] },
        direction: 'valley', endAngle: 90 },
    ],
  };
  const model = parseModel(input).model;
  assert.ok(model);
  const contacts = contactMap(classifyContacts(model, solveState(model, 1)));
  // 即使折叠后几何上贴近，折缝两侧永远只归 adjacent。
  assert.equal(contacts.get(pairKey('P', 'Q'))?.type, 'adjacent');

  const loose = parseModel({ ...input, creases: [] }).model;
  const looseContacts = contactMap(classifyContacts(loose, solveState(loose, 0)));
  // t=0 两片共面、在折缝边处相接但没有折缝关系——按真实几何归类为 touch。
  assert.equal(looseContacts.get(pairKey('P', 'Q'))?.type, 'touch');
});

test('共面正面积重叠判为 crossing，零面积边贴合判为 touch', () => {
  const touchingInput = {
    vertices: [
      { id: 'x0', x: 0, y: 0 }, { id: 'x1', x: 1, y: 0 },
      { id: 'x2', x: 1, y: 1 }, { id: 'x3', x: 0, y: 1 },
      { id: 'y0', x: 0, y: 1 }, { id: 'y1', x: 1, y: 1 },
      { id: 'y2', x: 1, y: 2 }, { id: 'y3', x: 0, y: 2 },
    ],
    faces: [
      { id: 'X', vertices: ['x0', 'x1', 'x2', 'x3'] },
      { id: 'Y', vertices: ['y0', 'y1', 'y2', 'y3'] },
    ],
    creases: [],
  };
  const touching = parseModel(touchingInput).model;
  const touchContacts = contactMap(classifyContacts(touching, solveState(touching, 0)));
  assert.equal(touchContacts.get(pairKey('X', 'Y'))?.type, 'touch');

  const overlapInput = {
    vertices: [
      { id: 'x0', x: 0, y: 0 }, { id: 'x1', x: 1, y: 0 },
      { id: 'x2', x: 1, y: 1 }, { id: 'x3', x: 0, y: 1 },
      { id: 'y0', x: 0.25, y: 0.25 }, { id: 'y1', x: 0.75, y: 0.25 },
      { id: 'y2', x: 0.75, y: 0.75 }, { id: 'y3', x: 0.25, y: 0.75 },
    ],
    faces: [
      { id: 'X', vertices: ['x0', 'x1', 'x2', 'x3'] },
      { id: 'Y', vertices: ['y0', 'y1', 'y2', 'y3'] },
    ],
    creases: [],
  };
  const crossing = parseModel(overlapInput).model;
  const crossContacts = contactMap(classifyContacts(crossing, solveState(crossing, 0)));
  assert.equal(crossContacts.get(pairKey('X', 'Y'))?.type, 'crossing');
});
