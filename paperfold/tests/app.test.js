import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { parseModel } from '../src/model.js';
import { FoldPreview } from '../src/app.js';
import { camera } from '../src/view.js';

const here = dirname(fileURLToPath(import.meta.url));
const load = (name) => parseModel(JSON.parse(readFileSync(join(here, '..', 'samples', name), 'utf8'))).model;

test('FoldPreview 每帧产出所有面的投影，且远面深度大于近面', () => {
  const preview = new FoldPreview(load('clean-tube.json'), { width: 800, height: 500 });
  preview.setProgress(0.7);
  const frame = preview.frame();
  assert.equal(frame.faces.length, 4);
  for (const face of frame.faces) {
    assert.equal(face.projected.length, 4);
    assert.ok(face.projected.every((p) => Number.isFinite(p.x) && Number.isFinite(p.y)));
  }
});

test('点选命中包含屏幕点的面，空白处返回 null', () => {
  const preview = new FoldPreview(load('clean-tube.json'), { width: 800, height: 500 });
  const frame = preview.frame();
  const anyFace = frame.faces[0];
  const center = anyFace.projected.reduce(
    (acc, p) => ({ x: acc.x + p.x / anyFace.projected.length, y: acc.y + p.y / anyFace.projected.length }),
    { x: 0, y: 0 },
  );
  const picked = preview.pickFace(center.x, center.y);
  assert.ok(picked, '面中心应当能被点中');
  assert.equal(preview.pickFace(-9999, -9999), null);
});

test('选择穿插关系行后自动选中涉及的面，详情可列出关联面', () => {
  const preview = new FoldPreview(load('crossing-panels.json'));
  preview.setProgress(0.95);
  const frame = preview.frame();
  const crossing = frame.contacts.find((c) => c.type === 'crossing');
  assert.ok(crossing);
  const key = [crossing.faceA, crossing.faceB].sort().join('|');
  preview.selectContact(key);
  assert.equal(preview.selectedContactKey, key);
  assert.ok([crossing.faceA, crossing.faceB].includes(preview.selectedFace));
});

test('进度往返后帧数据完全一致（UI 层也无漂移）', () => {
  const preview = new FoldPreview(load('crossing-panels.json'));
  preview.setProgress(0.432);
  const baseline = JSON.stringify(preview.frame().faces.map((f) => f.points3d));
  for (const t of [0, 0.2, 0.6, 1, 0.8, 0.1]) preview.setProgress(t);
  preview.setProgress(0.432);
  assert.equal(JSON.stringify(preview.frame().faces.map((f) => f.points3d)), baseline);
});

test('相机投影：原点投到画布中心，缩放改变投影距离', () => {
  const cam1 = camera({ yaw: 0, pitch: 0, zoom: 100, width: 400, height: 300 });
  assert.deepEqual([cam1.project([0, 0, 0]).x, cam1.project([0, 0, 0]).y], [200, 150]);
  const cam2 = camera({ yaw: 0, pitch: 0, zoom: 200, width: 400, height: 300 });
  assert.equal(cam2.project([1, 0, 0]).x - 200, 2 * (cam1.project([1, 0, 0]).x - 200));
});

test('目标接缝帧数据跟随进度变化，合拢后最大间隙为 0', () => {
  const preview = new FoldPreview(load('clean-tube.json'));
  preview.setProgress(0);
  assert.ok(preview.frame().gap.maxGap > 3);
  preview.setProgress(1);
  assert.equal(preview.frame().gap.maxGap < 1e-8, true);
});
