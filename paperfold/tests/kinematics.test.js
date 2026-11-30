import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { parseModel } from '../src/model.js';
import { buildRig, creaseWorldSegment, faceWorldPoints, solveState, worldPoint } from '../src/kinematics.js';
import { distance } from '../src/math3d.js';
import { seamGap } from '../src/seam.js';

const here = dirname(fileURLToPath(import.meta.url));
const load = (name) => parseModel(JSON.parse(readFileSync(join(here, '..', 'samples', name), 'utf8'))).model;

const approx = (actual, expected, epsilon = 1e-7) =>
  assert.ok(Math.abs(actual - expected) <= epsilon, `期望 ${expected}，实际 ${actual}`);

test('t=0 时所有面保持在 z=0 的平面布局', () => {
  const model = load('clean-tube.json');
  const state = solveState(model, 0);
  for (const face of model.faces) {
    for (const p of faceWorldPoints(model, state, face.id)) {
      approx(p[2], 0);
    }
  }
});

test('同一进度反复往返得到完全一致的位姿（不漂移）', () => {
  const model = load('crossing-panels.json');
  const rig = buildRig(model);
  const snapshot = (t) => {
    const state = solveState(model, t, rig);
    return model.faces.flatMap((f) => faceWorldPoints(model, state, f.id)).flat();
  };
  const baseline = snapshot(0.37);
  let current = baseline;
  for (let round = 0; round < 8; round += 1) {
    for (const t of [0, 0.13, 0.55, 0.9, 1, 0.62, 0.21, 0.37]) {
      current = snapshot(t);
    }
  }
  assert.deepEqual(current, baseline);
});

test('沿同一条折缝的两个面在任意进度下都共享折缝线（与 edges 端点书写顺序无关）', () => {
  const model = load('clean-tube.json');
  for (const t of [0, 0.25, 0.5, 0.75, 1]) {
    const state = solveState(model, t);
    for (const crease of model.creases) {
      // edgeA 与 edgeB 是同一对顶点，按编号逐一配对，不依赖书写顺序。
      for (const vid of crease.edgeA) {
        const v = model.vertexList[model.vertexIndex.get(vid)];
        const pa = worldPoint(state, crease.a, [v.x, v.y]);
        const pb = worldPoint(state, crease.b, [v.x, v.y]);
        approx(distance(pa, pb), 0, 1e-9);
      }
    }
  }
});

test('绕过初始角度（t=0）后再折回去，折缝端点回到平面原位', () => {
  const model = load('crossing-panels.json');
  const rig = buildRig(model);
  const before = faceWorldPoints(model, solveState(model, 0, rig), 'C');
  solveState(model, 0.8, rig);
  solveState(model, 0.4, rig);
  const after = faceWorldPoints(model, solveState(model, 0, rig), 'C');
  after.forEach((p, i) => {
    approx(distance(p, before[i]), 0, 1e-10);
  });
});

test('三段串联折缝：方筒在 t=1 合拢，目标接缝间隙趋近 0', () => {
  const model = load('clean-tube.json');
  const state = solveState(model, 1);
  const gap = seamGap(model, state);
  assert.ok(gap, '样例应带目标接缝');
  approx(gap.maxGap, 0, 1e-8);
  approx(gap.endpointGaps[0], 0, 1e-8);
  approx(gap.endpointGaps[1], 0, 1e-8);
  // 合拢过程中间隙单调缩小（采样粒度内）。
  let previous = Infinity;
  for (const t of [0, 0.2, 0.4, 0.6, 0.8, 1]) {
    const g = seamGap(model, solveState(model, t)).maxGap;
    assert.ok(g <= previous + 1e-9, `t=${t} 间隙 ${g} 大于之前的 ${previous}`);
    previous = g;
  }
});

test('三段串联折缝的运动可由子面逐段继承，末端面位置可重复', () => {
  const model = load('clean-tube.json');
  const rig = buildRig(model);
  const first = faceWorldPoints(model, solveState(model, 0.666, rig), 'D');
  for (let k = 0; k < 5; k += 1) {
    solveState(model, k / 5, rig);
  }
  const again = faceWorldPoints(model, solveState(model, 0.666, rig), 'D');
  first.forEach((p, i) => approx(distance(p, again[i]), 0, 1e-12));
});

test('谷折把子面自由边带到 +z 侧，山折带到 -z 侧', () => {
  // 独立双面对：根面 G 保持在 z=0，子面 F 绕共享折缝转动。
  const baseInput = {
    vertices: [
      { id: 'g0', x: 0, y: 0 }, { id: 'g1', x: 1, y: 0 },
      { id: 'g2', x: 1, y: 1 }, { id: 'g3', x: 0, y: 1 },
      { id: 'f1', x: 2, y: 0 }, { id: 'f2', x: 2, y: 1 },
    ],
    faces: [
      { id: 'G', vertices: ['g0', 'g1', 'g2', 'g3'] },
      { id: 'F', vertices: ['g1', 'f1', 'f2', 'g2'] },
    ],
  };
  const make = (direction) => parseModel({
    ...baseInput,
    creases: [{
      id: 'h', facePair: ['G', 'F'],
      edges: { G: ['g1', 'g2'], F: ['g2', 'g1'] },
      direction, endAngle: 90,
    }],
  }).model;

  const valley = make('valley');
  const valleyZ = faceWorldPoints(valley, solveState(valley, 0.5), 'F').map((p) => p[2]);
  assert.ok(Math.max(...valleyZ) > 0, '谷折子面应转到 +z');

  const mountain = make('mountain');
  const mountainZ = faceWorldPoints(mountain, solveState(mountain, 0.5), 'F').map((p) => p[2]);
  assert.ok(Math.min(...mountainZ) < 0, '山折子面应转到 -z');
});

test('折缝线长度在折叠中保持不变（刚体）', () => {
  const model = load('clean-tube.json');
  const crease = model.creases[0];
  const restLength = distance(...creaseWorldSegment(model, solveState(model, 0), crease));
  for (const t of [0.1, 0.5, 0.9, 1]) {
    approx(distance(...creaseWorldSegment(model, solveState(model, t), crease)), restLength, 1e-10);
  }
});
