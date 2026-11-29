import test from 'node:test';
import assert from 'node:assert/strict';
import { renderDucking, mixChannels, sliceForPreview, measurePeak, channelNames, RenderError } from '../src/render.js';

const SR = 48000;

function makeTrack({ seconds, channels = 1, sampleRate = SR, amplitude = 0.3, frequency = 440, phaseShift = 0 }) {
  const frames = Math.round(seconds * sampleRate);
  const data = new Float64Array(frames * channels);
  for (let f = 0; f < frames; f += 1) {
    const base = amplitude * Math.sin(2 * Math.PI * frequency * f / sampleRate);
    for (let c = 0; c < channels; c += 1) data[f * channels + c] = base * (1 + c * phaseShift);
  }
  return { sampleRate, channels, bitDepth: 16, encoding: 'int', frames, duration: seconds, data };
}

const OPTIONS = { depthDb: -14, attack: 0.02, hold: 0.25, release: 0.35 };

test('pads the shorter track with silence and keeps the longer timeline', () => {
  const narration = makeTrack({ seconds: 2, channels: 1 });
  const bed = makeTrack({ seconds: 4, channels: 1 });
  const result = renderDucking({ narration, bed, intervals: [{ start: 0.5, end: 1.5 }], options: OPTIONS });
  assert.equal(result.frames, 4 * SR);
  assert.equal(result.channels, 1);
  // Tail beyond narration: only the bed, and the duck has been released.
  let tailEnergy = 0;
  for (let f = Math.round(3.5 * SR); f < Math.round(3.6 * SR); f += 1) tailEnergy += result.mix[f * result.channels] ** 2;
  assert.ok(tailEnergy > 0, 'bed continues after narration ends');
  assert.equal(result.timeline.narration.paddedTo, result.frames);
});

test('narrations longer than the bed extend the export and pad the bed', () => {
  const narration = makeTrack({ seconds: 5, channels: 1 });
  const bed = makeTrack({ seconds: 2, channels: 1 });
  const result = renderDucking({ narration, bed, intervals: [{ start: 3, end: 4 }], options: OPTIONS });
  assert.equal(result.frames, 5 * SR);
  assert.equal(result.timeline.bed.paddedTo, result.frames);
  // Region at 3-4 s falls past the bed, so the bed there is silent anyway.
  assert.ok(result.bedMix[(3.5 * SR)] === 0);
});

test('mono bed + stereo narration upmixes the bed and keeps stereo output', () => {
  const narration = makeTrack({ seconds: 3, channels: 2 });
  const bed = makeTrack({ seconds: 3, channels: 1, amplitude: 0.2 });
  const result = renderDucking({ narration, bed, intervals: [{ start: 0, end: 1 }], options: OPTIONS });
  assert.equal(result.channels, 2);
  const frame = Math.round(2 * SR) * 2;
  // The bed was duplicated, so both channels carry the same ducked sample.
  assert.ok(Math.abs(result.bedProcessed[frame] - result.bedProcessed[frame + 1]) < 1e-12);
});

test('downmixes to mono by channel mean rather than summing', () => {
  const track = makeTrack({ seconds: 1, channels: 2, amplitude: 0.5 });
  const mono = mixChannels(track, 1).data;
  // Left and right are identical at phaseShift 1, so the mean equals each.
  assert.ok(Math.abs(mono[0] - track.data[0]) < 1e-12);
  const distinct = makeTrack({ seconds: 1, channels: 2, amplitude: 0.5, phaseShift: 1 });
  const mean = mixChannels(distinct, 1).data;
  assert.ok(Math.abs(mean[10] - (distinct.data[20] + distinct.data[21]) / 2) < 1e-12);
});

test('sample rate mismatch is rejected instead of silently resampled', () => {
  assert.throws(() => renderDucking({
    narration: makeTrack({ seconds: 1, sampleRate: 48000 }),
    bed: makeTrack({ seconds: 1, sampleRate: 44100 }),
    intervals: [],
    options: OPTIONS,
  }), /sample rates differ/);
});

