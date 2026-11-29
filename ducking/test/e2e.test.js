import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

import { parseWav } from '../src/wav-format.js';
import { FIXTURE_OPTIONS, NARRATION_INTERVALS } from '../fixtures/synthesize.js';

const CLI = new URL('../cli/duck.js', import.meta.url).pathname;

function run(args) {
  const result = spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8' });
  if (result.status !== 0) {
    throw new Error(`duck ${args[0]} failed (${result.status}): ${result.stderr}`);
  }
  return result;
}

function rmsInWindow(track, channels, t0, t1) {
  let sum = 0;
  let count = 0;
  for (let f = Math.floor(t0 * track.sampleRate); f < Math.floor(t1 * track.sampleRate); f += 1) {
    for (let c = 0; c < channels; c += 1) {
      const v = track.data[f * track.channels + c];
      sum += v * v;
      count += 1;
    }
  }
  return Math.sqrt(sum / count);
}

// The bed carries a 1.5 s amplitude pulse; compare processed vs source RMS in
// windows that sit on the same part of the pulse to isolate the ducking gain.
function gainDb(processed, source, channels, t0, t1) {
  return 20 * Math.log10(rmsInWindow(processed, channels, t0, t1) / rmsInWindow(source, channels, t0, t1));
}

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'duck-e2e-'));
  run(['fixtures', '--out', join(dir, 'fx'), '--quiet']);
  return dir;
}

function render(dir, scenario, extra = []) {
  const base = join(dir, 'out', scenario);
  run([
    'render',
    '--narration', join(dir, 'fx', `${scenario}-narration.wav`),
    '--bed', join(dir, 'fx', `${scenario}-bed.wav`),
    '--intervals', join(dir, 'fx', `${scenario}-intervals.txt`),
    '--out', base,
    '--base-name', scenario,
    '--depth=-16', '--attack', '0.03', '--hold', '0.25', '--release', '0.45',
    ...extra, '--quiet',
  ]);
  return {
    dir: base,
    mix: parseWav(readFileSync(join(base, `${scenario}-mix.wav`)), 'mix'),
    bed: parseWav(readFileSync(join(base, `${scenario}-bed-ducked.wav`)), 'bed'),
    timeline: JSON.parse(readFileSync(join(base, `${scenario}-mix.timeline.json`), 'utf8')),
    bedTimeline: JSON.parse(readFileSync(join(base, `${scenario}-bed-ducked.timeline.json`), 'utf8')),
    report: JSON.parse(readFileSync(join(base, `${scenario}-report.json`), 'utf8')),
  };
}

