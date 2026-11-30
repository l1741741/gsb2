import test from 'node:test';
import assert from 'node:assert/strict';
import { mergeIntervals, describeMerges, IntervalError } from '../src/intervals.js';
import { parseIntervals } from '../src/intervals-input.js';

test('sorts overlapping and touching intervals into disjoint regions', () => {
  assert.deepEqual(mergeIntervals([[5, 6], [1, 2], [1.5, 3], [3, 4], [7, 8]]), [
    { start: 1, end: 4 },
    { start: 5, end: 6 },
    { start: 7, end: 8 },
  ]);
});

test('bridges a pause no longer than hold but keeps longer pauses separate', () => {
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
  assert.throws(() => mergeIntervals([{ start: 1, end: 2 }], { bridge: -1 }), /non-negative/);
});

test('describeMerges separates overlap merge from hold bridging', () => {
  const overlap = describeMerges([{ start: 1, end: 2 }, { start: 1.5, end: 2.5 }], { bridge: 0.25 });
  assert.equal(overlap.inputIntervals, 2);
  assert.equal(overlap.mergedByOverlap, 1);
  assert.equal(overlap.mergedWithHoldBridge, 1);
  assert.ok(Math.abs(overlap.overlapSharedDuration - 0.5) < 1e-9);
  assert.ok(Math.abs(overlap.bridgedGapDuration) < 1e-9, 'overlap adds no bridge time');

  const bridged = describeMerges([{ start: 1, end: 1.4 }, { start: 1.5, end: 2 }], { bridge: 0.25 });
  assert.equal(bridged.mergedByOverlap, 2, 'a 0.1 s pause is not an overlap');
  assert.equal(bridged.mergedWithHoldBridge, 1, 'but hold bridges it');
  assert.ok(Math.abs(bridged.overlapSharedDuration) < 1e-9, 'no true overlap');
  assert.ok(Math.abs(bridged.bridgedGapDuration - 0.1) < 1e-9);
});

test('parses JSON, tuple, text, hyphen and millisecond inputs', () => {
  assert.deepEqual(parseIntervals('[[1,2],[3,4]]'), [{ start: 1, end: 2 }, { start: 3, end: 4 }]);
  assert.deepEqual(parseIntervals('[{"start":0.5,"end":1}]'), [{ start: 0.5, end: 1 }]);
  assert.deepEqual(parseIntervals('{"ranges":[[0.5,1]]}'), [{ start: 0.5, end: 1 }]);
  assert.deepEqual(parseIntervals('{"regions":[{"start":1,"end":2}]}'), [{ start: 1, end: 2 }]);
  assert.deepEqual(parseIntervals('1.5 2.0\n3,4\n# comment\n'), [
    { start: 1.5, end: 2 },
    { start: 3, end: 4 },
  ]);
  assert.deepEqual(parseIntervals('0.100-0.400'), [{ start: 0.1, end: 0.4 }]);
  assert.deepEqual(parseIntervals('100ms-400ms'), [{ start: 0.1, end: 0.4 }]);
  assert.deepEqual(parseIntervals('-0.5--0.1'), [{ start: -0.5, end: -0.1 }]);
  assert.deepEqual(parseIntervals('100ms\t400ms'), [{ start: 0.1, end: 0.4 }]);
  assert.deepEqual(parseIntervals('1 2', { unit: 'ms' }), [{ start: 0.001, end: 0.002 }]);
  assert.deepEqual(parseIntervals('1000ms 2000ms', { unit: 's' }), [{ start: 1, end: 2 }]);
  assert.deepEqual(parseIntervals(''), []);
  assert.deepEqual(parseIntervals('\n\n# only comments\n'), []);
});

test('reports bad interval text with the offending line number', () => {
  assert.throws(() => parseIntervals('1.5\n'), /line 1/);
  assert.throws(() => parseIntervals('1 2\nabc 4'), /line 2/);
  assert.throws(() => parseIntervals('abc 2'), /invalid time "abc"/);
  assert.throws(() => parseIntervals('[[1]]'), /must be \[start, end\]/);
  assert.throws(() => parseIntervals('[oops'), /invalid JSON/);
  assert.throws(() => parseIntervals('1 2', { unit: 'furlongs' }), /unit must be/);
});
