import test from 'node:test';
import assert from 'node:assert/strict';
import { planRedaction } from '../src/intervals.js';

const RATE = 1000; // 1 sample per millisecond keeps the arithmetic readable.

function plan(markers, { sampleCount = 10_000, sampleRate = RATE, defaultReplacement = 'silence' } = {}) {
  return planRedaction(markers, { sampleRate, sampleCount, defaultReplacement });
}

test('converts a normal millisecond interval to an exact sample span', () => {
  const result = plan([{ id: 'a', startMs: 1000, endMs: 2000 }]);
  const marker = result.markers[0];

  assert.equal(marker.status, 'applied');
  assert.equal(marker.startSample, 1000);
  assert.equal(marker.endSample, 2000);
  assert.equal(marker.boundaryStart, false);
  assert.equal(marker.boundaryEnd, false);
  assert.equal(result.patches.length, 1);
  assert.equal(result.patches[0].replacement, 'silence');
});

test('rounds the mask outward so fractional milliseconds never shrink the interval', () => {
  const result = plan([{ id: 'fractional', startMs: 100.4, endMs: 100.6 }], { sampleRate: 1000, sampleCount: 10_000 });
  const marker = result.markers[0];

  // floor(100.4) = 100, ceil(100.6) = 101 — one whole sample, never an empty mask.
  assert.equal(marker.startSample, 100);
  assert.equal(marker.endSample, 101);
  assert.equal(marker.status, 'applied');
});

test('classifies invalid markers separately and does not emit patches for them', () => {
  const result = plan([
    { id: 'reversed', startMs: 500, endMs: 400 },
    { id: 'empty', startMs: 700, endMs: 700 },
    { id: 'nan', startMs: Number.NaN, endMs: 900 },
    { id: 'past-end', startMs: 12_000, endMs: 13_000 },
    { id: 'before-file', startMs: -500, endMs: -10 },
  ], { sampleCount: 10_000 });

  const byId = Object.fromEntries(result.markers.map((marker) => [marker.id, marker]));
  assert.equal(result.summary.invalidMarkers, 5);
  assert.equal(result.summary.appliedMarkers, 0);
  assert.equal(result.patches.length, 0);
  assert.equal(byId.reversed.invalidReason.code, 'reversed-interval');
  assert.equal(byId.empty.invalidReason.code, 'empty-interval');
  assert.equal(byId.nan.invalidReason.code, 'non-finite-time');
  assert.equal(byId['past-end'].invalidReason.code, 'outside-file');
  assert.equal(byId['before-file'].invalidReason.code, 'outside-file');
});

test('rejects an unknown replacement mode instead of silently leaving audio marked', () => {
  assert.throws(
    () => plan([{ id: 'typo', startMs: 10, endMs: 20, replacement: 'beep' }]),
    /unknown replacement "beep"/,
  );
});

test('marks file-edge clamping and boundary contact distinctly', () => {
  const result = plan([
    { id: 'head', startMs: -50, endMs: 100 },
    { id: 'tail', startMs: 9950, endMs: 10_500 },
    { id: 'from-zero', startMs: 0, endMs: 50 },
  ], { sampleCount: 10_000 });

  const [head, tail, fromZero] = result.markers;
  assert.equal(head.startSample, 0);
  assert.equal(head.boundaryStart, true);
  assert.equal(head.clippedStart, true);
  assert.match(head.notes.join(' '), /clamped to sample 0/);

  assert.equal(tail.endSample, 10_000);
  assert.equal(tail.boundaryEnd, true);
  assert.equal(tail.clippedEnd, true);

  assert.equal(fromZero.boundaryStart, true);
  assert.equal(fromZero.clippedStart, false);
  assert.equal(result.summary.boundaryMarkers, 3);
});

test('merges plain overlaps, duplicates and containment into non-overlapping patches', () => {
  const result = plan([
    { id: 'outer', startMs: 1000, endMs: 3000 },
    { id: 'inner', startMs: 1500, endMs: 2000 },
    { id: 'same', startMs: 1000, endMs: 3000 },
    { id: 'touching', startMs: 3000, endMs: 4000 },
    { id: 'overlap-1', startMs: 5000, endMs: 6000 },
    { id: 'overlap-2', startMs: 5500, endMs: 6500 },
  ]);

  // outer/inner/same form one union; touching joins it; the last pair another.
  assert.equal(result.patches.length, 2);
  assert.deepEqual(
    result.patches.map((patch) => [patch.startSample, patch.endSample]),
    [[1000, 4000], [5000, 6500]],
  );
  const types = result.conflicts.map((conflict) => conflict.type).sort();
  assert.ok(types.includes('containment'));
  assert.ok(types.includes('duplicate'));
  assert.ok(types.includes('adjacent'));
  assert.ok(types.includes('overlap'));
  // No patch may overlap another: privacy masks must be disjoint.
  for (let i = 1; i < result.patches.length; i += 1) {
    assert.ok(result.patches[i].startSample >= result.patches[i - 1].endSample);
  }
});