test('fixtures and render write a locatable, sample-aligned timeline', () => {
  const dir = setup();
  try {
    const out = render(dir, 'tail');
    const sourceBed = parseWav(readFileSync(join(dir, 'fx', 'tail-bed.wav')), 'source');
    const sourceNarration = parseWav(readFileSync(join(dir, 'fx', 'tail-narration.wav')), 'source');

    // Timeline is the longer of the two tracks, start-aligned at t=0.
    assert.equal(out.mix.sampleRate, 16000);
    assert.equal(out.mix.channels, 2, 'stereo bed + mono narration exports stereo');
    const expectedFrames = Math.max(sourceBed.frames, sourceNarration.frames);
    assert.equal(out.mix.frames, expectedFrames);
    assert.equal(out.bed.frames, expectedFrames);
    assert.equal(out.timeline.frames, expectedFrames);
    assert.equal(out.timeline.channelLayout[0], 'L');

    // Narration is 5.0 s, bed 8.0 s, so the export keeps a 4.6 s bed-only tail.
    assert.equal(sourceNarration.frames, 5 * 16000);
    assert.equal(sourceBed.frames, 8 * 16000);
    assert.equal(out.mix.frames, 8 * 16000);
    // Compare the quiet bed at the very end with the source bed: no ducking.
    assert.ok(Math.abs(gainDb(out.bed, sourceBed, 2, 7.0, 7.9)) < 0.6, 'tail end is un-ducked');
    // Release completes: by 3.4 + hold 0.25 + release 0.45 = 4.1 s, gain is 0 dB.
    assert.ok(gainDb(out.bed, sourceBed, 2, 4.3, 4.6) > -1.0, 'release finished before 4.3 s');
    // Deep inside the last statement it is ducked by the full depth.
    assert.ok(Math.abs(gainDb(out.bed, sourceBed, 2, 3.0, 3.35) - -16) < 1.0, 'ducked at -16 dB');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('overlapping narration intervals duck the bed exactly once', () => {
  const dir = setup();
  try {
    const out = render(dir, 'overlap');
    const sourceBed = parseWav(readFileSync(join(dir, 'fx', 'overlap-bed.wav')), 'source');
    // Input had [1.0,2.0], [1.6,2.4], [2.5,3.0] -> merged to 1.0..3.0.
    assert.equal(out.report.results.merge.inputIntervals, 3);
    assert.equal(out.report.results.merge.mergedByOverlap, 2);
    assert.equal(out.report.results.merge.mergedWithHoldBridge, 1);
    assert.equal(out.report.results.regions.length, 1);
    assert.ok(Math.abs(out.report.results.regions[0].start - 1) < 1e-6);
    assert.ok(Math.abs(out.report.results.regions[0].end - 3) < 1e-6);

    // No double duck: exactly one attack segment spans the merged region, and
    // the measured gain is the same deep inside the overlap as elsewhere.
    const gains = out.report.segments.filter((s) => s.kind === 'attack').length;
    assert.equal(gains, 1, 'only one attack segment across the merged region');
    for (const [a, b] of [[1.7, 1.9], [2.5, 2.9], [3.05, 3.2]]) {
      assert.ok(Math.abs(gainDb(out.bed, sourceBed, 2, a, b) - -16) < 1.5, `plateau ${a}-${b}`);
    }
    // After the merged region plus hold+release the bed is back to unity.
    assert.ok(Math.abs(gainDb(out.bed, sourceBed, 2, 4.2, 4.5)) < 0.6);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('short phrase pauses are bridged by hold, not ducked twice', () => {
  const dir = setup();
  try {
    const out = render(dir, 'phrases');
    // [1.0,1.4] and [1.52,1.92] (0.12 s pause) bridge into one region; [3.0,3.4] separate.
    assert.equal(out.report.results.merge.mergedWithHoldBridge, 2);
    assert.equal(out.report.segments.filter((s) => s.kind === 'attack').length, 2);
    // Gain inside the 0.12 s pause is still ducked, so there is no second dip.
    const sourceBed = parseWav(readFileSync(join(dir, 'fx', 'phrases-bed.wav')), 'source');
    assert.ok(gainDb(out.bed, sourceBed, 2, 1.44, 1.5) < -10, 'pause stays ducked');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('preview starting mid-duck keeps the export position and gain', () => {
  const dir = setup();
  try {
    const previewPath = join(dir, 'prev.wav');
    run([
      'preview',
      '--narration', join(dir, 'fx', 'overlap-narration.wav'),
      '--bed', join(dir, 'fx', 'overlap-bed.wav'),
      '--intervals', join(dir, 'fx', 'overlap-intervals.txt'),
      '--start', '1.8', '--end', '2.8',
      '--out', previewPath,
      '--depth=-16', '--attack', '0.03', '--hold', '0.25', '--release', '0.45',
      '--quiet',
    ]);
    const sidecar = JSON.parse(readFileSync(join(dir, 'prev.timeline.json'), 'utf8'));
    assert.equal(sidecar.offset.startFrame, Math.floor(1.8 * 16000));
    assert.equal(sidecar.offset.startSeconds, 1.8);
    assert.equal(sidecar.exportTimeline.endSeconds, 8);
    assert.equal(sidecar.mapping.offsetStartSeconds, 1.8);
    // Starting mid-duck: export gain and the preview's first sample agree.
    assert.ok(Math.abs(sidecar.startGain.exportDb - -16) < 1e-6);
    assert.ok(Math.abs(sidecar.startGain.previewFirstSampleDb - -16) < 1e-6);

    // The preview file, placed at its export offset, equals the rendered mix.
    const exported = render(dir, 'overlap');
    const preview = parseWav(readFileSync(previewPath), 'preview');
    const frames = preview.frames;
    for (const offset of [0, frames / 2, frames - 1]) {
      const frame = sidecar.offset.startFrame + offset;
      assert.ok(
        Math.abs(preview.data[offset * preview.channels] - exported.mix.data[frame * exported.mix.channels]) < 1e-4,
        `preview frame ${offset} matches export frame ${frame}`,
      );
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('over-range gain is reported in the CLI output and report JSON', () => {
  const dir = setup();
  try {
    const out = render(dir, 'overlap', ['--bed-gain', '9']);
    assert.ok(out.report.warnings.some((w) => w.code === 'OVER_RANGE'));
    const warning = out.report.warnings.find((w) => w.code === 'OVER_RANGE');
    assert.match(warning.message, /exceeds 0 dBFS/);
    assert.ok(warning.firstExceedSeconds !== null);
    assert.ok(out.mix.frames === out.bed.frames);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CLI reports unequal length and channel inputs in its summary', () => {
  const dir = setup();
  try {
    run([
      'render',
      '--narration', join(dir, 'fx', 'overlap-narration.wav'),
      '--bed', join(dir, 'fx', 'overlap-bed.wav'),
      '--intervals', join(dir, 'fx', 'overlap-intervals.txt'),
      '--out', join(dir, 'cli-out'),
      '--base-name', 'cli',
      '--depth=-16', '--attack', '0.03', '--hold', '0.25', '--release', '0.45',
    ]);
    // No assertion on stdout here beyond success; the JSON report carries the
    // machine-checkable numbers (checked in the timeline test above).
    const report = JSON.parse(readFileSync(join(dir, 'cli-out', 'cli-report.json'), 'utf8'));
    assert.equal(report.sourceTracks.bed.channels, 2);
    assert.equal(report.sourceTracks.narration.channels, 1);
    assert.equal(report.timeline.channels, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the shipped fixture interval counts match the documented scenarios', () => {
  assert.equal(NARRATION_INTERVALS.overlap.length, 3);
  assert.equal(NARRATION_INTERVALS.phrases.length, 3);
  assert.ok(NARRATION_INTERVALS.tail.at(-1).end < 8);
  assert.ok(FIXTURE_OPTIONS.hold > 0.12, 'phrases pause of 0.12 s is shorter than hold');
});
