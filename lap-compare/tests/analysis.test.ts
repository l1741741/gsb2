import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { parseSession, TrackDataError } from '../src/track.js';
import { measureTrack, wrapDelta, positionAtProgress } from '../src/model.js';
import { analyzeLap, compareLaps, timeAtProgress } from '../src/analysis.js';
import { constantSpeedLap, driveSamples, squareTrack } from './fixtures.js';

const here = dirname(fileURLToPath(import.meta.url));
const dataPath = join(here, '..', '..', 'data', 'demo-session.json');

async function demoSession() {
  const raw = JSON.parse(await readFile(dataPath, 'utf8'));
  return parseSession(raw);
}

test('validates session JSON and reports the first problem with its path', () => {
  const session = parseSession({
    track: {
      name: 'tiny',
      centreLine: [{ x: 0, y: 0 }, { x: 10, y: 0 }, { x: 10, y: 10 }, { x: 0, y: 10 }, { x: 0, y: 0 }],
      startFinish: { from: { x: 0, y: 0 }, to: { x: 0, y: 10 } },
      sectors: [],
    },
    laps: [{ samples: [{ t: 0, x: 0, y: 0 }, { t: 10, x: 1, y: 0 }] }],
  });
  assert.equal(session.track.name, 'tiny');
  assert.equal(session.laps[0]!.id, 'lap-1');

  assert.throws(
    () => parseSession({ track: { centreLine: [], startFinish: { from: { x: 0, y: 0 }, to: { x: 1, y: 0 } }, sectors: [] }, laps: [] }),
    (error: unknown) => error instanceof TrackDataError && /centreLine/.test(error.message),
  );
  assert.throws(
    () => parseSession({
      track: { centreLine: [{ x: 0, y: 0 }, { x: 1, y: 0 }, { x: 1, y: 1 }, { x: 0, y: 0 }], startFinish: { from: { x: 0, y: 0 }, to: { x: 0, y: 1 } }, sectors: [] },
      laps: [{ samples: [{ t: 100, x: 0, y: 0 }, { t: 50, x: 1, y: 0 }] }],
    }),
    (error: unknown) => error instanceof TrackDataError && /strictly increase/.test(error.message),
  );
});

test('measures a square track with progress zero on the start line and ordered sectors', () => {
  const track = measureTrack(squareTrack({ side: 100 }));
  assert.ok(Math.abs(track.totalLength - 400) < 1, `length ${track.totalLength}`);
  assert.deepEqual(track.sectors.map((gate) => gate.id), ['S1', 'S2', 'S3', 'S4']);
  const startPoint = positionAtProgress(track, 0);
  const startMid = { x: (track.startFinish.from.x + track.startFinish.to.x) / 2, y: (track.startFinish.from.y + track.startFinish.to.y) / 2 };
  assert.ok(Math.hypot(startPoint.x - startMid.x, startPoint.y - startMid.y) < 1.5);
  for (const gate of track.sectors) {
    const point = positionAtProgress(track, gate.progress);
    assert.ok(Math.hypot(point.x - gate.midpoint.x, point.y - gate.midpoint.y) < 2, `${gate.id} progress aligns with its midpoint`);
  }
});

test('wrapDelta takes the short way around the closed loop', () => {
  assert.equal(wrapDelta(10, 395, 400), 15);
  assert.equal(wrapDelta(395, 10, 400), -15);
  assert.equal(wrapDelta(200, 0, 400), 200);
});

test('demo session parses, measures, and yields two valid laps plus two suspect laps', async () => {
  const session = await demoSession();
  const track = measureTrack(session.track);
  assert.ok(Math.abs(track.totalLength - 899.3) < 2, `length ${track.totalLength}`);
  assert.deepEqual(track.warnings, []);
  const laps = session.laps.map((lap) => analyzeLap(track, lap));
  const byId = new Map(laps.map((lap) => [lap.lap.id, lap]));
  assert.equal(byId.get('fast')!.status, 'valid');
  assert.equal(byId.get('slow')!.status, 'valid');
  assert.equal(byId.get('pit')!.status, 'suspect');
  assert.equal(byId.get('startwobble')!.status, 'suspect');
  assert.match(byId.get('pit')!.reasons.join(' '), /S2/);
  assert.match(byId.get('startwobble')!.reasons.join(' '), /起终线/);
  // Both valid laps keep a full trajectory.
  for (const id of ['fast', 'slow', 'pit', 'startwobble']) {
    assert.ok(byId.get(id)!.samples.length > 400, `${id} keeps its samples`);
  }
});

test('parallel return leg does not capture outbound samples', async () => {
  const session = await demoSession();
  const track = measureTrack(session.track);
  const fast = analyzeLap(track, session.laps.find((lap) => lap.id === 'fast')!);
  // The demo track has a 24 m parallel return straight. On the outbound side
  // (progress before the hairpin) every matched sample must stay outbound.
  for (const sample of fast.samples) {
    if (sample.u === null) continue;
    const lapProgress = sample.u < 0 ? sample.u + track.totalLength : sample.u;
    // The first 240 m of the loop is the outbound straight.
    if (lapProgress < 230 && lapProgress > 5) {
      assert.ok(sample.distance! < track.locateDistance, 'outbound samples stay on the outbound line');
    }
  }
  // Nothing in the fast lap should be flagged as a jump.
  assert.equal(fast.status, 'valid');
});

