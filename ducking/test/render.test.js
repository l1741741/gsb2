import test from 'node:test';
import assert from 'node:assert/strict';
import {
  renderDucking, mixChannels, sliceForPreview, previewMapping,
  measurePeak, channelNames, pickOutputFormat, RenderError,
} from '../src/render.js';

const SR = 48000;

function makeTrack({ seconds, channels = 1, sampleRate = SR, amplitude = 0.3, frequency = 440, phaseShift = 0 }) {
  const frames = Math.round(seconds * sampleRate);
  const data = new Float64Array(frames * channels);
  for (let frame = 0; frame < frames; frame += 1) {
    const base = amplitude * Math.sin((2 * Math.PI * frequency * frame) / sampleRate);
    for (let channel = 0; channel < channels; channel += 1) data[frame * channels + channel] = base * (1 + channel * phaseShift);
  }
  return { sampleRate, channels, bitDepth: 16, encoding: 'int', frames, duration: seconds, data };
}

const OPTIONS = { depthDb: -14, attack: 0.02, hold: 0.25, release: 0.35 };

function rms(track, channels, t0, t1, offsetFrames = 0) {
  let sum = 0;
  let count = 0;
  for (let frame = Math.floor(t0 * SR); frame < Math.floor(t1 * SR); frame += 1) {
    for (let channel = 0; channel < channels; channel += 1) {
      const value = track[(frame + offsetFrames) * channels + channel];
      sum += value * value;
      count += 1;
    }
  }
  return Math.sqrt(sum / count);
}

test('the shorter track is silence-padded and the longer timeline is kept', () => {
  const narration = makeTrack({ seconds: 2, channels: 1 });
  const bed = makeTrack({ seconds: 4, channels: 1 });
  const result = renderDucking({ narration, bed, intervals: [{ start: 0.5, end: 1.5 }], options: OPTIONS });
  assert.equal(result.frames, 4 * SR);
  assert.equal(result.channels, 1);
  assert.equal(result.timeline.narration.paddedTo, result.frames);
  assert.equal(result.timeline.narration.paddedFrames, 2 * SR);
  // Past the narration end only the bed continues, and it has been released.
  assert.ok(rms(result.mix, 1, 3.0, 3.1) > 0, 'bed-only tail is audible');
  // The padded narration samples are exactly zero.
  for (let frame = 2 * SR; frame < 4 * SR; frame += 997) assert.equal(result.narrationMix[frame], 0);
});

test('a narration longer than the bed extends the export and pads the bed', () => {
  const narration = makeTrack({ seconds: 5, channels: 1 });
  const bed = makeTrack({ seconds: 2, channels: 1 });
  const result = renderDucking({ narration, bed, intervals: [{ start: 3, end: 4 }], options: OPTIONS });
  assert.equal(result.frames, 5 * SR);
  assert.equal(result.timeline.bed.paddedFrames, 3 * SR);
  assert.equal(result.bedSource[Math.round(3.5 * SR)], 0, 'bed is silent past its own end');
  // Narration past the bed still reaches the mix.
  assert.ok(rms(result.narrationMix, 1, 3.1, 3.2) > 0);
});

test('mono bed + stereo narration upmixes the bed to the stereo export', () => {
  const narration = makeTrack({ seconds: 3, channels: 2 });
  const bed = makeTrack({ seconds: 3, channels: 1, amplitude: 0.2 });
  const result = renderDucking({ narration, bed, intervals: [{ start: 0, end: 1 }], options: OPTIONS });
  assert.equal(result.channels, 2);
  const frame = Math.round(2 * SR) * 2;
  assert.ok(Math.abs(result.bedProcessed[frame] - result.bedProcessed[frame + 1]) < 1e-12, 'duplicated mono');
});

test('down-mix to mono is the channel mean, not the sum', () => {
  const stereo = makeTrack({ seconds: 1, channels: 2, amplitude: 0.5, phaseShift: 1 });
  const mono = mixChannels(stereo, 1).data;
  for (let i = 0; i < 20; i += 1) {
    assert.ok(Math.abs(mono[i] - (stereo.data[2 * i] + stereo.data[2 * i + 1]) / 2) < 1e-12);
  }
});

