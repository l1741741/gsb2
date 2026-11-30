import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildEnvelope, dbToLinear, linearToDb, gainAt, regionGainAt,
  envelopeColumns, envelopeSegments, sliceEnvelope, normaliseOptions, EnvelopeError,
} from '../src/envelope.js';

const OPTIONS = { depthDb: -12, attack: 0.02, hold: 0.2, release: 0.3 };
const SR = 1000;

function dbAt(envelope, seconds, { clamp = true } = {}) {
  const frame = Math.round(seconds * SR);
  const index = clamp ? Math.min(envelope.frames - 1, frame) : frame;
  return linearToDb(envelope.gains[index]);
}

test('a single region has attack, hold and release at the exact levels', () => {
  const env = buildEnvelope(SR * 5, SR, [{ start: 1, end: 2 }], OPTIONS);
  assert.ok(Math.abs(dbAt(env, 0.5)) < 0.01, 'before: 0 dB');
  assert.ok(dbAt(env, 1.01) > -12 && dbAt(env, 1.01) < 0, 'inside attack');
  assert.ok(Math.abs(dbAt(env, 1.5) + 12) < 0.01, 'held at depth');
  assert.ok(Math.abs(dbAt(env, 2.15) + 12) < 0.01, 'hold extends past speech end');
  assert.ok(dbAt(env, 2.35) > -12 && dbAt(env, 2.35) < 0, 'inside release');
  assert.ok(Math.abs(dbAt(env, 2.7)) < 0.01, 'recovered');
});

test('overlap plus a short pause produces exactly one dip', () => {
  const env = buildEnvelope(SR * 6, SR, [
    { start: 1, end: 2 },
    { start: 1.5, end: 2.5 },
    { start: 2.6, end: 3 }, // 0.1 s pause < hold 0.2 s -> bridged
  ], OPTIONS);
  assert.equal(env.regions.length, 1);
  let dips = 0;
  let inside = false;
  for (let frame = 0; frame < env.frames; frame += 1) {
    const ducked = env.gains[frame] < dbToLinear(-6);
    if (ducked && !inside) dips += 1;
    inside = ducked;
  }
  assert.equal(dips, 1);
});

test('separate regions with a long pause each duck once', () => {
  const env = buildEnvelope(SR * 8, SR, [{ start: 1, end: 2 }, { start: 4, end: 5 }], OPTIONS);
  assert.equal(env.regions.length, 2);
  assert.equal(envelopeSegments(env).filter((s) => s.kind === 'attack').length, 2);
});

test('segments carry absolute attack, hold and release times', () => {
  const env = buildEnvelope(SR * 5, SR, [{ start: 1, end: 2 }], OPTIONS);
  const segments = envelopeSegments(env);
  assert.deepEqual(segments.map((s) => s.kind), ['attack', 'hold', 'release']);
  const [attack, hold, release] = segments;
  assert.ok(Math.abs(attack.end - 1.02) < 1e-9);
  assert.ok(Math.abs(hold.start - 1.02) < 1e-9);
  assert.ok(Math.abs(hold.end - 2.2) < 1e-9);
  assert.ok(Math.abs(release.start - 2.2) < 1e-9);
  assert.ok(Math.abs(release.end - 2.5) < 1e-9);
});

test('gainAt matches the sampled frame grid', () => {
  const env = buildEnvelope(SR * 5, SR, [{ start: 1, end: 2 }], OPTIONS);
  for (const t of [0.5, 1.01, 1.5, 2.15, 2.35, 3]) {
    assert.ok(Math.abs(linearToDb(gainAt(t, env.regions, OPTIONS)) - dbAt(env, t)) < 1e-6, `at ${t}`);
  }
});

test('sliceEnvelope keeps absolute timing and reports its offset', () => {
  const env = buildEnvelope(SR * 5, SR, [{ start: 1, end: 2 }], OPTIONS);
  const slice = sliceEnvelope(env, 1500, 2000);
  assert.equal(slice.offsetFrames, 1500);
  assert.equal(slice.frames, 500);
  assert.ok(Math.abs(slice.offsetSeconds - 1.5) < 1e-9);
  assert.ok(Math.abs(slice.gains[0] - env.gains[1500]) < 1e-12);
});

