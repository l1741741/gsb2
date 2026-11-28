import test from 'node:test';
import assert from 'node:assert/strict';
import { parseWavHeader } from '../src/wav.js';
import { decodeChannels } from '../src/wavwriter.js';
import { amplitudeToDbfs, correlate, measureChannels, polarityHints, correlationHints } from '../src/analysis.js';
import { syntheticSixChannel, syntheticRamp } from './helpers/synthetic.js';

function sine(frequency, sampleRate, frames, amplitude = 0.5, phase = 0) {
  const samples = new Float32Array(frames);
  for (let frame = 0; frame < frames; frame += 1) {
    samples[frame] = amplitude * Math.sin((2 * Math.PI * frequency * frame) / sampleRate + phase);
  }
  return samples;
}

test('dBFS helpers are exact at full scale and silence', () => {
  assert.equal(amplitudeToDbfs(1), 0);
  assert.equal(amplitudeToDbfs(0.5), 20 * Math.log10(0.5));
  assert.equal(amplitudeToDbfs(0), -Infinity);
  assert.equal(amplitudeToDbfs(null), null);
});

test('measures peak and RMS per channel without fusing silent channels together', () => {
  const sampleRate = 48000;
  const frames = 4800;
  const a = sine(440, sampleRate, frames, 0.5);
  const b = new Float32Array(frames); // exact digital silence
  const c = sine(220, sampleRate, frames, 0.1);
  const analysis = measureChannels([a, b, c], sampleRate);
  assert.equal(analysis.channels.length, 3);
  assert.ok(Math.abs(analysis.channels[0].peak - 0.5) < 0.01);
  assert.equal(analysis.channels[1].peak, 0);
  assert.equal(analysis.channels[1].rms, 0);
  assert.equal(analysis.channels[1].exactZeroFrames, frames);
  assert.ok(Math.abs(analysis.channels[2].peak - 0.1) < 0.01);
  // A silent channel is reported as fully silent; no role is assigned.
  assert.equal(analysis.channels[1].activeFrames, 0);
  assert.ok(!('lfe' in analysis.channels[1]), 'silence must not be labelled LFE or anything else');
});

test('long silence runs are reported with exact start/end and digital-zero flag', () => {
  const sampleRate = 8000;
  const frames = 8000;
  // 301 Hz keeps the tone non-zero at frames 2000 and 6000, so the reported
  // run boundaries are exactly the frames that were zeroed.
  const samples = sine(301, sampleRate, frames, 0.4);
  for (let frame = 2000; frame < 6000; frame += 1) samples[frame] = 0;
  const analysis = measureChannels([samples], sampleRate);
  const regions = analysis.channels[0].silentRegions;
  assert.equal(regions.length, 1);
  assert.equal(regions[0].startFrame, 2000);
  assert.equal(regions[0].endFrame, 6000);
  assert.equal(regions[0].exactZero, true);
  assert.ok(Math.abs(regions[0].durationSeconds - 0.5) < 1e-9);
});

test('a short dip is not reported as a long silence', () => {
  const sampleRate = 8000;
  const frames = 8000;
  const samples = sine(300, sampleRate, frames, 0.4);
  for (let frame = 1000; frame < 1500; frame += 1) samples[frame] = 0; // 62 ms
  const analysis = measureChannels([samples], sampleRate);
  assert.equal(analysis.channels[0].silentRegions.length, 0);
});

test('low-level but non-zero content is distinguished from digital silence', () => {
  const sampleRate = 8000;
  const frames = 8000;
  const samples = new Float32Array(frames);
  for (let frame = 0; frame < frames; frame += 1) {
    // dither-style low-level noise, around -110 dBFS, never exactly zero
    samples[frame] = frame % 2 === 0 ? 3e-6 : -3e-6;
  }
  const analysis = measureChannels([samples], sampleRate);
  assert.equal(analysis.channels[0].silentRegions.length, 1);
  assert.equal(analysis.channels[0].silentRegions[0].exactZero, false);
});

test('correlation is null for a flat channel and ±1 for identical/inverted tones', () => {
  const frames = 4800;
  const a = sine(440, 48000, frames, 0.5);
  const flat = new Float32Array(frames);
  const inverted = a.map((value) => -value);
  const shifted = sine(440, 48000, frames, 0.5, Math.PI / 2);
  assert.equal(correlate(a, flat), null);
  assert.ok(Math.abs(correlate(a, a) - 1) < 1e-6);
  assert.ok(Math.abs(correlate(a, inverted) + 1) < 1e-6);
  assert.ok(Math.abs(correlate(a, shifted)) < 1e-3);
});

test('polarity hints expose an inverted pair and are tagged as hints only', () => {
  const spec = syntheticSixChannel({ frames: 48000 });
  const header = parseWavHeader(spec.buffer);
  const decoded = decodeChannels(spec.buffer, header);
  const hints = polarityHints(decoded.channels, header.format.sampleRate);
  assert.equal(hints.hintOnly, true);
  assert.ok(hints.polarity.length >= 1);
  const pair = hints.polarity.find((candidate) => candidate.a === 2 && candidate.b === 4);
  assert.ok(pair, 'expected the inverted FC/BL pair to surface');
  assert.ok(pair.correlation <= -0.75);
  // Hints must not become a mapping of any kind.
  assert.equal('mapping' in hints, false);
  assert.equal('layout' in hints, false);
});

test('correlation matrix is symmetric and self-correlation is 1', () => {
  const spec = syntheticRamp({ channels: 4, frames: 2048 });
  const header = parseWavHeader(spec.buffer);
  const decoded = decodeChannels(spec.buffer, header);
  const hints = correlationHints(decoded.channels, header.format.sampleRate, { maxLagMs: 0 });
  for (let i = 0; i < 4; i += 1) {
    assert.equal(hints.matrix[i][i], 1);
    for (let j = 0; j < 4; j += 1) {
      assert.equal(hints.matrix[i][j], hints.matrix[j][i]);
    }
  }
});

test('measureChannels rejects mismatched lengths instead of truncating', () => {
  assert.throws(() => measureChannels([new Float32Array(10), new Float32Array(9)], 48000), /mismatched frame counts/);
  assert.throws(() => measureChannels([], 48000), /non-empty array/);
});
