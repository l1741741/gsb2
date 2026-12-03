import test from 'node:test';
import assert from 'node:assert/strict';
import {
  formatTimecode,
  frameIndexAt,
  intervalsOverlap,
  isActive,
  parseTimecode,
} from '../src/time.js';

test('时间码解析支持逗号/点分隔与 mm:ss 简写，并补齐毫秒位', () => {
  assert.equal(parseTimecode('00:00:01,000'), 1000);
  assert.equal(parseTimecode('01:02:03.4'), 3_723_400);
  assert.equal(parseTimecode('12:34,567'), 754_567);
  assert.equal(parseTimecode('  00:00:00,040 '), 40);
});

test('时间码格式化与解析互逆', () => {
  for (const ms of [0, 1, 999, 60_000, 3_600_000, 3_723_400]) {
    assert.equal(parseTimecode(formatTimecode(ms)), ms);
  }
  assert.equal(formatTimecode(40), '00:00:00,040');
});

test('非法时间码报错', () => {
  assert.throws(() => parseTimecode('1:2:3'), /无法识别/);
  assert.throws(() => parseTimecode('00:00'), /无法识别/);
  assert.throws(() => parseTimecode('abc'), /无法识别/);
});

test('生效判定是半开区间：t === end 时已失效，t === start 时生效', () => {
  const interval = { start: 1000, end: 2000 };
  assert.equal(isActive(interval, 999), false);
  assert.equal(isActive(interval, 1000), true);
  assert.equal(isActive(interval, 1999), true);
  assert.equal(isActive(interval, 2000), false);
});

test('end 为 null 表示持续到片尾', () => {
  const zone = { start: 5000, end: null };
  assert.equal(isActive(zone, 4999), false);
  assert.equal(isActive(zone, 5000), true);
  assert.equal(isActive(zone, 99_999_999), true);
});

test('端点交接的两个半开区间不共享任何时刻，也不会多占一帧', () => {
  const first = { start: 0, end: 1000 };
  const second = { start: 1000, end: 2000 };
  assert.equal(intervalsOverlap(first, second), false);
  assert.equal(isActive(first, 1000), false);
  assert.equal(isActive(second, 1000), true);

  // 25fps 下第 25 帧从 1000ms 开始：前一区间止于第 24 帧，后一区间起于第 25 帧。
  assert.equal(frameIndexAt(999, 25), 24);
  assert.equal(frameIndexAt(1000, 25), 25);
});