test('an arbitrary channel count is folded deterministically', () => {
  const track = makeTrack({ seconds: 0.01, channels: 4, amplitude: 0.2, phaseShift: 1 });
  const up = mixChannels(track, 6).data;
  // First four channels copied, then channels 4 and 5 repeat 0 and 1.
  assert.equal(up[4], track.data[0]);
  assert.equal(up[5], track.data[1]);
  const down = mixChannels(track, 2).data;
  // Channel 0 copied; channels 1..3 averaged into channel 1.
  assert.equal(down[0], track.data[0]);
  assert.ok(Math.abs(down[1] - (track.data[1] + track.data[2] + track.data[3]) / 3) < 1e-12);
});

test('a sample-rate mismatch is rejected, not resampled', () => {
  assert.throws(() => renderDucking({
    narration: makeTrack({ seconds: 1, sampleRate: 48000 }),
    bed: makeTrack({ seconds: 1, sampleRate: 44100 }),
    intervals: [],
    options: OPTIONS,
  }), /sample rates differ/);
});

test('over-range mix is reported, once per output, before encoding', () => {
  const narration = makeTrack({ seconds: 2, channels: 1, amplitude: 0.8 });
  const bed = makeTrack({ seconds: 2, channels: 1, amplitude: 0.8 });
  const result = renderDucking({ narration, bed, intervals: [], options: { ...OPTIONS, mixGainDb: 6 } });
  assert.ok(result.peaks.mix.peak > 1);
  const warning = result.timeline.warnings.find((w) => w.code === 'OVER_RANGE' && w.output === 'mix');
  assert.ok(warning, 'mix has an OVER_RANGE warning');
  assert.match(warning.message, /exceeds 0 dBFS/);
  assert.ok(warning.firstExceedSeconds !== null && warning.firstExceedSeconds >= 0);
});

test('the processed bed is range-checked separately from the mix', () => {
  // Hot narration + quiet bed: only the mix overflows, the bed file does not.
  const narration = makeTrack({ seconds: 1, channels: 1, amplitude: 1.05 });
  const bed = makeTrack({ seconds: 1, channels: 1, amplitude: 0.05 });
  const result = renderDucking({ narration, bed, intervals: [], options: OPTIONS });
  assert.equal(result.timeline.peaks.mix.exceeds, true);
  assert.equal(result.timeline.peaks.bedProcessed.exceeds, false);
  const warnings = result.timeline.warnings.filter((w) => w.code === 'OVER_RANGE');
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0].output, 'mix');
});

test('a hot bed reports its own OVER_RANGE besides the mix', () => {
  const narration = makeTrack({ seconds: 1, channels: 1, amplitude: 0.01 });
  const bed = makeTrack({ seconds: 1, channels: 1, amplitude: 1.1 });
  const result = renderDucking({ narration, bed, intervals: [], options: OPTIONS });
  const warnings = result.timeline.warnings.filter((w) => w.code === 'OVER_RANGE');
  const bedWarning = warnings.find((w) => w.output === 'bed');
  assert.ok(bedWarning, 'processed bed has its own warning');
  assert.match(bedWarning.message, /processed bed/);
  assert.ok(warnings.find((w) => w.output === 'mix'), 'the mix is checked independently as well');
});

test('float output keeps an over-range value unclipped while still reporting it', () => {
  const narration = makeTrack({ seconds: 1, channels: 1, amplitude: 0.9 });
  const bed = makeTrack({ seconds: 1, channels: 1, amplitude: 0.9 });
  const result = renderDucking({
    narration, bed, intervals: [],
    options: { ...OPTIONS, mixGainDb: 3, encoding: 'float', bitDepth: 32 },
  });
  assert.equal(result.format.encoding, 'float');
  assert.ok(result.peaks.mix.peak > 1);
  assert.ok(result.timeline.warnings.some((w) => w.code === 'OVER_RANGE'));
});

