import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createCameraForMesh, cameraBasis, projectPoint, screenRay, groupColor, hexToRgb,
} from '../src/view3d.js';
import { buildFixture } from '../src/fixtures.js';

test('相机投影与屏幕射线反投影构成往返', () => {
  const meta = buildFixture('equal-box');
  const cam = createCameraForMesh(meta.mesh);
  const width = 900;
  const height = 700;
  const basis = cameraBasis(cam);

  // 网格中心投影在画面中心附近。
  const center = meta.mesh.bounds;
  const target = cam.target;
  const p = projectPoint(target, basis, width, height, cam.fov);
  assert.ok(Math.abs(p.x - width / 2) < 1e-6);
  assert.ok(Math.abs(p.y - height / 2) < 1e-6);
  assert.equal(p.visible, true);

  // 任意屏幕像素反投影射线，取射线上 t=距离处的点再投影，应回到同一像素。
  for (const [sx, sy] of [[120, 90], [450, 350], [820, 610]]) {
    const ray = screenRay(cam, basis, sx, sy, width, height);
    const point = [
      ray.origin[0] + ray.dir[0] * 30,
      ray.origin[1] + ray.dir[1] * 30,
      ray.origin[2] + ray.dir[2] * 30,
    ];
    const back = projectPoint(point, basis, width, height, cam.fov);
    assert.ok(Math.abs(back.x - sx) < 1e-6, `x roundtrip ${back.x} vs ${sx}`);
    assert.ok(Math.abs(back.y - sy) < 1e-6, `y roundtrip ${back.y} vs ${sy}`);
  }
});

test('Z-up 相机基向量满足右手正交且 Z 轴朝上分量为正', () => {
  const meta = buildFixture('tetra-vertex');
  const cam = createCameraForMesh(meta.mesh, 'z');
  cam.yaw = 0; cam.pitch = 0;
  const b = cameraBasis(cam);
  assert.ok(b.up[2] > 0.99, `相机上方向应接近 +Z，实际 ${b.up}`);
  // right × up ≈ -fwd（相机坐标系约定）。
  const crossRU = [
    b.right[1] * b.up[2] - b.right[2] * b.up[1],
    b.right[2] * b.up[0] - b.right[0] * b.up[2],
    b.right[0] * b.up[1] - b.right[1] * b.up[0],
  ];
  for (let i = 0; i < 3; i += 1) assert.ok(Math.abs(crossRU[i] + b.fwd[i]) < 1e-10);
});

test('面组颜色稳定且为合法 hex', () => {
  assert.equal(groupColor('外壳·+X 面'), groupColor('外壳·+X 面'));
  assert.match(groupColor('槽底'), /^#[0-9a-f]{6}$/i);
  assert.deepEqual(hexToRgb('#ff6b6b'), [255, 107, 107]);
});