test('reports over-range gain instead of hiding integer clipping', () => {
  const narration = makeTrack({ seconds: 2, channels: 1, amplitude: 0.8 });
  const bed = makeTrack({ seconds: 2, channels: 1, amplitude: 0.8 });
  const result = renderDucking({ narration, bed, intervals: [], options: { ...OPTIONS, mixGainDb: 6 } });
  assert.ok(result.peaks.mix.peak > 1);
  const warning = result.timeline.warnings.find((w) => w.code === 'OVER_RANGE');
  assert.ok(warning, 'an OVER_RANGE warning is produced');
  assert.match(warning.message, /dBFS exceeds 0 dBFS/);
  assert.ok(warning.firstExceedSeconds === null || warning.firstExceedSeconds >= 0);
});

test('over-range is reported even for -inf-free float output', () => {
  const narration = makeTrack({ seconds: 1, channels: 1, amplitude: 0.9 });
  const bed = makeTrack({ seconds: 1, channels: 1, amplitude: 0.9 });
  const result = renderDucking({
    narration, bed, intervals: [],
    options: { ...OPTIONS, mixGainDb: 3, encoding: 'float', bitDepth: 32 },
  });
  assert.equal(result.format.encoding, 'float');
  assert.ok(result.timeline.warnings.some((w) => w.code === 'OVER_RANGE'));
});

test('the processed bed is range-checked separately from the mix', () => {
  // Quiet narration, hot bed: only the bed file overflows.
  const narration = makeTrack({ seconds: 1, channels: 1, amplitude: 0.01 });
  const bed = makeTrack({ seconds: 1, channels: 1, amplitude: 1.1 });
  const result = renderDucking({ narration, bed, intervals: [], options: OPTIONS });
  assert.equal(result.timeline.outputs.bed.exceedsRange, true);
  const warnings = result.timeline.warnings.filter((w) => w.code === 'OVER_RANGE');
  const bedWarning = warnings.find((w) => w.output === 'bed');
  assert.ok(bedWarning, 'bed overflow has its own warning');
  assert.match(bedWarning.message, /processed bed peak/);
});

test('a preview slice that starts mid-duck matches the export gain exactly', () => {
  const narration = makeTrack({ seconds: 4, channels: 1 });
  const bed = makeTrack({ seconds: 4, channels: 1 });
  const rendered = renderDucking({ narration, bed, intervals: [{ start: 1, end: 2 }], options: OPTIONS });
  const start = 1.5; // deep inside the plateau
  const preview = sliceForPreview(rendered, start, 2.5);
  assert.equal(preview.startFrame, Math.floor(start * SR));
  assert.equal(preview.frames, preview.endFrame - preview.startFrame);
  // Absolute frame identity: preview sample must equal the export sample.
  for (const offset of [0, 100, preview.frames - 1]) {
    assert.ok(
      Math.abs(preview.data[offset] - rendered.mix[preview.startFrame + offset]) < 1e-12,
      `offset ${offset} identical to export`,
    );
    assert.ok(Math.abs(preview.gains[offset] - rendered.envelope.gains[preview.startFrame + offset]) < 1e-12);
  }
  assert.equal(preview.sourceTimeline.frames, rendered.frames);
  assert.ok(Math.abs(preview.endSeconds - 2.5) < 1e-9);
});

test('preview bounds are validated', () => {
  const rendered = renderDucking({
    narration: makeTrack({ seconds: 2 }), bed: makeTrack({ seconds: 2 }), intervals: [], options: OPTIONS,
  });
  assert.throws(() => sliceForPreview(rendered, -0.1, 1), RenderError);
  assert.throws(() => sliceForPreview(rendered, 1, 3), RenderError);
  assert.throws(() => sliceForPreview(rendered, 1.5, 1), RenderError);
});

test('channel layout names standard widths', () => {
  assert.deepEqual(channelNames(2), ['L', 'R']);
  assert.deepEqual(channelNames(1), ['M']);
  assert.ok(channelNames(5).every((name) => name.startsWith('CH')));
});

test('measurePeak finds the peak and the first over-range frame', () => {
  const data = new Float64Array([0.1, -0.2, 0.5, 1.2, -1.3, 0.4]);
  const peak = measurePeak(data, 2, 1, 10);
  assert.equal(peak.peak, 1.3);
  assert.equal(peak.peakFrame, 2);
  assert.equal(peak.exceedFrame, 1);
  assert.ok(Math.abs(peak.exceedSeconds - 0.1) < 1e-9);
});
