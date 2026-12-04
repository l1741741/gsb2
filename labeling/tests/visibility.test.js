import test from 'node:test';
import assert from 'node:assert/strict';
import { createCamera, vec3 } from '../src/math3d.js';
import { buildBox } from '../src/mesh.js';
import { classifyAll, VISIBILITY } from '../src/visibility.js';
import { projectAnchors, resolveTriangles, resolveAnchors, DEFAULT_VIEW } from '../src/view.js';
import { generateScene } from '../scripts/generate-sample.js';

const VIEWPORT = { width: 960, height: 600 };

function runClassification(scene, view, baffleDeg) {
  const angle = (baffleDeg * Math.PI) / 180;
  const triangles = resolveTriangles(scene, angle);
  const anchors = resolveAnchors(scene, angle);
  const { projections, camera, options } = projectAnchors(anchors, view, VIEWPORT);
  const classifications = classifyAll(
    anchors,
    projections,
    triangles,
    camera,
    VIEWPORT,
    view.mode,
    options,
  );
  return { classifications, map: new Map(classifications.map((c) => [c.anchorId, c])) };
}

test('贴在自身表面的锚点不会被该面误遮（正面密集簇全部可见）', () => {
  const scene = generateScene();
  const { map } = runClassification(scene, { ...DEFAULT_VIEW }, -90);
  for (const id of ['bolt-upper', 'bolt-center', 'bolt-lower']) {
    assert.equal(map.get(id).status, VISIBILITY.VISIBLE, `${id} 应可见`);
  }
});

test('挡板转到前方（0° 关闭）后，密集簇被挡板遮挡并给出遮挡者', () => {
  const scene = generateScene();
  const { map } = runClassification(scene, { ...DEFAULT_VIEW }, 0);
  for (const id of ['bolt-upper', 'bolt-center', 'bolt-lower']) {
    const result = map.get(id);
    assert.equal(result.status, VISIBILITY.OCCLUDED, `${id} 应被遮挡`);
    assert.equal(result.occluder.partId, 'baffle');
  }
});

test('挡板打开后同一机位恢复可见，结果可复现', () => {
  const scene = generateScene();
  const first = runClassification(scene, { ...DEFAULT_VIEW }, -90).map;
  const second = runClassification(scene, { ...DEFAULT_VIEW }, -90).map;
  assert.equal(first.get('bolt-center').status, VISIBILITY.VISIBLE);
  assert.deepEqual(
    [...second.values()].map((c) => [c.anchorId, c.status]),
    [...first.values()].map((c) => [c.anchorId, c.status]),
  );
});

test('绕到背面时正面锚点被主机壳遮挡或出界，后盖锚点可见', () => {
  const scene = generateScene();
  const backView = { ...DEFAULT_VIEW, yaw: Math.PI };
  const { map } = runClassification(scene, backView, -90);
  assert.equal(map.get('rear-cover').status, VISIBILITY.VISIBLE);
  assert.notEqual(map.get('bolt-center').status, VISIBILITY.VISIBLE);
});

test('相机后方的锚点判定为出界', () => {
  // 构造一个位于相机后方的锚点
  const triangles = buildBox(vec3(0, 0, 0), { x: 1, y: 1, z: 1 }, 'box');
  const camera = createCamera(0, 0, 8);
  const anchors = [{
    id: 'behind',
    name: '背后点',
    position: vec3(0, 0, 12), // 相机在 z=8，看向 -z，该点在相机身后
    surfaceId: null,
  }];
  const { projections, options } = projectAnchors(anchors, { ...DEFAULT_VIEW, distance: 8 }, VIEWPORT);
  const [result] = classifyAll(anchors, projections, triangles, camera, VIEWPORT, 'perspective', options);
  assert.equal(result.status, VISIBILITY.OFFSCREEN);
});

test('正交模式下贴面锚点同样不误遮，挡板遮挡同样生效', () => {
  const scene = generateScene();
  const ortho = { ...DEFAULT_VIEW, mode: 'orthographic' };
  const open = runClassification(scene, ortho, -90).map;
  assert.equal(open.get('bolt-upper').status, VISIBILITY.VISIBLE);
  const closed = runClassification(scene, ortho, 0).map;
  assert.equal(closed.get('bolt-upper').status, VISIBILITY.OCCLUDED);
  assert.equal(closed.get('bolt-upper').occluder.partId, 'baffle');
});

test('排除自身表面后仍可被更靠前的其它零件遮挡', () => {
  // 薄前板（锚点贴在其正面）+ 位于相机与前板之间的独立遮挡块。
  // 前板整体在 z=0 附近，遮挡块在更靠近相机的 z=4 处，二者不相交。
  const front = buildBox(vec3(0, 0, 0), { x: 1, y: 1, z: 0.1 }, 'front');
  const occluder = buildBox(vec3(0, 0, 4), { x: 1, y: 1, z: 0.1 }, 'occluder');
  const camera = createCamera(0, 0, 8);
  const anchors = [{
    id: 'a',
    name: '贴面锚点',
    position: vec3(0, 0, 0.101),
    surfaceId: 'front:face:front',
  }];
  const { projections, options } = projectAnchors(anchors, { ...DEFAULT_VIEW, distance: 8 }, VIEWPORT);
  const [result] = classifyAll(
    anchors,
    projections,
    [...front, ...occluder],
    camera,
    VIEWPORT,
    'perspective',
    options,
  );
  assert.equal(result.status, VISIBILITY.OCCLUDED);
  assert.equal(result.occluder.partId, 'occluder');
});

test('排除自身表面后，没有其它零件挡路时保持可见（贴面不误遮）', () => {
  const front = buildBox(vec3(0, 0, 0), { x: 1, y: 1, z: 0.1 }, 'front');
  const camera = createCamera(0, 0, 8);
  const anchors = [{
    id: 'a',
    name: '贴面锚点',
    position: vec3(0, 0, 0.101),
    surfaceId: 'front:face:front',
  }];
  const { projections, options } = projectAnchors(anchors, { ...DEFAULT_VIEW, distance: 8 }, VIEWPORT);
  const [result] = classifyAll(anchors, projections, front, camera, VIEWPORT, 'perspective', options);
  assert.equal(result.status, VISIBILITY.VISIBLE);
});
