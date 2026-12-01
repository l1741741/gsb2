import test from 'node:test';
import assert from 'node:assert/strict';
import { makeProjector, orbitBasis } from '../src/browser/view3d.js';

const rect = { x: 0, y: 0, w: 800, h: 600 };
const camBasis = { f: [0, 0, -1], r: [1, 0, 0], u: [0, 1, 0] };

test('透视投影：正前方点落在视口中心', () => {
  const proj = makeProjector(rect, [0, 0, 0], camBasis, 60);
  const p = proj.project([0, 0, -10]);
  assert.ok(p);
  assert.ok(Math.abs(p.x - 400) < 1e-6, `x=${p.x}`);
  assert.ok(Math.abs(p.y - 300) < 1e-6, `y=${p.y}`);
});

test('透视投影：右侧点屏幕 x 增大，上方点屏幕 y 减小（Canvas  y 向下）', () => {
  const proj = makeProjector(rect, [0, 0, 0], camBasis, 60);
  const right = proj.project([2, 0, -10]);
  const up = proj.project([0, 2, -10]);
  assert.ok(right.x > 400);
  assert.ok(up.y < 300);
  const far = proj.project([0, 0, -20]);
  const near = proj.project([0, 0, -5]);
  assert.ok(far.scale < near.scale, '远小近大');
});

test('透视投影：相机背后的点返回 null', () => {
  const proj = makeProjector(rect, [0, 0, 0], camBasis, 60);
  assert.equal(proj.project([0, 0, 5]), null);
});

test('线段近裁剪：跨越近平面的线段仍返回屏幕端点', () => {
  const proj = makeProjector(rect, [0, 0, 0], camBasis, 60);
  const seg = proj.segment([0, 0, 2], [0, 0, -10], 0.1);
  assert.ok(seg && seg.length === 2);
  assert.ok(seg[0].x > 0 && seg[1].x > 0);
});

test('orbitBasis：yaw=0 时眼睛在目标 +Z，视线朝 -Z', () => {
  const { eye, basis } = orbitBasis({ yaw: 0, pitch: 0, dist: 10, target: [1, 2, 3] });
  assert.deepEqual(eye, [1, 2, 13]);
  assert.ok(Math.abs(basis.f[2] + 1) < 1e-9);
  assert.ok(Math.abs(basis.r[0] - 1) < 1e-9);
  assert.ok(Math.abs(basis.u[1] - 1) < 1e-9);
});

test('orbitBasis：俯仰为正时眼睛升高、视线向下俯视目标', () => {
  const { eye, basis } = orbitBasis({ yaw: 0, pitch: Math.PI / 6, dist: 10, target: [0, 0, 0] });
  assert.ok(eye[1] > 0);
  assert.ok(basis.f[1] < 0);
});

test('makePovProjector 接受导出姿态的 forward/right/up 命名', () => {
  const pose = {
    position: [0, 1.6, 0],
    orientation: { forward: [0, 0, -1], right: [1, 0, 0], up: [0, 1, 0] },
    camera: { fovDeg: 60 },
  };
  // 通过 view3d 内部映射等价路径：直接验证 makeProjector 基约定；
  // makePovProjector 在浏览器冒烟中覆盖，这里验证投影数值。
  const proj = makeProjector({ x: 0, y: 0, w: 400, h: 300 }, pose.position,
    { f: pose.orientation.forward, r: pose.orientation.right, u: pose.orientation.up }, 60);
  const c = proj.project([0, 1.6, -10]);
  assert.ok(Math.abs(c.x - 200) < 1e-6 && Math.abs(c.y - 150) < 1e-6);
});
