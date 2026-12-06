import test from 'node:test';
import assert from 'node:assert/strict';

import { measureTrack } from '../src/model.js';
import { projectInWindow } from '../src/matching.js';
import { analyzeLap } from '../src/analysis.js';
import { driveSamples, squarePoint, squareTrack } from './fixtures.js';

test('a sample on the wrong parallel leg is reported, and a window around the far leg does not accept it', () => {
  const track = measureTrack(squareTrack({ side: 100 }));
  // Square loop: the top edge (progress 250) is 100 m from the bottom edge
  // (progress 50). A sample 2 m inside the top edge sits 98 m from progress 50.
  const point = squarePoint(100, 250);
  const topSample = { x: point.x, y: point.y - point.ny * 2 };
  const farCandidate = projectInWindow(track, topSample, 50, { minDelta: -10, maxDelta: 10 });
  assert.ok(farCandidate !== null);
  assert.ok(farCandidate!.projection.distance > 90, `distance ${farCandidate!.projection.distance}`);
  // The matcher must treat that as off track, not as a clean match.
  const wrongProgress = analyzeLap(track, {
    id: 'leg',
    label: 'leg',
    samples: driveSamples({ progress: [40, 44, 48, 50], times: [0, 100, 200, 300] }).concat([{ t: 400, x: topSample.x, y: topSample.y }]),
  }).samples.at(-1)!;
  assert.equal(wrongProgress.status, 'off-track');
});

test('the matcher only accepts an on-track sample inside the progress window', () => {
  const track = measureTrack(squareTrack({ side: 100 }));
  const progress: number[] = [];
  const times: number[] = [];
  let t = 0;
  for (let s = -6; s <= 20; s += 2) {
    progress.push(s);
    times.push(t);
    t += 100;
  }
  const samples = driveSamples({ progress, times });
  // Out-of-window sample: a car on the bottom edge cannot be 2 m from the top.
  // Insert it halfway between two normal samples, keeping the timestamp order.
  const topPoint = squarePoint(100, 250);
  samples.splice(2, 0, { t: 50, x: topPoint.x, y: topPoint.y - topPoint.ny * 2 });
  const analysis = analyzeLap(track, { id: 'window', label: 'window', samples });
  const odd = analysis.samples[2]!;
  assert.equal(odd.status, 'off-track');
  assert.ok(odd.distance === null || odd.distance > track.locateDistance - 5);
});

test('a sector skipped by a recording gap is suspect and names the gap', () => {
  const track = measureTrack(squareTrack({ side: 100 }));
  const progress: number[] = [];
  const times: number[] = [];
  let t = 0;
  for (let s = -20; s <= 120; s += 2) {
    progress.push(s);
    times.push(t);
    t += 100;
  }
  const samples = driveSamples({ progress, times });
  // Drop 8 seconds of samples: the car reappears at progress 280. The recording
  // gap skips S2 and S3 without any jump in the car's own reported path.
  const later = driveSamples({
    progress: [282, 284, 286, 288, 290, 292],
    times: [t + 8000, t + 8100, t + 8200, t + 8300, t + 8400, t + 8500],
  });
  samples.push(...later);
  const analysis = analyzeLap(track, { id: 'gap', label: 'gap', samples });
  assert.equal(analysis.status, 'suspect');
  assert.ok(analysis.reasons.some((reason) => /断开|缺少/.test(reason)), analysis.reasons.join(' | '));
  assert.ok(analysis.samples.length === samples.length);
});

test('a cut across the infield breaks the sector sequence and the lap', () => {
  const track = measureTrack(squareTrack({ side: 100 }));
  // Start behind the line, drive the bottom edge, then cut straight across the
  // infield and rejoin on the top edge far ahead. The car really moves 100 m
  // while gaining 200 m of progress, which no racing line can do.
  const before = driveSamples({
    progress: [-20, -16, -12, -8, -4, 0, 4, 8, 12, 16, 20, 24, 28],
    times: [0, 100, 200, 300, 400, 500, 600, 700, 800, 900, 1000, 1100, 1200],
  });
  const after = driveSamples({
    progress: [240, 242, 244, 246, 248, 250, 252],
    times: [1300, 1400, 1500, 1600, 1700, 1800, 1900],
  });
  const analysis = analyzeLap(track, { id: 'cut', label: 'cut', samples: [...before, ...after] });
  assert.equal(analysis.status, 'suspect');
  // A car that reappears on the far side of the infield is 100 m from the
  // centre line; the lap keeps the trajectory but cannot be compared.
  assert.ok(analysis.reasons.some((reason) => /缺少|断开|抄/.test(reason)), analysis.reasons.join(' | '));
  assert.ok(analysis.samples.length === before.length + after.length);
});

test('a pit-lane excursion keeps the trajectory but is not comparable', () => {
  const track = measureTrack(squareTrack({ side: 100 }));
  const series = constantTimedSeries(-20, 420, 2, 100);
  const samples = driveSamples({
    progress: series.progress,
    times: series.times,
    offset: (s) => (s > 120 && s < 260 ? 30 : 0),
  });
  const lap = { id: 'pit', label: 'pit', samples };
  const analysis = analyzeLap(track, lap);
  assert.equal(analysis.samples.length, samples.length);
  assert.equal(analysis.status, 'suspect');
  assert.ok(analysis.reasons.some((reason) => /S2|S3/.test(reason)), analysis.reasons.join(' | '));
});

test('a reversal past the start line still times the lap from the first forward crossing', () => {
  const track = measureTrack(squareTrack({ side: 100 }));
  const series = constantTimedSeries(-20, 420, 2, 100);
  const samples = driveSamples({ progress: series.progress, times: series.times });
  // Insert a short backwards run right after the start: samples move from
  // progress 4 back to -8, then the lap resumes.
  const inserted = samples.filter((sample) => sample.t <= 1200);
  for (let step = 1; step <= 4; step += 1) {
    inserted.push({ t: 1200 + step * 100, x: 10 - step * 4, y: 0 });
  }
  for (const sample of samples.filter((sample) => sample.t > 1200)) {
    inserted.push({ ...sample, t: sample.t + 400 });
  }
  const analysis = analyzeLap(track, { id: 'reverse', label: 'reverse', samples: inserted });
  assert.ok(analysis.startCrossing !== null);
  assert.equal(analysis.startCrossing!.direction, 1);
  assert.ok(analysis.reasons.some((reason) => /倒行|起终线/.test(reason)), analysis.reasons.join(' | '));
  assert.equal(analysis.status, 'suspect');
});

function constantTimedSeries(from: number, to: number, step: number, interval: number): { progress: number[]; times: number[] } {
  const progress: number[] = [];
  const times: number[] = [];
  let t = 0;
  for (let s = from; s <= to + 1e-9; s += step) {
    progress.push(s);
    times.push(t);
    t += interval;
  }
  return { progress, times };
}
