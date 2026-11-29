import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildEnvelope, dbToLinear, linearToDb, gainAt, regionGainAt,
  envelopeColumns, envelopeSegments, sliceEnvelope, EnvelopeError,
} from '../src/envelope.js';

const OPTIONS = { depthDb: -12, attack: 0.02, hold: 0.2, release: 0.3 };
const SR = 1000;

function gainDbAt(env, seconds) {
  const frame = Math.round(seconds * env.sampleRate);
  return linearToDb(env.gains[Math.min(env.frames - 1, frame)]);
}

test('a single region has attack, hold and release with exact levels', () => {
  const env = buildEnvelope(SR * 5, SR, [{ start: 1, end: 2 }], OPTIONS);
  assert.ok(Math.abs(gainDbAt(env, 0.5) - 0) < 0.01, 'before region is 0 dB');
  assert.ok(gainDbAt(env, 1.01) > -12 && gainDbAt(env, 1.01) < 0, 'inside attack');
  assert.ok(Math.abs(gainDbAt(env, 1.5) - -12) < 0.01, 'held at depth');
  assert.ok(Math.abs(gainDbAt(env, 2.2) - -12) < 0.01, 'hold extends past region end');
  assert.ok(gainDbAt(env, 2.35) > -12, 'inside release');
  assert.ok(Math.abs(gainDbAt(env, 2.7) - 0) < 0.01, 'recovered after release');
});

test('overlapping or bridged regions produce exactly one dip', () => {
  const env = buildEnvelope(SR * 6, SR, [
    { start: 1, end: 2 },
    { start: 1.5, end: 2.5 },
    { start: 2.6, end: 3 }, // 0.1 s pause < hold 0.2 s -> bridged
  ], OPTIONS);
  assert.equal(env.regions.length, 1);
  // Count troughs in the gain curve: a double duck would show a local max.
  let dips = 0;
  let inside = false;
  for (let f = 0; f < env.frames; f += 1) {
    const isDucked = env.gains[f] < dbToLinear(-6);
    if (isDucked && !inside) dips += 1;
    inside = isDucked;
  }
  assert.equal(dips, 1);
});

test('separate regions with a pause longer than hold each duck once', () => {
  const env = buildEnvelope(SR * 8, SR, [{ start: 1, end: 2 }, { start: 4, end: 5 }], OPTIONS);
  assert.equal(env.regions.length, 2);
  assert.equal(envelopeSegments(env).filter((s) => s.kind === 'attack').length, 2);
});

test('segments describe attack, hold and release with absolute times', () => {
  const env = buildEnvelope(SR * 5, SR, [{ start: 1, end: 2 }], OPTIONS);
  const kinds = envelopeSegments(env).map((s) => s.kind);
  assert.deepEqual(kinds, ['attack', 'hold', 'release']);
  const [attack, hold, release] = envelopeSegments(env);
  assert.ok(Math.abs(attack.end - 1.02) < 1e-9);
  assert.ok(Math.abs(hold.start - 1.02) < 1e-9);
  assert.ok(Math.abs(hold.end - 2.2) < 1e-9);
  assert.ok(Math.abs(release.end - 2.5) < 1e-9);
});

test('gainAt matches the envelope frame grid', () => {
  const env = buildEnvelope(SR * 5, SR, [{ start: 1, end: 2 }], OPTIONS);
  for (const t of [0.5, 1.01, 1.5, 2.2, 2.4, 3]) {
    assert.ok(Math.abs(linearToDb(gainAt(t, env.regions, OPTIONS)) - gainDbAt(env, t)) < 1e-6, `at ${t}`);
  }
});

test('sliceEnvelope keeps absolute timing and offsets frames', () => {
  const env = buildEnvelope(SR * 5, SR, [{ start: 1, end: 2 }], OPTIONS);
  const slice = sliceEnvelope(env, 1500, 2000);
  assert.equal(slice.offsetFrames, 1500);
  assert.equal(slice.frames, 500);
  assert.ok(Math.abs(slice.offsetSeconds - 1.5) < 1e-9);
  assert.ok(Math.abs(linearToDb(slice.gains[0]) - linearToDb(env.gains[1500])) < 1e-12);
});

test('envelopeColumns use minimum gain per window', () => {
  const env = buildEnvelope(SR * 3, SR, [{ start: 1, end: 2 }], OPTIONS);
  const columns = envelopeColumns(env, 0.1);
  assert.equal(columns.length, 30);
  const atPlateau = columns.find((c) => Math.abs(c.start - 1.5) < 1e-9);
  assert.ok(atPlateau.minDb < -11.9);
});

test('rejects impossible parameters', () => {
  assert.throws(() => buildEnvelope(1.5, 100, [], OPTIONS), /non-negative integer/);
  assert.throws(() => regionGainAt(0, { start: 1, end: 2 }, { depthDb: 5 }), /depthDb/);
  assert.throws(() => regionGainAt(0, { start: 1, end: 2 }, { attack: -1 }), /attack/);
  assert.throws(() => envelopeColumns(buildEnvelope(100, 100, [], OPTIONS), 0), EnvelopeError);
});

test('zero attack snaps straight to the ducked level', () => {
  const env = buildEnvelope(SR * 3, SR, [{ start: 1, end: 2 }], { ...OPTIONS, attack: 0 });
  assert.ok(Math.abs(gainDbAt(env, 1.001) - -12) < 0.01);
});

test('a region past the end of the timeline is clamped, not dropped', () => {
  const env = buildEnvelope(SR * 3, SR, [{ start: 2.8, end: 5 }], OPTIONS);
  assert.equal(env.regions.length, 1);
  assert.ok(gainDbAt(env, 2.9) < -10);
  assert.ok(env.gains[env.frames - 1] >= dbToLinear(-12));
});
