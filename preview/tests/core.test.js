import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { execFileSync } from 'node:child_process';

import { parseProjectInput, SchemaError } from '../src/core/schema.js';
import { buildProjectModels, PoseOutOfRangeError } from '../src/core/model.js';
import { exportPoseAt } from '../src/core/export.js';
import { naiveLookAtFrames } from '../src/core/orientation.js';
import { basisToQuat, quatAngleDeg, quatToEulerYXZDeg, basisToEulerDeg } from '../src/core/vec3.js';

const here = dirname(fileURLToPath(import.meta.url));
const scenesDir = join(here, '..', 'scenes');
const sceneFile = (name) => join(scenesDir, name);

function loadScene(name) {
  const text = readFileSync(sceneFile(name), 'utf8');
  const project = parseProjectInput(text, name);
  const models = buildProjectModels(project);
  return { project, models };
}

function maxEvaluatedStepDeg(model, dt = 0.02) {
  let max = 0;
  let prev = null;
  for (let t = 0; t <= model.plan.duration + 1e-9; t += dt) {
    const pose = model.evaluate(Math.min(t, model.plan.duration));
    const q = pose.orientation.quaternion;
    if (prev) max = Math.max(max, quatAngleDeg(prev, q));
    prev = q;
  }
  return max;
}

test('三个内置场景都能解析、建模并导出完整姿态', () => {
  for (const name of [
    '01-unequal-curves.json',
    '02-pause-hold.json',
    '03-up-degeneracy.json',
  ]) {
    const { project, models } = loadScene(name);
    assert.ok(project.plans.length >= 1, `${name} 至少一个方案`);
    assert.ok(models.length >= 1);
    for (const m of models) {
      const pose = m.evaluate(m.plan.duration * 0.5);
      assert.equal(pose.schema, 'camera-pose/v1');
      assert.equal(pose.position.length, 3);
      assert.equal(pose.orientation.quaternion.length, 4);
      assert.ok(Number.isFinite(pose.orientation.eulerDeg.pitchDeg));
      assert.doesNotThrow(() => JSON.stringify(pose));
    }
  }
});

test('场景一方案 A：按实际弧长计时，移动段速度恒定（不是按控制点个数）', () => {
  const { models } = loadScene('01-unequal-curves.json');
  const a = models.find((m) => m.plan.id === 'A-arc-length');
  assert.ok(a);
  const expectedSpeed = a.track.length / a.schedule.movingTime;
  assert.ok(Math.abs(a.schedule.speedX - expectedSpeed) < 1e-9);

  let moveSamples = 0;
  for (let t = 0; t <= a.plan.duration; t += 0.05) {
    const pose = a.evaluate(t);
    if (pose.timeline.phase === 'move') {
      moveSamples++;
      assert.ok(
        Math.abs(pose.timeline.speedUnitsPerSecond - expectedSpeed) < expectedSpeed * 0.02,
        `t=${t} 速度 ${pose.timeline.speedUnitsPerSecond} 应≈${expectedSpeed}`,
      );
    } else {
      assert.ok(pose.timeline.speedUnitsPerSecond < 1e-6);
    }
  }
  assert.ok(moveSamples > 200);

  // 弧长坐标随时间单调不减。
  let prevProgress = -1;
  for (let t = 0; t <= a.plan.duration; t += 0.1) {
    const p = a.evaluate(t).timeline.progress;
    assert.ok(p >= prevProgress - 1e-9);
    prevProgress = p;
  }
});

test('场景一方案 B：控制点均分计时暴露段间速度差异（对照成立）', () => {
  const { models } = loadScene('01-unequal-curves.json');
  const b = models.find((m) => m.plan.id === 'B-control-points');
  assert.ok(b);
  const speeds = [];
  for (let t = 0; t <= b.plan.duration; t += 0.05) {
    const pose = b.evaluate(t);
    if (pose.timeline.phase === 'move') speeds.push(pose.timeline.speedUnitsPerSecond);
  }
  const min = Math.min(...speeds);
  const max = Math.max(...speeds);
  assert.ok(max / min > 1.8, `控制点计时速度比应明显大于 1，实际 ${(max / min).toFixed(2)}`);
  assert.ok(b.warnings.some((w) => w.includes('速度差异')));
});