test('fast and slow demo laps compare sector by sector with interpolated crossing times', async () => {
  const session = await demoSession();
  const track = measureTrack(session.track);
  const fast = analyzeLap(track, session.laps.find((lap) => lap.id === 'fast')!);
  const slow = analyzeLap(track, session.laps.find((lap) => lap.id === 'slow')!);
  const comparison = compareLaps(fast, slow);
  assert.equal(comparison.comparable, true);
  assert.equal(comparison.blockedReason, null);
  assert.equal(comparison.sectors.length, 6);
  for (const delta of comparison.sectors) {
    assert.ok(Number.isFinite(delta.delta));
    assert.ok(Number.isFinite(delta.compareElapsed));
    assert.ok(Number.isFinite(delta.referenceElapsed));
  }
  // The slow lap is slower everywhere in the middle of the lap by design.
  const total = comparison.lapTimeDelta!;
  assert.ok(total > 2000, `slow lap is slower, delta ${total}`);
});

test('suspect laps never produce deltas against a valid lap', async () => {
  const session = await demoSession();
  const track = measureTrack(session.track);
  const fast = analyzeLap(track, session.laps.find((lap) => lap.id === 'fast')!);
  for (const id of ['pit', 'startwobble']) {
    const suspect = analyzeLap(track, session.laps.find((lap) => lap.id === id)!);
    const comparison = compareLaps(fast, suspect);
    assert.equal(comparison.comparable, false);
    assert.equal(comparison.lapTimeDelta, null);
    assert.equal(comparison.sectors.length, 0);
    assert.match(comparison.blockedReason!, new RegExp(id === 'pit' ? 'S2' : '起终线'));
  }
});

test('timeAtProgress interpolates between samples and is monotone across sectors', async () => {
  const session = await demoSession();
  const track = measureTrack(session.track);
  const fast = analyzeLap(track, session.laps.find((lap) => lap.id === 'fast')!);
  let previous = -Infinity;
  for (const pass of fast.sectors) {
    const at = timeAtProgress(fast, pass.gate.progress - 0.5)!;
    assert.ok(at !== null);
    assert.ok(at.elapsed > previous);
    // The gate sits at a fixed arc-length; the query is half a metre before it.
    // At 30 m/s that is already ~17 ms, so allow a generous tolerance.
    assert.ok(Math.abs(at.elapsed - (pass.elapsed ?? Infinity)) < 60, `progress lookup agrees with gate crossing for ${pass.gate.id}`);
    previous = at.elapsed;
  }
});

test('a stop at the line is timed by the first forward crossing, not the wobble', async () => {
  const session = await demoSession();
  const track = measureTrack(session.track);
  const wobble = analyzeLap(track, session.laps.find((lap) => lap.id === 'startwobble')!);
  // The recording begins behind the line, drives past it, reverses, and only
  // then starts the measured lap. The lap time must come from the final
  // forward crossing, not from the first pass or the reversal.
  assert.ok(wobble.lapTime !== null);
  assert.ok(wobble.lapTime! > 50000, `lap time ${wobble.lapTime}`);
  assert.ok(wobble.reasons.some((reason) => /起终线/.test(reason)));
});


test('a short reverse inside a sector is ignored for timing; the first forward pass scores', () => {
  const track = measureTrack(squareTrack({ side: 100 }));
  // Forward past sector S1 (progress 50), reverse 10 m, then continue.
  const progress: number[] = [];
  let t = 0;
  for (let s = -20; s <= 60; s += 2) { progress.push(s); t += 100; }
  for (let s = 58; s >= 50; s -= 2) { progress.push(s); t += 100; }
  for (let s = 52; s <= 430; s += 2) { progress.push(s); t += 100; }
  const times = progress.map((_, index) => index * 100);
  const samples = driveSamples({ progress, times });
  const analysis = analyzeLap(track, { id: 'reverse-sector', label: 'reverse-sector', samples });
  // The reversal is a note, not a reason: the first forward crossing of each
  // sector still scores and the lap remains comparable.
  assert.equal(analysis.status, 'valid', analysis.reasons.join(' | '));
  assert.ok(analysis.notes.some((note) => /倒行/.test(note)), analysis.notes.join(' | '));
  const s1 = analysis.sectors[0]!;
  assert.equal(s1.forwardCount, 2);
  assert.equal(s1.backwardCount, 1);
  assert.ok(s1.elapsed! < 3500, `S1 timed at the first forward pass, got ${s1.elapsed}`);
});


test('a gateway listed backwards still counts forward crossings in racing direction', () => {
  // Flip every gate's from/to. Timing must be unchanged because gates are
  // re-oriented at load time.
  const flipped = {
    ...squareTrack({ side: 100 }),
    startFinish: { from: squareTrack({ side: 100 }).startFinish.to, to: squareTrack({ side: 100 }).startFinish.from },
    sectors: squareTrack({ side: 100 }).sectors.map((gate) => ({ ...gate, from: gate.to, to: gate.from })),
  };
  const flippedTrack = measureTrack(flipped);
  assert.deepEqual(flippedTrack.warnings, []);
  const series = constantSpeedLap({ side: 100, speed: 20, interval: 100 });
  const samples = driveSamples({ progress: series.progress, times: series.times });
  const analysis = analyzeLap(flippedTrack, { id: 'flipped', label: 'flipped', samples });
  assert.equal(analysis.status, 'valid', analysis.reasons.join(' | '));
  assert.equal(analysis.sectors.length, 4);
  assert.ok(analysis.sectors.every((pass) => pass.crossing !== null));
});