test('reports a replacement-mode conflict and splits the union deterministically', () => {
  const result = plan([
    { id: 'tone-wide', startMs: 1000, endMs: 3000, replacement: 'tone' },
    { id: 'silence-narrow', startMs: 1500, endMs: 2000, replacement: 'silence' },
  ]);

  assert.deepEqual(
    result.patches.map((patch) => [patch.startSample, patch.endSample, patch.replacement]),
    [[1000, 1500, 'tone'], [1500, 2000, 'silence'], [2000, 3000, 'tone']],
  );
  const conflict = result.conflicts.find((entry) => entry.replacements.includes('tone') && entry.replacements.includes('silence'));
  assert.ok(conflict);
  assert.match(conflict.notes.join(' '), /later marker/);
  // The wide marker spans the whole union, so it is cited against all three
  // atoms even though the middle one now belongs to the narrow marker.
  assert.deepEqual(result.markers[0].patchIndexes, [0, 1, 2]);
  assert.deepEqual(result.markers[1].patchIndexes, [1]);
});

test('later marker wins on shared samples regardless of array order', () => {
  const result = plan([
    { id: 'first', startMs: 1000, endMs: 2000, replacement: 'silence' },
    { id: 'second', startMs: 1200, endMs: 1800, replacement: 'tone' },
  ]);
  const inner = result.patches.find((patch) => patch.startSample <= 1200 && patch.endSample >= 1800);
  assert.ok(result.patches.some((patch) => patch.replacement === 'tone'));
  assert.ok(inner);
});

test('uses the default replacement for markers that omit a mode', () => {
  const result = plan([{ id: 'defaulted', startMs: 0, endMs: 100 }], { defaultReplacement: 'tone' });
  assert.equal(result.patches[0].replacement, 'tone');
});

test('reports equations for zero-width converted spans that are non-zero in milliseconds', () => {
  // At 1 Hz, 0.2 ms and 0.8 ms both map to sample 0; floor/ceil gives [0,1).
  const result = plan([{ id: 'sub-sample', startMs: 0.2, endMs: 0.8 }], { sampleRate: 1, sampleCount: 10 });
  assert.equal(result.markers[0].status, 'applied');
  assert.equal(result.markers[0].startSample, 0);
  assert.equal(result.markers[0].endSample, 1);
});

test('an all-zero or negative-only input does not produce patches', () => {
  const result = plan([{ id: 'early', startMs: -100, endMs: 0 }], { sampleCount: 1000 });
  assert.equal(result.markers[0].status, 'invalid');
  assert.equal(result.patches.length, 0);
});

test('rejects a non-array marker list and non-positive sample counts', () => {
  assert.throws(() => planRedaction(null, { sampleRate: 1000, sampleCount: 100 }), /array/);
  assert.throws(() => planRedaction([], { sampleRate: 1000, sampleCount: 0 }), /sampleCount/);
  assert.throws(() => planRedaction([], { sampleRate: 0, sampleCount: 100 }), /sampleRate/);
});

test('flags a marker whose replacement mode was fully overridden by a later marker', () => {
  const result = plan([
    { id: 'early-tone', startMs: 1000, endMs: 2000, replacement: 'tone' },
    { id: 'late-silence', startMs: 1000, endMs: 2000, replacement: 'silence' },
  ]);
  const early = result.markers.find((marker) => marker.id === 'early-tone');
  const late = result.markers.find((marker) => marker.id === 'late-silence');

  assert.equal(early.replacementOverridden, true);
  assert.equal(early.replacementFrames, 0);
  assert.match(early.notes.join(' '), /fully overridden/);
  assert.equal(late.replacementOverridden, false);
  assert.equal(late.replacementFrames, 1000);
  // The audio is still redacted once; only the mode belongs to the later marker.
  assert.equal(result.patches.length, 1);
  assert.equal(result.patches[0].replacement, 'silence');
});

test('counts patch replacement categories and coverage in the summary', () => {
  const result = plan([
    { id: 'a', startMs: 0, endMs: 1000, replacement: 'silence' },
    { id: 'b', startMs: 2000, endMs: 2500, replacement: 'tone' },
  ], { sampleCount: 10_000 });
  assert.equal(result.summary.silencePatches, 1);
  assert.equal(result.summary.tonePatches, 1);
  assert.equal(result.summary.redactedFrames, 1500);
  assert.ok(Math.abs(result.summary.coverageRatio - 0.15) < 1e-12);
});