test('场景二：所有停顿期间位置严格保持，停顿前后位置连续', () => {
  const { models } = loadScene('02-pause-hold.json');
  for (const m of models) {
    assert.ok(m.schedule.pauseSpans.length >= 2, `${m.plan.id} 应有多个停顿`);
    for (const p of m.schedule.pauseSpans) {
      if (p.hold <= 0) continue;
      const atStart = m.evaluate(p.tStart);
      const atMid = m.evaluate((p.tStart + p.tEnd) / 2);
      const atEnd = m.evaluate(p.tEnd);
      assert.deepEqual(atStart.position, atMid.position, `${m.plan.id} 停顿 ${p.label} 中位置变化`);
      assert.deepEqual(atStart.position, atEnd.position, `${m.plan.id} 停顿 ${p.label} 结束位置变化`);

      const before = m.evaluate(Math.max(0, p.tStart - 0.02));
      const after = m.evaluate(Math.min(m.plan.duration, p.tEnd + 0.02));
      const dBefore = Math.hypot(
        before.position[0] - atStart.position[0],
        before.position[1] - atStart.position[1],
        before.position[2] - atStart.position[2],
      );
      const dAfter = Math.hypot(
        after.position[0] - atEnd.position[0],
        after.position[1] - atEnd.position[1],
        after.position[2] - atEnd.position[2],
      );
      const speed = m.schedule.speedX;
      assert.ok(dBefore < speed * 0.05 + 0.05, `停顿前不连续 d=${dBefore}`);
      assert.ok(dAfter < speed * 0.05 + 0.05, `停顿后不连续 d=${dAfter}`);
    }
  }
});

test('时间求值是纯函数：反复拖动 / 回拖结果一致', () => {
  const { models } = loadScene('03-up-degeneracy.json');
  const m = models[0];
  const a = m.evaluate(6.5);
  m.evaluate(0);
  m.evaluate(20);
  const b = m.evaluate(6.5);
  assert.deepEqual(a.position, b.position);
  assert.deepEqual(a.orientation.quaternion, b.orientation.quaternion);
  assert.deepEqual(a.orientation.eulerDeg, b.orientation.eulerDeg);
});

test('场景二方案 A：join 接合循环首尾位置与朝向一致', () => {
  const { models } = loadScene('02-pause-hold.json');
  const join = models.find((m) => m.plan.id === 'A-join-closed');
  assert.ok(join);
  assert.equal(join.plan.loop.wrap, 'join');
  assert.ok(join.track.closed);
  assert.ok(join.orientation.seam.positionDistance < 1e-6);
  assert.ok(join.orientation.seam.angleDeg < 2, `接缝朝向差 ${join.orientation.seam.angleDeg}°`);
  const q0 = join.evaluate(0).orientation.quaternion;
  const q1 = join.evaluate(join.plan.duration).orientation.quaternion;
  assert.ok(quatAngleDeg(q0, q1) < 2);
});

test('场景二方案 B：jump 跳回是开放路线，首尾位置不同且循环取模可用', () => {
  const { models } = loadScene('02-pause-hold.json');
  const jump = models.find((m) => m.plan.id === 'B-jump-open');
  assert.ok(jump);
  assert.equal(jump.plan.loop.wrap, 'jump');
  assert.ok(jump.orientation.seam.positionDistance > 5);
  const wrapped = jump.evaluate(jump.plan.duration + 2.5, { wrap: true });
  assert.equal(wrapped.wrapped, true);
  assert.ok(Math.abs(wrapped.time - 2.5) < 1e-6);
});

test('场景三：同时检出重合与上方向退化，且我们的朝向全程不翻转（朴素 lookAt 会）', () => {
  const { models } = loadScene('03-up-degeneracy.json');
  const m = models[0];
  const reasons = new Set(m.orientation.intervals.flatMap((iv) => iv.reasons));
  assert.ok(reasons.has('coincident'), '应检出机位与关注点重合区段');
  assert.ok(reasons.has('up-parallel'), '应检出上方向退化区段');

  // 我们的连续框架：相邻采样最大转角很小。
  assert.ok(m.orientation.maxStepDeg < 8, `我们的最大单步 ${m.orientation.maxStepDeg}° 过大`);
  assert.ok(maxEvaluatedStepDeg(m, 0.02) < 15);

  // 朴素固定 up lookAt 在同一数据上存在接近 180° 的翻转步。
  const poses = m.orientation.samples.map((s) => ({ pos: s.pos, target: s.target }));
  const naive = naiveLookAtFrames(poses, m.orientation.upRef);
  let naiveMax = 0;
  for (let i = 1; i < naive.length; i++) {
    naiveMax = Math.max(naiveMax, quatAngleDeg(basisToQuat(naive[i - 1]), basisToQuat(naive[i])));
  }
  assert.ok(naiveMax > 60, `朴素 lookAt 应出现大翻转，实际最大步 ${naiveMax}°`);

  // 关键时刻的可靠性标记。
  let sawCoincident = false;
  let sawUp = false;
  for (let t = 5.6; t <= 7.4; t += 0.02) {
    const rel = m.evaluate(t).reliability;
    if (rel.reasons.includes('coincident')) sawCoincident = true;
    if (rel.reasons.includes('up-parallel')) sawUp = true;
  }
  assert.ok(sawCoincident);
  assert.ok(sawUp);
  // 退化区段内导出的姿态仍然合法有限。
  const p = m.evaluate(6.6);
  assert.ok(p.orientation.quaternion.every(Number.isFinite));
  assert.equal(p.reliability.reliable, false);
});

