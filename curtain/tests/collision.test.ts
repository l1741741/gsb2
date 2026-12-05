import test from 'node:test';
import assert from 'node:assert/strict';
import {
  classifySweep,
  projectOutOfCircle,
  projectOutOfRect,
  segmentCrossesCircle,
  segmentCrossesRect,
} from '../src/collision.ts';
import type { CircleObstacle, RectObstacle } from '../src/types.ts';

const rect: RectObstacle = { id: 'r', kind: 'rect', x: 100, y: 100, width: 50, height: 60 };
const circle: CircleObstacle = { id: 'c', kind: 'circle', x: 200, y: 200, radius: 30 };
const RADIUS = 2;
const SHALLOW = 8;

test('矩形投影：外部点保持不动，内部点按最浅轴推出', () => {
  const outside = projectOutOfRect({ x: 0, y: 0 }, rect, RADIUS);
  assert.equal(outside.penetration, 0);
  assert.deepEqual(outside.position, { x: 0, y: 0 });

  const inside = projectOutOfRect({ x: 105, y: 130 }, rect, RADIUS);
  assert.equal(inside.position.x, rect.x - RADIUS);
  assert.equal(inside.position.y, 130);
  assert.deepEqual(inside.normal, { x: -1, y: 0 });
});

test('圆形投影：内部点沿圆心方向推出到半径加间隙', () => {
  const result = projectOutOfCircle({ x: 200, y: 190 }, circle, RADIUS);
  assert.ok(result.penetration > 0);
  const distance = Math.hypot(result.position.x - 200, result.position.y - 200);
  assert.ok(Math.abs(distance - 32) < 1e-9);
});

test('线段与矩形：横穿返回 true，外侧平行线返回 false', () => {
  assert.equal(segmentCrossesRect({ x: 80, y: 130 }, { x: 180, y: 130 }, rect, RADIUS), true);
  assert.equal(segmentCrossesRect({ x: 0, y: 0 }, { x: 40, y: 0 }, rect, RADIUS), false);
});

test('线段与圆形：穿圆返回 true，切线外侧返回 false', () => {
  assert.equal(segmentCrossesCircle({ x: 150, y: 200 }, { x: 250, y: 200 }, circle, RADIUS), true);
  assert.equal(segmentCrossesCircle({ x: 150, y: 160 }, { x: 250, y: 160 }, circle, RADIUS), false);
});

test('扫掠分级：整段穿箱为 tunnel，沿棱擦过为 clear', () => {
  const tunnel = classifySweep({ x: 80, y: 130 }, { x: 180, y: 130 }, rect, RADIUS, SHALLOW);
  assert.equal(tunnel, 'tunnel');

  // 两端都在箱外，仅在左棱上接触：不得误报穿透。
  const graze = classifySweep({ x: 90, y: 60 }, { x: 90, y: 200 }, rect, RADIUS, SHALLOW);
  assert.equal(graze, 'clear');
});

test('扫掠分级：浅刺入为 shallow，深刺入为 deep', () => {
  // 膨胀区左边界 x=98；终点 x=99 刺入 1px，浅于 8px 阈值。
  const shallow = classifySweep({ x: 40, y: 130 }, { x: 99, y: 130 }, rect, RADIUS, SHALLOW);
  assert.equal(shallow, 'shallow');
  // 终点 x=120：刺入 22px，超过浅刺入阈值。
  const deep = classifySweep({ x: 40, y: 130 }, { x: 120, y: 130 }, rect, RADIUS, SHALLOW);
  assert.equal(deep, 'deep');
});