test('envelopeColumns report the minimum gain per window', () => {
  const env = buildEnvelope(SR * 3, SR, [{ start: 1, end: 2 }], OPTIONS);
  const columns = envelopeColumns(env, 0.1);
  assert.equal(columns.length, 30);
  const atPlateau = columns.find((column) => Math.abs(column.start - 1.5) < 1e-9);
  assert.ok(atPlateau.minDb < -11.9);
  assert.ok(atPlateau.minDb <= atPlateau.maxDb);
});

test('zero attack snaps to the ducked level immediately', () => {
  const env = buildEnvelope(SR * 3, SR, [{ start: 1, end: 2 }], { ...OPTIONS, attack: 0 });
  assert.ok(Math.abs(dbAt(env, 1.001) + 12) < 0.01);
});

test('an attack longer than the region stays continuous and never overshoots', () => {
  const env = buildEnvelope(SR * 4, SR, [{ start: 1, end: 1.1 }], { depthDb: -12, attack: 2, hold: 0, release: 0.5 });
  assert.ok(env.minGain >= dbToLinear(-12) - 1e-9, 'never below the requested depth');
  assert.ok(env.minGain < 1);
  // The ramp runs through the short region instead of snapping, so the curve has
  // no jump at the hold end: compare the frames either side of 1.1 s.
  const before = env.gains[Math.round(1.099 * SR)];
  const after = env.gains[Math.round(1.101 * SR)];
  assert.ok(Math.abs(linearToDb(before) - linearToDb(after)) < 0.1, 'no discontinuity at the hold end');
  // No hold band: the attack is still descending where the hold would have been.
  const segments = envelopeSegments(env);
  assert.equal(segments.filter((segment) => segment.kind === 'hold').length, 0);
  const release = segments.find((segment) => segment.kind === 'release');
  assert.ok(release, 'release exists');
  assert.ok(Math.abs(release.start - (1 + 2)) < 1e-9, 'release begins when the attack finishes');
});

test('segments mirror the gain curve at their own boundaries', () => {
  const env = buildEnvelope(SR * 6, SR, [{ start: 1, end: 1.1 }], { depthDb: -12, attack: 2, hold: 0.2, release: 0.5 });
  for (const segment of envelopeSegments(env)) {
    const startDb = linearToDb(env.gains[Math.min(env.frames - 1, Math.round(segment.start * SR))]);
    assert.ok(Math.abs(startDb - segment.fromDb) < 0.15, `${segment.kind} fromDb matches the curve`);
  }
});

test('depth 0 dB means no ducking at all', () => {
  const env = buildEnvelope(SR * 3, SR, [{ start: 1, end: 2 }], { ...OPTIONS, depthDb: 0 });
  assert.ok(env.gains.every((gain) => gain === 1));
  assert.equal(envelopeSegments(env).length, 0);
});

test('a region past the timeline end is clamped, not dropped', () => {
  const env = buildEnvelope(SR * 3, SR, [{ start: 2.8, end: 5 }], OPTIONS);
  assert.equal(env.regions.length, 1);
  assert.ok(dbAt(env, 2.9) < -10);
});

test('rejects impossible parameters', () => {
  assert.throws(() => buildEnvelope(1.5, 100, [], OPTIONS), /non-negative integer/);
  assert.throws(() => buildEnvelope(100, 0, [], OPTIONS), /sampleRate/);
  assert.throws(() => regionGainAt(0, { start: 1, end: 2 }, normaliseOptions({ depthDb: 5 })), /depthDb/);
  assert.throws(() => regionGainAt(0, { start: 1, end: 2 }, normaliseOptions({ attack: -1 })), /attack/);
  assert.throws(() => envelopeColumns(buildEnvelope(100, 100, [], OPTIONS), 0), EnvelopeError);
  assert.throws(() => buildEnvelope(100, 100, [], { depthDb: -500 }), /depthDb/);
});
