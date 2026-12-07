import test from 'node:test';
import assert from 'node:assert/strict';
import { SoftwareRenderer, FrameBuffer, fitCamera, SHADE_CORNER, SHADE_FLAT } from '../src/raster.js';
import { analyzeSmoothing } from '../src/smoothing.js';
import { creaseWall, tripod } from '../src/samples.js';
import { projectEdges, pickEdge } from '../src/overlay.js';
import { lambert } from '../src/lighting.js';

test('帧缓冲默认清空，ID 与深度缓冲就位', () => {
  const fb = new FrameBuffer(16, 8);
  fb.clear();
  assert.equal(fb.ids.length, 128);
  assert.ok(fb.ids.every((id) => id === -1));
  assert.equal(fb.pick(0, 0), -1);
  assert.equal(fb.pick(-1, 0), -1);
});

test('光栅化后有效面覆盖像素并可通过 ID 缓冲拾取', () => {
  const { mesh } = creaseWall();
  analyzeSmoothing(mesh, { thresholdDeg: 30 });
  const renderer = new SoftwareRenderer(240, 180);
  const camera = fitCamera(mesh, 240, 180);
  const buffer = renderer.rasterize(mesh, camera);
  const covered = [...buffer.ids].filter((id) => id >= 0);
  assert.ok(covered.length > 100, '模型应覆盖可观数量的像素');
  assert.ok(covered.every((id) => mesh.faces[id].kind !== 'degenerate'));
  // 找一个已覆盖像素，拾取结果必须等于该像素写入的面
  const idx = buffer.ids.findIndex((id) => id >= 0);
  const x = idx % 240;
  const y = Math.floor(idx / 240);
  assert.equal(buffer.pick(x, y), buffer.ids[idx]);
});

test('平面与角点着色模式输出不同像素（斜切处存在渐变）', () => {
  const { mesh } = creaseWall();
  const analysis = analyzeSmoothing(mesh, { thresholdDeg: 30 });
  const camera = fitCamera(mesh, 240, 180);

  const flat = new SoftwareRenderer(240, 180);
  flat.shadeMode = SHADE_FLAT;
  flat.rasterize(mesh, camera);

  const corner = new SoftwareRenderer(240, 180);
  corner.shadeMode = SHADE_CORNER;
  corner.rasterize(mesh, camera);

  let differences = 0;
  const a = flat.buffer.image.data;
  const b = corner.buffer.image.data;
  for (let i = 0; i < a.length; i += 4) {
    if (Math.abs(a[i] - b[i]) + Math.abs(a[i + 1] - b[i + 1]) > 8) differences++;
  }
  assert.ok(differences > 20, '角点着色应在折角附近产生与平面着色不同的像素');
  assert.ok(analysis.stats.sectorCount > 0);
});

test('转动灯光改变亮度但不改变深度与面 ID', () => {
  const { mesh } = creaseWall();
  analyzeSmoothing(mesh, { thresholdDeg: 30 });
  const camera = fitCamera(mesh, 200, 150);
  const r1 = new SoftwareRenderer(200, 150);
  r1.lightDir = [0, 1, 0];
  r1.rasterize(mesh, camera);
  const r2 = new SoftwareRenderer(200, 150);
  r2.lightDir = [0, -1, 0];
  r2.rasterize(mesh, camera);
  assert.deepEqual([...r1.buffer.ids], [...r2.buffer.ids]);
  assert.deepEqual([...r1.buffer.depth], [...r2.buffer.depth]);
  assert.notDeepEqual([...r1.buffer.image.data], [...r2.buffer.image.data]);
});

test('非流形模型同样可渲染，三面共边的面都能被拾取', () => {
  const { mesh } = tripod();
  analyzeSmoothing(mesh, { thresholdDeg: 30 });
  const renderer = new SoftwareRenderer(220, 220);
  const camera = fitCamera(mesh, 220, 220);
  renderer.rasterize(mesh, camera);
  const picked = new Set([...renderer.buffer.ids].filter((id) => id >= 0));
  assert.ok(picked.size >= 2, '至少两个鳍片应可见');
});

test('屏幕边线段可被近距离拾取，非流形边 key 正确', () => {
  const { mesh, nonManifoldEdge } = tripod();
  analyzeSmoothing(mesh, { thresholdDeg: 30 });
  const renderer = new SoftwareRenderer(220, 220);
  const camera = fitCamera(mesh, 220, 220);
  const segments = projectEdges(mesh, renderer, camera);
  const target = segments.find((s) => s.key === `${nonManifoldEdge[0]}-${nonManifoldEdge[1]}`);
  assert.ok(target);
  const midX = (target.p0.x + target.p1.x) / 2;
  const midY = (target.p0.y + target.p1.y) / 2;
  assert.equal(pickEdge(segments, midX, midY, 8).key, target.key);
  assert.equal(pickEdge(segments, -9999, -9999, 8), null);
});

test('lambert 亮度在 0..1 之间，空法线返回 null', () => {
  assert.equal(lambert(null, [0, 1, 0]), null);
  const lit = lambert([0, 1, 0], [0, 1, 0]);
  assert.ok(lit > 0.99 && lit <= 1);
  const dark = lambert([0, 1, 0], [0, -1, 0]);
  assert.ok(Math.abs(dark - 0.15) < 1e-12);
});
