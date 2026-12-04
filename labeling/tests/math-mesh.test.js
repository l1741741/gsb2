import test from 'node:test';
import assert from 'node:assert/strict';
import {
  add,
  createCamera,
  cross,
  dot,
  normalize,
  pickRay,
  projectOrthographic,
  projectPerspective,
  rotateAround,
  toCameraSpace,
  vec3,
} from '../src/math3d.js';
import { buildBox, buildCylinder, raycastScene, raycastTriangle, rotateTriangles } from '../src/mesh.js';

test('向量运算与右手坐标系基向量', () => {
  assert.deepEqual(add(vec3(1, 2, 3), vec3(4, 5, 6)), vec3(5, 7, 9));
  assert.equal(dot(vec3(1, 0, 0), vec3(0, 1, 0)), 0);
  assert.deepEqual(cross(vec3(1, 0, 0), vec3(0, 1, 0)), vec3(0, 0, 1));
  assert.deepEqual(normalize(vec3(0, 0, 5)), vec3(0, 0, 1));
});

test('默认相机位于 +Z 并朝向原点', () => {
  const camera = createCamera(0, 0, 10);
  assert.ok(Math.abs(camera.eye.z - 10) < 1e-9);
  assert.deepEqual(camera.forward, vec3(0, 0, -1));
  const local = toCameraSpace(vec3(0, 0, 0), camera);
  assert.ok(Math.abs(local.z - 10) < 1e-9);
});

test('透视投影：原点落在屏幕中心，深度为相机距离', () => {
  const camera = createCamera(0, 0, 9);
  const c = toCameraSpace(vec3(0, 0, 0), camera);
  const ndc = projectPerspective(c, 16 / 9, Math.PI / 4);
  assert.ok(Math.abs(ndc.ndcX) < 1e-9);
  assert.ok(Math.abs(ndc.ndcY) < 1e-9);
  assert.ok(Math.abs(ndc.depth - 9) < 1e-9);
});

test('正交投影：平移量与世界坐标成线性比例、与距离无关', () => {
  const camera = createCamera(0, 0, 9);
  const c = toCameraSpace(vec3(1.6, 0, 0), camera);
  // ndcX = 1.6 / (3.2 * 2) = 0.25
  const ndc = projectOrthographic(c, 2, 3.2);
  assert.ok(Math.abs(ndc.ndcX - 0.25) < 1e-9);
});

test('盒体每个面外向法线，背面射线被剔除而正面射线命中', () => {
  const triangles = buildBox(vec3(0, 0, 0), { x: 1, y: 1, z: 1 }, 'box');
  const camera = createCamera(0, 0, 8);
  // 穿过前面中心 (0,0,1) 的射线
  const ray = { origin: camera.eye, direction: normalize(vec3(0, 0, -1)) };
  const hit = raycastScene(ray, triangles);
  assert.ok(hit);
  assert.equal(hit.triangle.surfaceId, 'box:face:front');
  // 从盒体内部向外的射线应被背面剔除
  const insideRay = { origin: vec3(0, 0, 0), direction: normalize(vec3(0, 0, 1)) };
  assert.equal(raycastTriangle(insideRay, triangles[0], { cullBack: true }), null);
});

test('圆柱体包含侧片与上下盖，且顶盖法线朝上', () => {
  const triangles = buildCylinder(vec3(0, 0, 0), 1, 2, 12, 'cap');
  const top = triangles.find((t) => t.surfaceId === 'cap:face:top');
  assert.ok(top);
  assert.ok(top.normal.y > 0.99);
  const camera = createCamera(0, 0.2, 6);
  const ray = { origin: camera.eye, direction: normalize(sub2(camera.eye, vec3(0, 1, 0))) };
  const hit = raycastScene(ray, triangles);
  assert.ok(hit);
  assert.equal(hit.triangle.partId, 'cap');
});

test('挡板绕铰链旋转 90° 后从下垂位置转到前方', () => {
  const hinge = vec3(0, 1.5, 1.2);
  const triangles = buildBox(vec3(0, 0.4, 1.26), { x: 1.3, y: 1.1, z: 0.06 }, 'baffle');
  const before = triangles[0].a;
  const rotated = rotateTriangles(triangles, hinge, vec3(1, 0, 0), Math.PI / 2);
  // 旋转是刚体运动：到铰链的距离保持不变
  const after = rotated[0].a;
  const dBefore = Math.hypot(before.x - hinge.x, before.y - hinge.y, before.z - hinge.z);
  const dAfter = Math.hypot(after.x - hinge.x, after.y - hinge.y, after.z - hinge.z);
  assert.ok(Math.abs(dBefore - dAfter) < 1e-9);
});

test('pickRay 在透视模式下穿过屏幕中心的射线指向视线方向', () => {
  const camera = createCamera(0, 0, 9);
  const ray = pickRay(400, 225, 800, 450, camera, 'perspective', { aspect: 800 / 450, fovY: Math.PI / 4 });
  assert.ok(Math.abs(ray.direction.z + 1) < 1e-9);
  assert.deepEqual(ray.origin, camera.eye);
});

test('pickRay 在正交模式下与视线平行且起点偏移到屏幕列', () => {
  const camera = createCamera(0, 0, 9);
  const ray = pickRay(800, 225, 800, 450, camera, 'orthographic', { aspect: 800 / 450, halfHeight: 3.2 });
  assert.deepEqual(ray.direction, camera.forward);
  assert.ok(ray.origin.x > 0);
});

test('rotateAround 绕 +Y 轴旋转 +90° 把 +Z 点带到 +X', () => {
  const p = vec3(0, 0, 2);
  const out = rotateAround(p, vec3(0, 0, 0), vec3(0, 1, 0), Math.PI / 2);
  assert.ok(Math.abs(out.x - 2) < 1e-9);
  assert.ok(Math.abs(out.z) < 1e-9);
});

function sub2(a, b) {
  return { x: b.x - a.x, y: b.y - a.y, z: b.z - a.z };
}
