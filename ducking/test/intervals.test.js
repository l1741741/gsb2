import test from 'node:test';
import assert from 'node:assert/strict';
import { mergeIntervals, describeMerges, IntervalError } from '../src/intervals.js';
import { parseIntervals } from '../src/intervals-input.js';

test('sorts overlapping and touching intervals into disjoint regions', () => {
  const merged = mergeIntervals([[5, 6], [1, 2], [1.5, 3], [3, 4], [7, 8]]);
  assert.deepEqual(merged, [
    { start: 1, end: 4 },
    { start: 5, end: 6 },
    { start: 7, end: 8 },
  ]);
});

test('bridges a pause shorter than hold but keeps longer pauses separate', () => {
  const intervals = [{ start: 1, end: 2 }, { start: 2.15, end: 3 }, { start: 4, end: 5 }];
  assert.deepEqual(mergeIntervals(intervals, { bridge: 0.25 }), [
    { start: 1, end: 3 },
    { start: 4, end: 5 },
  ]);
  assert.deepEqual(mergeIntervals(intervals), [
    { start: 1, end: 2 },
    { start: 2.15, end: 3 },
    { start: 4, end: 5 },
  ]);
});

test('drops empty intervals and accepts tuple form', () => {
  assert.deepEqual(mergeIntervals([[1, 1], [2, 3], [2, 2]]), [{ start: 2, end: 3 }]);
});

test('rejects malformed intervals with an actionable message', () => {
  assert.throws(() => mergeIntervals('nope'), IntervalError);
  assert.throws(() => mergeIntervals([{ start: 2, end: 1 }]), /ends before it starts/);
  assert.throws(() => mergeIntervals([{ start: '1', end: 2 }]), /finite number/);
  assert.throws(() => mergeIntervals([{ start: 1 }]), /end must be a finite number/);
});

test('describeMerges counts how much time overlap or bridging shared', () => {
  const report = describeMerges([{ start: 1, end: 2 }, { start: 1.5, end: 2.5 }]);
  assert.equal(report.inputIntervals, 2);
  assert.equal(report.mergedIntervals, 1);
  assert.ok(Math.abs(report.sharedDuration - 0.5) < 1e-9);
});

test('parses JSON, tuple, text and millisecond interval inputs', () => {
  assert.deepEqual(parseIntervals('[[1,2],[3,4]]'), [{ start: 1, end: 2 }, { start: 3, end: 4 }]);
  assert.deepEqual(parseIntervals('{"ranges":[[0.5,1]]}'), [{ start: 0.5, end: 1 }]);
  assert.deepEqual(parseIntervals('1.5 2.0\n3,4\n# comment\n'), [
    { start: 1.5, end: 2 }, { start: 3, end: 4 },
  ]);
  assert.deepEqual(parseIntervals('0.100-0.400'), [{ start: 0.1, end: 0.4 }]);
  assert.deepEqual(parseIntervals('100ms-400ms'), [{ start: 0.1, end: 0.4 }]);
  assert.deepEqual(parseIntervals('-0.5--0.1'), [{ start: -0.5, end: -0.1 }]);
  assert.deepEqual(parseIntervals('100ms 400ms'), [{ start: 0.1, end: 0.4 }]);
  assert.deepEqual(parseIntervals('1 2', { unit: 'ms' }), [{ start: 0.001, end: 0.002 }]);
  assert.deepEqual(parseIntervals(''), []);
});

test('reports bad interval text with the offending line', () => {
  assert.throws(() => parseIntervals('1.5\n'), /not a start,end pair/);
  assert.throws(() => parseIntervals('abc 2'), /invalid time "abc"/);
  assert.throws(() => parseIntervals('[[1]]'), /must be \[start, end\]/);
  assert.throws(() => parseIntervals('[oops'), /invalid JSON/);
});
