import test from 'node:test';
import assert from 'node:assert/strict';
import { buildBreakChain, buildShortCurtain, loadScene } from '../src/scene.ts';

test('短帘生成器：结点、连接与双挂点结构正确', () => {
  const spec = buildShortCurtain({
    columns: 4,
    rows: 3,
    spacingX: 10,
    spacingY: 12,
    origin: { x: 5, y: 6 },
    hangerId: 'rack',
  });
  assert.equal(spec.nodes.length, 12);
  assert.deepEqual(spec.nodes[0], { x: 5, y: 6 });
  assert.deepEqual(spec.nodes[11], { x: 35, y: 30 });
  // 4x3 网格：横向 3*3=9，纵向 4*2=8。
  assert.equal(spec.links.length, 17);
  assert.equal(spec.pins.length, 2);
  assert.deepEqual(spec.pins.map((pin) => pin.nodeId), [0, 3]);
  assert.ok(spec.links.every((link) => (link.restLength ?? 0) > 0));
});

test('短帘参数非法时拒绝生成', () => {
  assert.throws(
    () => buildShortCurtain({ columns: 1, rows: 3, spacingX: 10, spacingY: 10, origin: { x: 0, y: 0 }, hangerId: 'r' }),
    /2 列/,
  );
});

test('断裂链：两个挂点分别挂在两个挂架上', () => {
  const spec = buildBreakChain({
    segments: 3,
    linkLength: 15,
    origin: { x: 0, y: 0 },
    leftHangerId: 'L',
    rightHangerId: 'R',
    stretchLimit: 1.2,
    breakAfter: 0.2,
  });
  assert.equal(spec.nodes.length, 4);
  assert.equal(spec.links.length, 3);
  assert.deepEqual(spec.pins.map((pin) => pin.target), [
    { kind: 'hanger', hangerId: 'L' },
    { kind: 'hanger', hangerId: 'R' },
  ]);
});

test('loadScene：补齐默认求解参数并拒绝坏结构', () => {
  const base = buildShortCurtain({
    columns: 3,
    rows: 2,
    spacingX: 10,
    spacingY: 10,
    origin: { x: 0, y: 0 },
    hangerId: 'rack',
  });
  const loaded = loadScene(JSON.parse(JSON.stringify(base)));
  assert.equal(loaded.solver.fixedDt, base.solver.fixedDt);
  assert.ok(loaded.solver.shallowPenetrationLimit > 0);

  const bad = JSON.parse(JSON.stringify(base));
  bad.links[0].a = 999;
  assert.throws(() => loadScene(bad), /不存在的结点/);

  const badHanger = JSON.parse(JSON.stringify(base));
  badHanger.hangers[0].keyframes = [];
  assert.throws(() => loadScene(badHanger), /至少需要一个关键帧/);
});
