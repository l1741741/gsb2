import test from 'node:test';
import assert from 'node:assert/strict';
import { encodeWav, parseWav, WavError } from '../src/wav-format.js';

const SR = 8000;

function roundTrip(bitDepth, encoding, data, channels = 2) {
  return parseWav(encodeWav({ sampleRate: SR, channels, bitDepth, encoding, data }));
}

test('integer depths round-trip within quantisation error', () => {
  const samples = new Float64Array([-0.9, -0.5, 0, 0.25, 0.5, 0.9, 0.333, -0.001]);
  const tolerances = { 8: 1 / 120, 16: 1 / 30000, 24: 1 / 7000000, 32: 1 / 1000000 };
  for (const bitDepth of [8, 16, 24, 32]) {
    const parsed = roundTrip(bitDepth, 'int', samples);
    assert.equal(parsed.bitDepth, bitDepth);
    assert.equal(parsed.encoding, 'int');
    assert.equal(parsed.channels, 2);
    assert.equal(parsed.sampleRate, SR);
    for (let i = 0; i < samples.length; i += 1) {
      assert.ok(Math.abs(parsed.data[i] - samples[i]) <= tolerances[bitDepth], `bit ${bitDepth} sample ${i}`);
    }
  }
});

test('64-bit float round-trips exactly; 32-bit float within float32 precision', () => {
  const samples = new Float64Array([-1, -0.25, 0, 0.25, 1, 0.123456789]);
  const exact = roundTrip(64, 'float', samples);
  assert.equal(exact.encoding, 'float');
  assert.equal(exact.bitDepth, 64);
  for (let i = 0; i < samples.length; i += 1) assert.equal(exact.data[i], samples[i]);

  const single = roundTrip(32, 'float', samples);
  assert.equal(single.bitDepth, 32);
  for (let i = 0; i < samples.length; i += 1) {
    assert.ok(Math.abs(single.data[i] - samples[i]) <= Math.abs(samples[i]) * 2 ** -23 + 1e-9);
  }
});

test('mono 8-bit odd-length data is word-padded and still parses', () => {
  const parsed = roundTrip(8, 'int', new Float64Array([0.1, 0.2, -0.3]), 1);
  assert.equal(parsed.frames, 3);
  const bytes = encodeWav({ sampleRate: SR, channels: 1, bitDepth: 8, encoding: 'int', data: new Float64Array([0.1, 0.2, -0.3]) });
  assert.equal(bytes.length % 2, 0, 'RIFF length is even');
});

test('parses WAVE_FORMAT_EXTENSIBLE PCM (ffmpeg-style 24-bit)', () => {
  // Hand-built: 40-byte fmt chunk with the PCM sub-format GUID, 2 silent frames.
  const bytes = new Uint8Array(12 + 8 + 40 + 8 + 2 * 6);
  const view = new DataView(bytes.buffer);
  bytes.set([0x52, 0x49, 0x46, 0x46], 0); // RIFF
  view.setUint32(4, bytes.length - 8, true);
  bytes.set([0x57, 0x41, 0x56, 0x45], 8); // WAVE
  bytes.set([0x66, 0x6d, 0x74, 0x20], 12); // fmt
  view.setUint32(16, 40, true);
  view.setUint16(20, 0xfffe, true);
  view.setUint16(22, 2, true);
  view.setUint32(24, 44100, true);
  view.setUint32(28, 44100 * 6, true);
  view.setUint16(32, 6, true);
  view.setUint16(34, 24, true);
  view.setUint16(36, 22, true); // cbSize
  view.setUint16(38, 24, true); // valid bits
  view.setUint32(40, 0, true); // channel mask
  view.setUint16(44, 1, true); // sub-format tag: PCM
  view.setUint16(48, 0x0010, true);
  bytes.set([0x80, 0x00, 0x00, 0xaa, 0x00, 0x38, 0x9b, 0x71], 52);
  bytes.set([0x64, 0x61, 0x74, 0x61], 60); // data
  view.setUint32(64, 12, true);

  const parsed = parseWav(bytes, 'extensible.wav');
  assert.equal(parsed.formatTag, 1);
  assert.equal(parsed.sampleRate, 44100);
  assert.equal(parsed.channels, 2);
  assert.equal(parsed.bitDepth, 24);
  assert.equal(parsed.frames, 2);
});

test('integer encode clips to full scale and counts clipped samples', () => {
  const bytes = encodeWav({ sampleRate: SR, channels: 1, bitDepth: 16, encoding: 'int', data: new Float64Array([2.5, -2.5, 0.5]) });
  const parsed = parseWav(bytes);
  assert.ok(Math.abs(parsed.data[0] - 32767 / 32768) < 1e-9);
  assert.equal(parsed.data[1], -1);
  assert.equal(bytes.clipped, 2, 'only the two out-of-range samples count as clipped');
  assert.equal(bytes.peak, 2.5);
});

test('float encode does not clip and reports no clipped samples', () => {
  const bytes = encodeWav({ sampleRate: SR, channels: 1, bitDepth: 32, encoding: 'float', data: new Float64Array([2.5, -2.5]) });
  const parsed = parseWav(bytes);
  assert.equal(parsed.data[0], 2.5);
  assert.equal(bytes.clipped, 0);
});

test('rejects malformed and unsupported input with a clear message', () => {
  assert.throws(() => parseWav(new Uint8Array([1, 2, 3]), 'short.wav'), /too short/);
  const riffOnly = new Uint8Array(12);
  riffOnly.set([0x52, 0x49, 0x46, 0x46], 0);
  assert.throws(() => parseWav(riffOnly, 'riff.wav'), /RIFF\/WAVE/);

  const invalidFloat = new Uint8Array(12 + 8 + 16 + 8 + 2);
  const view = new DataView(invalidFloat.buffer);
  invalidFloat.set([0x52, 0x49, 0x46, 0x46], 0);
  view.setUint32(4, invalidFloat.length - 8, true);
  invalidFloat.set([0x57, 0x41, 0x56, 0x45], 8);
  invalidFloat.set([0x66, 0x6d, 0x74, 0x20], 12);
  view.setUint32(16, 16, true);
  view.setUint16(20, 3, true); // IEEE float
  view.setUint16(22, 1, true);
  view.setUint32(24, SR, true);
  view.setUint32(28, SR * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true); // 16-bit float is invalid
  invalidFloat.set([0x64, 0x61, 0x74, 0x61], 36);
  view.setUint32(40, 2, true);
  assert.throws(() => parseWav(invalidFloat, 'bad-float.wav'), /float format requires/);
});

test('WavError carries its name', () => {
  const error = new WavError('boom');
  assert.equal(error.name, 'WavError');
  assert.equal(error.message, 'boom');
});
