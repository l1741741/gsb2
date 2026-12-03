import { test } from 'node:test';
import assert from 'node:assert/strict';
import { motionCoordinate, barrierActiveAt, barrierActiveDuring, mod } from '../src/schedule.js';

test('mod 处理负数', () => {
  assert.equal(mod(-1, 8), 7);
  assert.equal(mod(16, 8), 0);
});

test('sine 运动在 phase=0 时 t=0 位于 range 大端，半周期到小端', () => {
  const motion = { axis: 'y' as const, range: [480, 640] as [number, number], period: 12, phase: 0, mode: 'sine' as const };
  assert.ok(Math.abs(motionCoordinate(motion, 0) - 640) < 1e-9);
  assert.ok(Math.abs(motionCoordinate(motion, 6) - 480) < 1e-9);
  assert.ok(Math.abs(motionCoordinate(motion, 12) - 640) < 1e-9);
});

test('pingpong + phase=周期一半 时 t=0 位于大端，t=半周期到小端', () => {
  const motion = { axis: 'y' as const, range: [470, 660] as [number, number], period: 8, phase: 4, mode: 'pingpong' as const };
  assert.ok(Math.abs(motionCoordinate(motion, 0) - 660) < 1e-9);
  assert.ok(Math.abs(motionCoordinate(motion, 4) - 470) < 1e-9);
  assert.ok(Math.abs(motionCoordinate(motion, 8) - 660) < 1e-9);
  // 线性段中点
  assert.ok(Math.abs(motionCoordinate(motion, 2) - 565) < 1e-9);
});

test('挡板窗口与相位偏移', () => {
  const sched = { period: 8, phase: 0, activeWindows: [{ start: 0, end: 5 }] };
  assert.equal(barrierActiveAt(sched, 0), true);
  assert.equal(barrierActiveAt(sched, 4.99), true);
  assert.equal(barrierActiveAt(sched, 5), false);
  const shifted = { ...sched, phase: 4 };
  // t=4 时本地时间 = (4+4) mod 8 = 0 → 启用
  assert.equal(barrierActiveAt(shifted, 4), true);
  // t=9 时本地时间 = 13 mod 8 = 5 → 恰好收回
  assert.equal(barrierActiveAt(shifted, 9), false);
});

test('barrierActiveDuring 能检出跨步区间与窗口的重叠', () => {
  const sched = { period: 8, phase: 4, activeWindows: [{ start: 0, end: 5 }] };
  // t=8.9→9.0 跨过 B 相位下 t=9 的收回边界，区间前段仍在启用窗
  assert.equal(barrierActiveDuring(sched, 8.9, 9.0), true);
  // 完全落在收回窗 [9,12)
  assert.equal(barrierActiveDuring(sched, 9.2, 9.8), false);
});
