import test from 'node:test';
import assert from 'node:assert/strict';
import { windAccelerationAt } from '../src/wind.ts';
import type { WindPeriod } from '../src/types.ts';

const periods: WindPeriod[] = [
  { start: 1, end: 2, base: { x: 50, y: 0 }, gustAmplitude: 20, gustFrequency: 2 },
];

test('风在时段外为零，时段内为有限值', () => {
  assert.deepEqual(windAccelerationAt(periods, 0.5, 7), { x: 0, y: 0 });
  const inside = windAccelerationAt(periods, 1.25, 7);
  assert.ok(Number.isFinite(inside.x) && Number.isFinite(inside.y));
  assert.deepEqual(windAccelerationAt(periods, 2, 7), { x: 0, y: 0 });
});

test('同一时刻与种子得到完全相同的阵风（确定性）', () => {
  const first = windAccelerationAt(periods, 1.37, 12345);
  const second = windAccelerationAt(periods, 1.37, 12345);
  assert.deepEqual(first, second);
});

test('不同种子产生不同阵风相位', () => {
  const a = windAccelerationAt(periods, 1.37, 1);
  const b = windAccelerationAt(periods, 1.37, 2);
  assert.notDeepEqual(a, b);
});

test('零振幅时返回基准风', () => {
  const steady: WindPeriod[] = [
    { start: 0, end: 5, base: { x: 30, y: 5 }, gustAmplitude: 0, gustFrequency: 0 },
  ];
  assert.deepEqual(windAccelerationAt(steady, 2, 1), { x: 30, y: 5 });
});
