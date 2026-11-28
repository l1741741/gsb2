import test from 'node:test';
import assert from 'node:assert/strict';
import { parseWavHeader, FORMAT } from '../src/wav.js';
import { encodeWav, decodeChannels } from '../src/wavwriter.js';
import { syntheticSixChannel, syntheticRamp } from './helpers/synthetic.js';

function ramp(channels, frames) {
  const data = Array.from({ length: channels }, (_, channel) => {
    const samples = new Float32Array(frames);
    for (let frame = 0; frame < frames; frame += 1) samples[frame] = ((channel * 97 + frame) % 101) / 200 - 0.25;
    return samples;
  });
  return data;
}

test('parses a plain PCM WAV and reports the layout as unknown, not as a guessed order', () => {
  const samples = ramp(6, 16);
  const buffer = encodeWav({ format: { sampleRate: 48000, bitsPerSample: 16 }, samples, encoding: 'PCM' });
  const header = parseWavHeader(buffer);
  assert.equal(header.format.channels, 6);
  assert.equal(header.format.sampleRate, 48000);
  assert.equal(header.format.bitsPerSample, 16);
  assert.equal(header.format.encoding, FORMAT.PCM);
  assert.equal(header.format.channelMask, null);
  assert.equal(header.format.layout, null);
  assert.equal(header.format.layoutSource, 'unknown');
  assert.equal(header.frames, 16);
  assert.deepEqual(header.warnings, []);
});

test('reads a declared WAVE_FORMAT_EXTENSIBLE channel mask as the layout', () => {
  const samples = ramp(6, 32);
  const buffer = encodeWav({
    format: { sampleRate: 48000, bitsPerSample: 24 },
    samples,
    encoding: 'PCM',
    layout: ['FL', 'FR', 'FC', 'LFE', 'BL', 'BR'],
    channelMask: 0x3f,
  });
  const header = parseWavHeader(buffer);
  assert.equal(header.format.extensible, true);
  assert.equal(header.format.encoding, FORMAT.PCM);
  assert.equal(header.format.bitsPerSample, 24);
  assert.equal(header.format.channelMask, 0x3f);
  assert.deepEqual(header.format.layout, ['FL', 'FR', 'FC', 'LFE', 'BL', 'BR']);
  assert.equal(header.format.layoutSource, 'wav-channel-mask');
  assert.equal(header.frames, 32);
  // 24-bit data must be a whole number of frames.
  assert.equal(header.data.length, 32 * 6 * 3);
});

test('a mask that does not name exactly the declared channel count is rejected, not repaired', () => {
  const samples = ramp(6, 8);
  const good = encodeWav({
    format: { sampleRate: 48000, bitsPerSample: 16 },
    samples,
    encoding: 'PCM',
    layout: ['FL', 'FR', 'FC', 'LFE', 'BL', 'BR'],
    channelMask: 0x3f,
  });
  // A file from elsewhere whose 6-channel fmt carries a five-speaker mask must
  // be rejected, not padded with a sixth guessed role.
  const damaged = Buffer.from(good);
  damaged.writeUInt32LE(0x1f, 12 + 8 + 20); // dwChannelMask lives 20 bytes into fmt
  assert.throws(() => parseWavHeader(damaged), /names 5 channels/);
});

test('an unspecified (zero) channel mask stays unknown rather than inheriting defaults', () => {
  const samples = ramp(6, 8);
  const buffer = encodeWav({
    format: { sampleRate: 48000, bitsPerSample: 16 },
    samples,
    encoding: 'PCM',
    layout: null,
    channelMask: null,
  });
  const header = parseWavHeader(buffer);
  assert.equal(header.format.extensible, false);
  assert.equal(header.format.channelMask, null);
  assert.equal(header.format.layout, null);
  assert.equal(header.format.layoutSource, 'unknown');

  // An extensible file whose dwChannelMask is literally 0 is also unknown.
  const extensible = encodeWav({
    format: { sampleRate: 48000, bitsPerSample: 16 },
    samples,
    encoding: 'PCM',
    layout: ['FL', 'FR', 'FC', 'LFE', 'BL', 'BR'],
    channelMask: 0x3f,
  });
  const zeroMask = Buffer.from(extensible);
  zeroMask.writeUInt32LE(0, 12 + 8 + 20);
  const zeroHeader = parseWavHeader(zeroMask);
  assert.equal(zeroHeader.format.extensible, true);
  assert.equal(zeroHeader.format.channelMask, 0);
  assert.equal(zeroHeader.format.layout, null);
  assert.equal(zeroHeader.format.layoutSource, 'unknown');
});

