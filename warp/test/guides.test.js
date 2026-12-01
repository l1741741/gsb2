import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createGuide, validateGuides, frameCropRect, defaultTargetFor,
  sampleGuideConstraints, guideCanonicalSegment,
} from '../src/guides.js';

test('createGuide 保留标注坐标副本且不被后续修改影响', () => {
  const points = [{ x: 1, y: 2 }, { x: 3, y: 4 }];
  const g = createGuide('h', points, { id: 'H1', target: 0.5 });
  points.push({ x: 9, y: 9 });
  assert.equal(g.points.length, 2);
  assert.equal(g.id, 'H1');
  assert.equal(g.orientation, 'h');
  assert.throws(() => createGuide('x', []), /orientation/);
});

test('方向标签与走向矛盾时校验报错', () => {
  const verticalTrace = [{ x: 100, y: 0 }, { x: 104, y: 300 }];
  const g = createGuide('h', verticalTrace, { id: 'BAD' });
  const result = validateGuides([g], { width: 960, height: 720 });
  assert.ok(result.errors.some((m) => m.includes('方向可能标反')));
});

test('同族折线相交/重叠判定为冲突', () => {
  // 两条共线重叠的横线（目标位置不同）——真实同族直线在照片中不应重合/交叉。
  const a = createGuide('h', [{ x: 0, y: 100 }, { x: 900, y: 120 }], { id: 'H1', target: 0.3 });
  const b = createGuide('h', [{ x: 0, y: 100 }, { x: 900, y: 120 }], { id: 'H2', target: 0.6 });
  const result = validateGuides([a, b], { width: 960, height: 720 });
  assert.ok(result.errors.some((m) => m.includes('相交或重叠')));
  // 两条平行且不接触的线不报相交
  const c = createGuide('h', [{ x: 0, y: 200 }, { x: 900, y: 220 }], { id: 'H3', target: 0.7 });
  const result2 = validateGuides([a, c], { width: 960, height: 720 });
  assert.ok(!result2.errors.some((m) => m.includes('相交或重叠')));
});

test('合理的横纵网格标注通过校验', () => {
  const guides = [
    createGuide('h', [{ x: 0, y: 144 }, { x: 960, y: 150 }], { id: 'H1', target: 0.2 }),
    createGuide('h', [{ x: 0, y: 504 }, { x: 960, y: 510 }], { id: 'H2', target: 0.84 }),
    createGuide('v', [{ x: 96, y: 0 }, { x: 100, y: 720 }], { id: 'V1', target: 0.1 }),
    createGuide('v', [{ x: 864, y: 0 }, { x: 860, y: 720 }], { id: 'V2', target: 0.9 }),
  ];
  const result = validateGuides(guides, { width: 960, height: 720 });
  assert.deepEqual(result.errors, []);
});

test('frameCropRect 只取存在方向的目标范围', () => {
  const hOnly = [
    createGuide('h', [{ x: 0, y: 1 }, { x: 10, y: 1 }], { target: 0.2 }),
    createGuide('h', [{ x: 0, y: 2 }, { x: 10, y: 2 }], { target: 0.84 }),
  ];
  const rect = frameCropRect(hOnly, 0);
  assert.equal(rect.v0, 0.2);
  assert.equal(rect.v1, 0.84);
  assert.equal(rect.u0, 0);
  assert.equal(rect.u1, 1);
  assert.equal(rect.hasH, true);
  assert.equal(rect.hasV, false);

  const both = [
    ...hOnly,
    createGuide('v', [{ x: 1, y: 0 }, { x: 1, y: 10 }], { target: 0.3 }),
    createGuide('v', [{ x: 7, y: 0 }, { x: 7, y: 10 }], { target: 0.7 }),
  ];
  const rect2 = frameCropRect(both, 0.1);
  assert.ok(rect2.u0 < 0.3 && rect2.u1 > 0.7, `u range ${rect2.u0}-${rect2.u1}`);
  assert.ok(rect2.u0 >= 0 && rect2.u1 <= 1);
  const rectNoMargin = frameCropRect(both, 0);
  assert.equal(rectNoMargin.u0, 0.3);
  assert.equal(rectNoMargin.u1, 0.7);
});

test('defaultTargetFor 为新线选择不重叠的目标', () => {
  const existing = [createGuide('h', [{ x: 0, y: 200 }, { x: 10, y: 200 }], { target: 0.5 })];
  const target = defaultTargetFor(existing, 'h', [{ x: 0, y: 500 }, { x: 10, y: 500 }]);
  assert.ok(target > 0.5 && target <= 0.98);
  assert.equal(defaultTargetFor([], 'v', [{ x: 1, y: 0 }]), 0.5);
});

test('sampleGuideConstraints 数量与规范坐标方向正确', () => {
  const h = createGuide('h', [{ x: 0, y: 10 }, { x: 100, y: 12 }], { target: 0.4 });
  const c = sampleGuideConstraints(h, 32);
  assert.equal(c.length, 32);
  assert.ok(c.every((p) => Math.abs(p.v - 0.4) < 1e-9));
  assert.ok(Math.abs(c[0].u - 0) < 1e-9 && Math.abs(c.at(-1).u - 1) < 1e-9);
  const v = createGuide('v', [{ x: 10, y: 0 }, { x: 12, y: 100 }], { target: 0.7 });
  const cv = sampleGuideConstraints(v, 16);
  assert.ok(cv.every((p) => Math.abs(p.u - 0.7) < 1e-9));
  const seg = guideCanonicalSegment(h);
  assert.equal(seg.a.v, 0.4);
});
