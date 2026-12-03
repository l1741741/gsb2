import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  polygonSignedArea,
  polygonArea,
  boundingBox,
  rotatePointInBox,
  rotatedBoxSize,
  transformContourToAtlas,
  pointInPolygon,
  pointInRect,
  stableHash01,
} from '../src/geometry.js';

test('鞋带公式计算面积与方向', () => {
  const square = [[0, 0], [1, 0], [1, 1], [0, 1]];
  assert.equal(polygonSignedArea(square), 1); // y 向下坐标系下顺时针为正
  assert.equal(polygonArea([[0, 0], [0, 1], [1, 1], [1, 0]]), 1);
  assert.equal(polygonArea([[0, 0], [1, 0], [2, 0]]), 0); // 共线零面积
  assert.equal(polygonArea([]), 0);
});

test('包围盒正确', () => {
  const bb = boundingBox([[0.2, 1], [3, 0], [2, 4]]);
  assert.deepEqual(
    { minX: bb.minX, minY: bb.minY, maxX: bb.maxX, maxY: bb.maxY },
    { minX: 0.2, minY: 0, maxX: 3, maxY: 4 },
  );
  assert.equal(bb.width, 2.8);
  assert.equal(bb.height, 4);
});

test('90/180/270 旋转保持顶点对应且落在旋转盒内', () => {
  // 规范盒 100×50，取四个角点
  const corners = [[0, 0], [100, 0], [100, 50], [0, 50]];
  const r90 = corners.map(([x, y]) => rotatePointInBox(x, y, 100, 50, 90));
  // 顺时针 90：(x,y) -> (h-y, x)，新盒 50×100
  assert.deepEqual(r90, [[50, 0], [50, 100], [0, 100], [0, 0]]);
  assert.deepEqual(rotatedBoxSize(100, 50, 90), { width: 50, height: 100 });
  assert.deepEqual(rotatedBoxSize(100, 50, 180), { width: 100, height: 50 });
  assert.deepEqual(rotatedBoxSize(100, 50, 270), { width: 50, height: 100 });

  const r180 = corners.map(([x, y]) => rotatePointInBox(x, y, 100, 50, 180));
  assert.deepEqual(r180, [[100, 50], [0, 50], [0, 0], [100, 0]]);

  const r270 = corners.map(([x, y]) => rotatePointInBox(x, y, 100, 50, 270));
  assert.deepEqual(r270, [[0, 100], [0, 0], [50, 0], [50, 100]]);

  // 所有旋转结果都在对应盒范围内
  for (const [deg, w, h] of [[0, 100, 50], [90, 50, 100], [180, 100, 50], [270, 50, 100]]) {
    const pts = corners.map(([x, y]) => rotatePointInBox(x, y, 100, 50, deg));
    for (const [x, y] of pts) {
      assert.ok(x >= -1e-9 && x <= w + 1e-9, `deg ${deg} x=${x} out of ${w}`);
      assert.ok(y >= -1e-9 && y <= h + 1e-9, `deg ${deg} y=${y} out of ${h}`);
    }
  }
  assert.throws(() => rotatePointInBox(1, 2, 10, 10, 45), /unsupported/);
});

test('transformContourToAtlas 平移后坐标正确', () => {
  const contour = [[0, 0], [10, 0], [10, 5], [0, 5]];
  const out = transformContourToAtlas(
    contour,
    { width: 10, height: 5 },
    90,
    { x: 100, y: 200 },
  );
  assert.deepEqual(out.atlasPoints, [[105, 200], [105, 210], [100, 210], [100, 200]]);
  assert.deepEqual(out.rotatedRect, { x: 100, y: 200, width: 5, height: 10 });
});

test('点在多边形/矩形判定', () => {
  const tri = [[0, 0], [10, 0], [0, 10]];
  assert.equal(pointInPolygon(1, 1, tri), true);
  assert.equal(pointInPolygon(9, 9, tri), false);
  assert.equal(pointInPolygon(0, 0, tri), true);
  assert.equal(pointInRect(5, 5, { x: 0, y: 0, width: 10, height: 10 }), true);
  assert.equal(pointInRect(11, 5, { x: 0, y: 0, width: 10, height: 10 }), false);
});

test('稳定哈希同输入同结果且分布在 [0,1)', () => {
  assert.equal(stableHash01('bevel-wall-wide'), stableHash01('bevel-wall-wide'));
  for (const id of ['a', 'b', 'c', 'bevel-corner-oct', 'hall-span-large']) {
    const h = stableHash01(id);
    assert.ok(h >= 0 && h < 1);
  }
  assert.notEqual(stableHash01('a'), stableHash01('b'));
});