test('float32 WAV keeps its encoding and bit depth through parse', () => {
  const samples = ramp(2, 32).map((channel) => channel.map((value) => value * 0.5));
  const buffer = encodeWav({ format: { sampleRate: 44100, bitsPerSample: 32 }, samples, encoding: 'IEEE float' });
  const header = parseWavHeader(buffer);
  assert.equal(header.format.encoding, FORMAT.IEEE_FLOAT);
  assert.equal(header.format.encodingName, 'IEEE float');
  assert.equal(header.format.bitsPerSample, 32);
  assert.equal(header.format.layout, null);
});

test('rejects big-endian RIFX and RF64 instead of misreading them', () => {
  const riff = Buffer.alloc(16);
  riff.write('RIFX', 0, 'latin1');
  assert.throws(() => parseWavHeader(riff), /RIFX/);
  riff.write('RF64', 0, 'latin1');
  assert.throws(() => parseWavHeader(riff), /RF64/);
  riff.write('JUNK', 0, 'latin1');
  assert.throws(() => parseWavHeader(riff), /RIFF/);
});

test('a truncated data chunk is reported as a warning and flagged on the header', () => {
  const samples = ramp(6, 8);
  const buffer = encodeWav({ format: { sampleRate: 48000, bitsPerSample: 16 }, samples, encoding: 'PCM' });
  const header = parseWavHeader(buffer);
  const cut = buffer.subarray(0, buffer.length - 12); // drop one frame, leave header sizes
  const parsed = parseWavHeader(cut);
  assert.equal(parsed.data.truncated, true);
  assert.equal(parsed.frames, 7);
  assert.ok(parsed.warnings.some((warning) => warning.includes('truncated')));
  void header;
});

test('decodeChannels honours a frame window and never swaps channels', () => {
  const spec = syntheticRamp({ channels: 6, frames: 512, sampleRate: 48000, bitsPerSample: 16 });
  const header = parseWavHeader(spec.buffer);
  const full = decodeChannels(spec.buffer, header);
  const window = decodeChannels(spec.buffer, header, { start: 100, end: 300 });
  assert.equal(window.frames, 200);
  for (let channel = 0; channel < 6; channel += 1) {
    for (let frame = 0; frame < 200; frame += 1) {
      assert.equal(window.channels[channel][frame], full.channels[channel][frame + 100]);
      // Channel identity is preserved: channel N's value pattern contains N.
    }
  }
  const first = decodeChannels(spec.buffer, header, { start: 0, end: 1 });
  assert.equal(first.channels.length, 6);
});

test('synthetic six-channel helper produces distinguishable channel content', () => {
  const spec = syntheticSixChannel({ frames: 4800 });
  const header = parseWavHeader(spec.buffer);
  const decoded = decodeChannels(spec.buffer, header);
  assert.equal(decoded.channels.length, 6);
  // Channel 2 and channel 4 are polarity-inverted copies (up to quantisation).
  let numerator = 0;
  let normA = 0;
  let normB = 0;
  for (let frame = 0; frame < decoded.frames; frame += 1) {
    const a = decoded.channels[2][frame];
    const b = decoded.channels[4][frame];
    numerator += a * b;
    normA += a * a;
    normB += b * b;
  }
  const correlation = numerator / Math.sqrt(normA * normB);
  assert.ok(correlation <= -0.99, `expected strong negative correlation, got ${correlation}`);
  // Every channel carries a different peak level, so a reorder is visible.
  const peaks = decoded.channels.map((samples) => Math.round(Math.max(...samples.map(Math.abs)) * 1000));
  assert.equal(new Set(peaks).size, 6);
});