test('时间越界给出结构化清楚错误；wrap 可取模；导出入口可用', () => {
  const { models } = loadScene('03-up-degeneracy.json');
  const m = models[0];
  assert.throws(
    () => m.evaluate(-0.5),
    (e) => e instanceof PoseOutOfRangeError && e.code === 'OUT_OF_RANGE' && /超出方案时间范围/.test(e.message),
  );
  assert.throws(() => m.evaluate(m.plan.duration + 0.01), /OUT_OF_RANGE|超出/);
  const pose = exportPoseAt(models, m.plan.id, 6.5);
  assert.equal(pose.planId, m.plan.id);
  const again = exportPoseAt(models, m.plan.id, 99, { wrap: true });
  assert.equal(again.wrapped, true);
});

test('schema 接受最简单方案 JSON，并对坏输入给出带路径的错误', () => {
  const minimal = { name: '最简', duration: 10, path: { points: [[0, 1, 0], [10, 1, 0]] } };
  const p = parseProjectInput(minimal);
  assert.equal(p.plans.length, 1);
  assert.equal(p.plans[0].loop.wrap, 'jump'); // 开放路径默认跳回
  assert.equal(p.plans[0].timingMode, 'arc');

  assert.throws(() => parseProjectInput({}), SchemaError);
  assert.throws(() => parseProjectInput({ duration: 1, path: { points: [[0, 0, 0]] } }), /至少需要 2/);
  assert.throws(() => parseProjectInput({ duration: -1, path: { points: [[0, 0, 0], [1, 0, 0]] } }), /duration/);
  assert.throws(() => parseProjectInput('{not json'), /JSON 解析失败/);

  const badPause = {
    duration: 10,
    path: { points: [[0, 0, 0], [1, 0, 0]] },
    pauses: [{ at: { s: 999 }, hold: 1 }],
  };
  assert.throws(() => buildProjectModels(parseProjectInput(badPause)), /弧长|超出/);
});

test('欧拉角约定：纯抬头 90°（视线 +Y）报 pitch≈+90、yaw≈0', () => {
  // 相机从默认看向 -Z 绕右轴 +X 转 +90°：f=(0,1,0)，r=(1,0,0)，u=(0,0,1)。
  const q = basisToQuat({ r: [1, 0, 0], u: [0, 0, 1], f: [0, 1, 0] });
  const e = quatToEulerYXZDeg(q);
  assert.ok(Math.abs(e.pitchDeg - 90) < 1, `pitch=${e.pitchDeg}`);
  assert.ok(Math.abs(e.yawDeg) < 1, `yaw=${e.yawDeg}`);
  assert.ok(Math.abs(e.rollDeg) < 1, `roll=${e.rollDeg}`);

  // 默认姿态（看 -Z、上 +Y）应为全 0。
  const q0 = basisToQuat({ r: [1, 0, 0], u: [0, 1, 0], f: [0, 0, -1] });
  const e0 = quatToEulerYXZDeg(q0);
  assert.deepEqual([e0.yawDeg, e0.pitchDeg, e0.rollDeg], [0, 0, 0]);
});

test('基向量欧拉角：默认姿态全 0；仰视 pitch≈+90；水平航向 yaw 正确', () => {
  const e0 = basisToEulerDeg({ r: [1, 0, 0], u: [0, 1, 0], f: [0, 0, -1] });
  assert.deepEqual([e0.yawDeg, e0.pitchDeg, e0.rollDeg], [0, 0, 0]);
  const eUp = basisToEulerDeg({ r: [1, 0, 0], u: [0, 0, 1], f: [0, 1, 0] });
  assert.ok(Math.abs(eUp.pitchDeg - 90) < 0.01, `pitch=${eUp.pitchDeg}`);
  // 看向 -X（场景二起点方向）时 yaw≈+90。
  const eX = basisToEulerDeg({ r: [0, 0, -1], u: [0, 1, 0], f: [-1, 0, 0] });
  assert.ok(Math.abs(eX.yawDeg - 90) < 0.01, `yaw=${eX.yawDeg}`);
});

test('CLI 导出：成功输出 JSON；越界退出码 2 且输出错误 JSON', () => {
  const cli = join(here, '..', 'scripts', 'export-pose.mjs');
  const scene = sceneFile('03-up-degeneracy.json');
  const okOut = execFileSync('node', [cli, scene, '--time', '6.5'], { encoding: 'utf8' });
  const okJson = JSON.parse(okOut);
  assert.equal(okJson.ok, true);
  assert.equal(okJson.pose.position.length, 3);

  let status = 0;
  let errOut = '';
  let errStd = '';
  try {
    execFileSync('node', [cli, scene, '--time', '99'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (e) {
    status = e.status;
    errOut = e.stdout?.toString() ?? '';
    errStd = e.stderr?.toString() ?? '';
  }
  assert.equal(status, 2);
  const errJson = JSON.parse(errOut);
  assert.equal(errJson.ok, false);
  assert.equal(errJson.error, 'OUT_OF_RANGE');
  assert.match(errStd, /越界|超出/);
});
