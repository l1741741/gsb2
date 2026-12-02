import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createCamera, projectPoint, screenRay, frameCamera, cameraBasis,
} from '../src/core/camera.js';
import { pickFace } from '../src/core/picking.js';
import { createModel, resolveSeed } from '../src/core/model.js';
import { buildSampleDescriptors } from '../src/core/samples.js';
import { sub3, add3, scale3, dot3, len3 } from '../src/core/math.js';

test('投影与屏幕射线互为逆变换：像素射线经过原世界点', () => {
  const cam = createCamera({ yaw: 0.83, pitch: 0.47, distance: 130, target: [2, -3, 5] });
  const p = [12.5, -7.25, 3.5];
  const w = 1024, h = 768;
  const proj = projectPoint(cam, p, w, h);
  assert.ok(proj);
  const ray = screenRay(cam, proj.x, proj.y, w, h);
  const wvec = sub3(p, ray.origin);
  const t = dot3(wvec, ray.dir);
  const closest = add3(ray.origin, scale3(ray.dir, t));
  assert.ok(len3(sub3(p, closest)) < 1e-6, '射线应穿过投影点对应的世界坐标');
  assert.ok(t > 0);
});

test('frameCamera 把模型包围盒纳入视口，相机基向量正交', () => {
  const sample = buildSampleDescriptors().find((s) => s.id === 'hole-casting');
  const model = createModel(sample.descriptor);
  const cam = createCamera();
  frameCamera(cam, model, 1280, 800);
  assert.ok(cam.distance > 0);
  const { forward, right, up } = cameraBasis(cam);
  assert.ok(Math.abs(dot3(forward, right)) < 1e-12);
  assert.ok(Math.abs(dot3(forward, up)) < 1e-12);
  assert.ok(Math.abs(dot3(right, up)) < 1e-12);
  const c = model.bounds.center;
  assert.ok(projectPoint(cam, c, 1280, 800) !== null);
});

test('从俯视视角射线拾取到的正是标签指定的起始面', () => {
  const sample = buildSampleDescriptors().find((s) => s.id === 'chamfer-edge');
  const model = createModel(sample.descriptor);
  const seed = resolveSeed(model, { label: 'top' });
  const node = model.nodeById.get(seed.nodeId);
  const c = [
    node.faceCentroid[seed.face * 3],
    node.faceCentroid[seed.face * 3 + 1],
    node.faceCentroid[seed.face * 3 + 2],
  ];
  const cam = createCamera({ yaw: 0.7, pitch: 1.15, distance: 200, target: [0, 0, 10] });
  const proj = projectPoint(cam, c, 1280, 800);
  const ray = screenRay(cam, proj.x, proj.y, 1280, 800);
  const hit = pickFace(model, ray);
  assert.ok(hit, '应命中某个面');
  assert.equal(hit.nodeId, seed.nodeId);
  assert.equal(hit.face, seed.face, '俯视顶面时射线首先命中种子三角面');
});
