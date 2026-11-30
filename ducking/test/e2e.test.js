import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

import { parseWav } from '../src/wav-format.js';
import { FIXTURE_OPTIONS, NARRATION_INTERVALS, SCENARIO_LAYOUT, SCENARIOS } from '../fixtures/synthesize.js';

const CLI = new URL('../cli/duck.js', import.meta.url).pathname;
const FIXTURES = new URL('../fixtures/audio/', import.meta.url).pathname;

function run(args) {
  const result = spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8' });
  if (result.status !== 0) {
    throw new Error(`duck ${args.join(' ')} failed (${result.status}):\n${result.stderr}`);
  }
  return result;
}

const depthArgs = ['--depth=-16', '--attack', '0.03', '--hold', '0.25', '--release', '0.45'];

function render(dir, scenario, extra = []) {
  const base = join(dir, 'out', scenario);
  run([
    'render',
    '--narration', join(FIXTURES, `${scenario}-narration.wav`),
    '--bed', join(FIXTURES, `${scenario}-bed.wav`),
    '--intervals', join(FIXTURES, `${scenario}-intervals.txt`),
    '--out', base,
    '--base-name', scenario,
    ...depthArgs,
    ...extra,
    '--quiet',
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

function rms(track, channels, t0, t1) {
  let sum = 0;
  let count = 0;
  const first = Math.floor(t0 * track.sampleRate);
  const last = Math.floor(t1 * track.sampleRate);
  for (let frame = first; frame < last; frame += 1) {
    for (let channel = 0; channel < channels; channel += 1) {
      const value = track.data[frame * track.channels + channel];
      sum += value * value;
      count += 1;
    }
  }
  return Math.sqrt(sum / count);
}

// The bed has a 1.5 s amplitude pulse; compare processed vs source in windows
// that land on the same part of the pulse so the ratio isolates the ducking gain.
function gainDb(processed, source, channels, t0, t1) {
  return 20 * Math.log10(rms(processed, channels, t0, t1) / rms(source, channels, t0, t1));
}

function withTempDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'duck-e2e-'));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('export timeline is the longer track, sample-aligned, with matching bed timeline', () => withTempDir((dir) => {
  const out = render(dir, 'tail');
  const layout = SCENARIO_LAYOUT.tail;
  const expectedFrames = Math.max(layout.narrationSeconds, layout.bedSeconds) * 16000;

  assert.equal(out.mix.sampleRate, 16000);
  assert.equal(out.mix.channels, 2, 'stereo bed + mono narration exports stereo');
  assert.equal(out.mix.frames, expectedFrames);
  assert.equal(out.bed.frames, expectedFrames, 'the processed bed shares the mix timeline exactly');
  assert.equal(out.bedTimeline.frames, expectedFrames);
  assert.equal(out.bedTimeline.startSeconds, 0);
  assert.equal(out.bedTimeline.endSeconds, expectedFrames / 16000);
  assert.deepEqual(out.bedTimeline.channelLayout, ['L', 'R']);

  const narration = out.bedTimeline.sources.narration;
  const bed = out.bedTimeline.sources.bed;
  assert.equal(narration.frames, 5 * 16000);
  assert.equal(narration.paddedFrames, 3 * 16000);
  assert.equal(bed.frames, 8 * 16000);
  assert.equal(bed.paddedFrames, 0);
  assert.equal(narration.channels, 1);
  assert.equal(bed.channels, 2);

  const sourceBed = parseWav(readFileSync(join(FIXTURES, 'tail-bed.wav')), 'source');
  // Last statement ends at 3.4 s; release closes at 3.4 + 0.25 + 0.45 = 4.1 s.
  assert.ok(Math.abs(gainDb(out.bed, sourceBed, 2, 7.0, 7.9)) < 0.6, 'tail is un-ducked');
  assert.ok(gainDb(out.bed, sourceBed, 2, 4.3, 4.6) > -1.0, 'release finished before 4.3 s');
  assert.ok(Math.abs(gainDb(out.bed, sourceBed, 2, 3.0, 3.35) + 16) < 1.0, 'ducked at -16 dB');
}));

test('overlapping intervals duck the bed exactly once', () => withTempDir((dir) => {
  const out = render(dir, 'overlap');
  const sourceBed = parseWav(readFileSync(join(FIXTURES, 'overlap-bed.wav')), 'source');

  // [1.0,2.0], [1.6,2.4], [2.5,3.0] -> 3 -> 2 (overlap) -> 1 (0.1 s pause bridged by hold).
  assert.equal(out.report.results.merge.inputIntervals, 3);
  assert.equal(out.report.results.merge.mergedByOverlap, 2);
  assert.equal(out.report.results.merge.mergedWithHoldBridge, 1);
  assert.equal(out.report.results.regions.length, 1);
  assert.ok(Math.abs(out.report.results.regions[0].start - 1) < 1e-6);
  assert.ok(Math.abs(out.report.results.regions[0].end - 3) < 1e-6);

  assert.equal(out.report.segments.filter((segment) => segment.kind === 'attack').length, 1, 'one attack for one gesture');
  for (const [t0, t1] of [[1.7, 1.9], [2.5, 2.9], [3.05, 3.2]]) {
    assert.ok(Math.abs(gainDb(out.bed, sourceBed, 2, t0, t1) + 16) < 1.5, `plateau ${t0}-${t1}`);
  }
  assert.ok(Math.abs(gainDb(out.bed, sourceBed, 2, 4.2, 4.5)) < 0.6, 'back to unity after release');
}));

test('a short pause is bridged by hold, never ducked twice', () => withTempDir((dir) => {
  const out = render(dir, 'phrases');
  const sourceBed = parseWav(readFileSync(join(FIXTURES, 'phrases-bed.wav')), 'source');
  // [1.0,1.4] and [1.52,1.92] (0.12 s pause) bridge; [3.0,3.4] is separate.
  assert.equal(out.report.results.merge.mergedByOverlap, 3);
  assert.equal(out.report.results.merge.mergedWithHoldBridge, 2);
  assert.equal(out.report.segments.filter((segment) => segment.kind === 'attack').length, 2);
  assert.ok(gainDb(out.bed, sourceBed, 2, 1.44, 1.5) < -10, 'the pause stays ducked — no second attack');
}));

test('preview starting mid-duck maps to the export and matches it sample-for-sample', () => withTempDir((dir) => {
  const previewPath = join(dir, 'prev.wav');
  run([
    'preview',
    '--narration', join(FIXTURES, 'overlap-narration.wav'),
    '--bed', join(FIXTURES, 'overlap-bed.wav'),
    '--intervals', join(FIXTURES, 'overlap-intervals.txt'),
    '--start', '1.8', '--end', '2.8',
    '--out', previewPath,
    ...depthArgs,
    '--quiet',
  ]);
  const sidecar = JSON.parse(readFileSync(join(dir, 'prev.timeline.json'), 'utf8'));
  assert.equal(sidecar.offset.startFrame, Math.floor(1.8 * 16000));
  assert.equal(sidecar.offset.startSeconds, 1.8);
  assert.equal(sidecar.exportTimeline.duration, 8);
  assert.equal(sidecar.mapping.offsetStartSeconds, 1.8);
  assert.match(sidecar.mapping.formula, /previewSecond/);
  assert.ok(Math.abs(sidecar.startGain.exportDb + 16) < 1e-6, 'starting mid-region is at the full depth');
  assert.ok(Math.abs(sidecar.startGain.previewFirstSampleDb + 16) < 1e-6);
  assert.equal(sidecar.startGain.match, true, 'analytic export gain equals the sliced grid');

  // Every preview sample equals the export sample at offset + local frame, up
  // to the integer encoding's quantisation.
  const exported = render(dir, 'overlap');
  const preview = parseWav(readFileSync(previewPath), 'preview');
  assert.equal(preview.frames, sidecar.frames);
  for (const offset of [0, 1, Math.floor(preview.frames / 2), preview.frames - 1]) {
    const frame = sidecar.offset.startFrame + offset;
    for (let channel = 0; channel < preview.channels; channel += 1) {
      assert.ok(
        Math.abs(preview.data[offset * preview.channels + channel] - exported.mix.data[frame * exported.mix.channels + channel]) < 1e-4,
        `preview frame ${offset} ch ${channel} matches export frame ${frame}`,
      );
    }
  }

  // The preview gain SVG highlights the window on the full export axis.
  const svg = readFileSync(join(dir, 'prev.gain.svg'), 'utf8');
  assert.match(svg, /class="window"/);
  assert.match(svg, /试听 1\.80s/);
}));

test('over-range gain is reported in the report JSON and stderr, for mix and bed separately', () => withTempDir((dir) => {
  const out = render(dir, 'overlap', ['--bed-gain', '9']);
  const warnings = out.report.warnings.filter((warning) => warning.code === 'OVER_RANGE');
  assert.ok(warnings.length >= 1);
  for (const warning of warnings) {
    assert.match(warning.message, /exceeds 0 dBFS/);
    assert.ok(warning.firstExceedSeconds !== null, 'the first over-range second is reported');
    assert.ok(['mix', 'bed'].includes(warning.output));
  }
  assert.ok(out.mix.frames === out.bed.frames);
  // Quiet mode still surfaces warnings on stderr.
  const base = join(dir, 'loud');
  const result = run([
    'render',
    '--narration', join(FIXTURES, 'overlap-narration.wav'),
    '--bed', join(FIXTURES, 'overlap-bed.wav'),
    '--intervals', join(FIXTURES, 'overlap-intervals.txt'),
    '--out', base, '--base-name', 'loud', '--bed-gain', '9',
    '--quiet',
  ]);
  assert.match(result.stderr, /OVER_RANGE/);
}));

test('the CLI summary states unequal length and channel inputs', () => withTempDir((dir) => {
  const result = run([
    'render',
    '--narration', join(FIXTURES, 'overlap-narration.wav'),
    '--bed', join(FIXTURES, 'overlap-bed.wav'),
    '--intervals', join(FIXTURES, 'overlap-intervals.txt'),
    '--out', join(dir, 'cli-out'),
    '--base-name', 'cli',
    ...depthArgs,
  ]);
  assert.match(result.stdout, /narration\s+128000 frames/);
  assert.match(result.stdout, /bed\s+104000 frames/);
  assert.match(result.stdout, /silent-padded/);
  assert.match(result.stdout, /3 given → 2 after overlap merge → 1 after hold bridge/);
  const report = JSON.parse(readFileSync(join(dir, 'cli-out', 'cli-report.json'), 'utf8'));
  assert.equal(report.sourceTracks.bed.channels, 2);
  assert.equal(report.sourceTracks.narration.channels, 1);
  assert.equal(report.timeline.channels, 2);
}));

test('every fixture renders and its bed stays locatable against the mix', () => withTempDir((dir) => {
  for (const name of SCENARIOS) {
    const out = render(dir, name);
    assert.equal(out.mix.frames, out.bed.frames, `${name}: bed timeline equals mix timeline`);
    assert.equal(out.mix.sampleRate, out.bed.sampleRate);
    assert.equal(out.mix.channels, out.bed.channels);
    // The mix is narration plus processed bed; outside any narration interval
    // the mix must equal the processed bed (up to 16-bit rounding).
    const region = out.report.results.regions.at(-1);
    const start = Math.ceil(region.releaseEndSeconds * out.mix.sampleRate) + 1;
    const end = Math.min(out.mix.frames, start + 1000);
    for (let frame = start; frame < end; frame += 17) {
      for (let channel = 0; channel < out.mix.channels; channel += 1) {
        const mixValue = out.mix.data[frame * out.mix.channels + channel];
        const bedValue = out.bed.data[frame * out.bed.channels + channel];
        assert.ok(Math.abs(mixValue - bedValue) < 2e-4, `${name}: frame ${frame} ch ${channel} mix==bed after release`);
      }
    }
  }
}));

test('preview can audition only the processed bed on the same timeline', () => withTempDir((dir) => {
  const outPath = join(dir, 'bedprev.wav');
  run([
    'preview',
    '--narration', join(FIXTURES, 'overlap-narration.wav'),
    '--bed', join(FIXTURES, 'overlap-bed.wav'),
    '--intervals', join(FIXTURES, 'overlap-intervals.txt'),
    '--start', '1.8', '--end', '2.8', '--source', 'bed',
    '--out', outPath,
    ...depthArgs,
    '--quiet',
  ]);
  const sidecar = JSON.parse(readFileSync(join(dir, 'bedprev.timeline.json'), 'utf8'));
  assert.equal(sidecar.source, 'bed');
  assert.equal(sidecar.offset.startFrame, Math.floor(1.8 * 16000));
  const exported = render(dir, 'overlap');
  const preview = parseWav(readFileSync(outPath), 'bedpreview');
  for (const offset of [0, Math.floor(preview.frames / 2), preview.frames - 1]) {
    const frame = sidecar.offset.startFrame + offset;
    assert.ok(
      Math.abs(preview.data[offset * preview.channels] - exported.bed.data[frame * exported.bed.channels]) < 1e-4,
      `bed preview frame ${offset} matches the processed bed`,
    );
  }
}));

test('an interval entirely past the export end is reported, not silently ignored', () => withTempDir((dir) => {
  const base = join(dir, 'beyond');
  run([
    'render',
    '--narration', join(FIXTURES, 'tail-narration.wav'),
    '--bed', join(FIXTURES, 'tail-bed.wav'),
    '--intervals-text', '1 2\n9 10',
    '--out', base, '--base-name', 'beyond',
    '--quiet',
  ]);
  const report = JSON.parse(readFileSync(join(base, 'beyond-report.json'), 'utf8'));
  const warning = report.warnings.find((w) => w.code === 'INTERVAL_BEYOND_TIMELINE');
  assert.ok(warning, 'a beyond-timeline warning is emitted');
  assert.equal(warning.count, 1);
}));

test('fixture definitions are the documented ones and the pause fits inside hold', () => {
  assert.equal(NARRATION_INTERVALS.overlap.length, 3);
  assert.equal(NARRATION_INTERVALS.phrases.length, 3);
  assert.ok(NARRATION_INTERVALS.tail.at(-1).end < 8);
  const pause = NARRATION_INTERVALS.phrases[1].start - NARRATION_INTERVALS.phrases[0].end;
  assert.ok(pause > 0 && pause < FIXTURE_OPTIONS.hold, 'the phrases pause is shorter than hold');
  for (const name of SCENARIOS) {
    const layout = SCENARIO_LAYOUT[name];
    assert.notEqual(layout.narrationSeconds, layout.bedSeconds, `${name}: lengths differ on purpose`);
  }
});

test('commands fail loudly on missing inputs, bad ranges and sample-rate mismatch', () => withTempDir((dir) => {
  const missing = spawnSync(process.execPath, [CLI, 'render', '--narration', 'nope.wav', '--bed', 'nope.wav', '--intervals-text', '1 2'], { encoding: 'utf8' });
  assert.equal(missing.status, 2);
  assert.match(missing.stderr, /input not found/);

  const noIntervals = spawnSync(process.execPath, [CLI, 'render', '--narration', join(FIXTURES, 'tail-narration.wav'), '--bed', join(FIXTURES, 'tail-bed.wav'), '--out', join(dir, 'x')], { encoding: 'utf8' });
  assert.equal(noIntervals.status, 2);
  assert.match(noIntervals.stderr, /--intervals/);

  const badDepth = spawnSync(process.execPath, [CLI, 'render', '--narration', join(FIXTURES, 'tail-narration.wav'), '--bed', join(FIXTURES, 'tail-bed.wav'), '--intervals-text', '1 2', '--depth', '4', '--out', join(dir, 'y')], { encoding: 'utf8' });
  assert.equal(badDepth.status, 2);
  assert.match(badDepth.stderr, /depthDb/);

  const badRange = spawnSync(process.execPath, [CLI, 'preview', '--narration', join(FIXTURES, 'tail-narration.wav'), '--bed', join(FIXTURES, 'tail-bed.wav'), '--intervals-text', '1 2', '--start', '2', '--end', '1', '--out', join(dir, 'p.wav')], { encoding: 'utf8' });
  assert.equal(badRange.status, 2);
  assert.match(badRange.stderr, /end must be greater/);
}));