test('a preview starting mid-duck matches the export sample-for-sample', () => {
  const narration = makeTrack({ seconds: 4, channels: 1 });
  const bed = makeTrack({ seconds: 4, channels: 1 });
  const rendered = renderDucking({ narration, bed, intervals: [{ start: 1, end: 2 }], options: OPTIONS });
  const preview = sliceForPreview(rendered, 1.5, 2.5); // deep inside the plateau
  assert.equal(preview.startFrame, Math.floor(1.5 * SR));
  assert.equal(preview.frames, preview.endFrame - preview.startFrame);
  for (const offset of [0, 1, 100, preview.frames - 1]) {
    assert.ok(
      Math.abs(preview.data[offset] - rendered.mix[preview.startFrame + offset]) < 1e-12,
      `frame ${offset} identical to export`,
    );
    assert.ok(
      Math.abs(preview.gains[offset] - rendered.envelope.gains[preview.startFrame + offset]) < 1e-12,
      `gain ${offset} identical to export`,
    );
  }
  const mapping = previewMapping(preview);
  assert.equal(mapping.offset.startFrame, preview.startFrame);
  assert.ok(Math.abs(mapping.mapping.offsetStartSeconds - 1.5) < 1e-9);
  assert.ok(Math.abs(mapping.startGain.exportDb + 14) < 1e-6, 'mid-region gain is the requested depth');
  assert.ok(Math.abs(mapping.startGain.exportDb - mapping.startGain.previewFirstSampleDb) < 1e-9);
  assert.equal(mapping.startGain.match, true);
});

test('preview bounds are validated', () => {
  const rendered = renderDucking({
    narration: makeTrack({ seconds: 2 }), bed: makeTrack({ seconds: 2 }), intervals: [], options: OPTIONS,
  });
  assert.throws(() => sliceForPreview(rendered, -0.1, 1), RenderError);
  assert.throws(() => sliceForPreview(rendered, 1, 3), RenderError);
  assert.throws(() => sliceForPreview(rendered, 1.5, 1.5), RenderError);
  assert.throws(() => sliceForPreview(rendered, 1.5, 1), RenderError);
});

test('timebase and per-track padding are written into the timeline', () => {
  const narration = makeTrack({ seconds: 3 });
  const bed = makeTrack({ seconds: 4 });
  const result = renderDucking({ narration, bed, intervals: [{ start: 1, end: 2 }], options: OPTIONS });
  const { timeline } = result;
  assert.equal(timeline.timebase.startSeconds, 0);
  assert.equal(timeline.timebase.endSeconds, 4);
  assert.match(timeline.timebase.formula, /exportSecond/);
  assert.equal(timeline.alignment.shorterTrackPadded, true);
  assert.equal(timeline.narration.paddedFrames, SR);
  assert.equal(timeline.bed.paddedFrames, 0);
  assert.equal(timeline.regions[0].startFrame, SR);
});

test('channel layout names and format policy', () => {
  assert.deepEqual(channelNames(2), ['L', 'R']);
  assert.deepEqual(channelNames(1), ['M']);
  assert.deepEqual(channelNames(5), ['L', 'R', 'C', 'BL', 'BR']);
  assert.ok(channelNames(10).every((name) => name.startsWith('CH')));
  // Follows the bed unless overridden; float needs 32/64 bits.
  assert.deepEqual(pickOutputFormat({ bitDepth: 16, encoding: 'int' }, { bitDepth: 24, encoding: 'int' }, {}), { bitDepth: 24, encoding: 'int' });
  assert.throws(() => pickOutputFormat({}, { bitDepth: 16, encoding: 'int' }, { encoding: 'float' }), /32 or 64/);
});

test('measurePeak finds the peak and the first over-range frame', () => {
  const data = new Float64Array([0.1, -0.2, 0.5, 1.2, -1.3, 0.4]);
  const peak = measurePeak(data, 2, 1, 10);
  assert.equal(peak.peak, 1.3);
  assert.equal(peak.peakFrame, 2);
  assert.equal(peak.exceedFrame, 1);
  assert.ok(Math.abs(peak.exceedSeconds - 0.1) < 1e-9);
});
