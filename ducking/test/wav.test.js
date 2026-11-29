import test from 'node:test';
import assert from 'node:assert/strict';
import { encodeWav, parseWav, WavError } from '../src/wav-format.js';

function roundTrip(bitDepth, encoding, data, sampleRate = 8000, channels = 2) {
  const buffer = encodeWav({ sampleRate, channels, bitDepth, encoding, data });
  return parseWav(buffer);
}

test('round-trips every supported integer depth within quantisation error', () => {
  const data = new Float64Array([-1, -0.5, 0, 0.5, 1, 0.333, -0.001, 0.7]);
  const tolerances = { 8: 1 / 100, 16: 1 / 30000, 24: 1 / 7000000, 32: 1 / 1000 };
  for (const bitDepth of [8, 16, 24, 32]) {
    const parsed = roundTrip(bitDepth, 'int', data);
    assert.equal(parsed.bitDepth, bitDepth);
    assert.equal(parsed.encoding, 'int');
    assert.equal(parsed.channels, 2);
    assert.equal(parsed.sampleRate, 8000);
    for (let i = 0; i < data.length; i += 1) {
      assert.ok(Math.abs(parsed.data[i] - data[i]) <= tolerances[bitDepth], `bit ${bitDepth} sample ${i}`);
    }
  }
});

test('round-trips 32 and 64 bit float losslessly', () => {
  const data = new Float64Array([-1.0, -0.25, 0, 0.25, 1.0, 0.5]);
  for (const bitDepth of [32, 64]) {
    const parsed = roundTrip(bitDepth, 'float', data);
    assert.equal(parsed.encoding, 'float');
    assert.equal(parsed.bitDepth, bitDepth);
    for (let i = 0; i < data.length; i += 1) assert.equal(parsed.data[i], data[i]);
  }
});

test('parses WAVE_FORMAT_EXTENSIBLE PCM (ffmpeg style 24-bit)', () => {
  // Build an extensible header by hand: fmt chunk of 40 bytes plus 2 silent frames.
  const extensible = new Uint8Array(12 + 8 + 40 + 8 + 2 * 6);
  const view = new DataView(extensible.buffer);
  extensible.set([0x52, 0x49, 0x46, 0x46], 0);
  view.setUint32(4, extensible.length - 8, true);
  extensible.set([0x57, 0x41, 0x56, 0x45], 8);
  extensible.set([0x66, 0x6d, 0x74, 0x20], 12);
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
  // Sub-format GUID for PCM at offset 44:
  //   bytes 0-1 tag, 2-3 zero, 4-5 0x0010, 6-7 zero, 8-15 standard tail.
  view.setUint16(44, 1, true);
  view.setUint16(46, 0, true);
  view.setUint16(48, 0x0010, true);
  view.setUint16(50, 0, true);
  extensible.set([0x80, 0x00, 0x00, 0xaa, 0x00, 0x38, 0x9b, 0x71], 52);
  extensible.set([0x64, 0x61, 0x74, 0x61], 60); // "data"
  view.setUint32(64, 2 * 6, true);
  const parsed = parseWav(extensible, 'extensible.wav');
  assert.equal(parsed.formatTag, 1);
  assert.equal(parsed.sampleRate, 44100);
  assert.equal(parsed.channels, 2);
  assert.equal(parsed.frames, 2);
});

test('rejects malformed and unsupported input with a clear message', () => {
  assert.throws(() => parseWav(new Uint8Array([1, 2, 3]), 'too-short.wav'), /too short/);
  const bad = new Uint8Array(12);
  bad.set([0x52, 0x49, 0x46, 0x46], 0); // RIFF but no WAVE
  assert.throws(() => parseWav(bad, 'bad.wav'), /RIFF\/WAVE/);
  // Float tag with 16 bits is invalid, checked once the container parses.
  const invalid = new Uint8Array(12 + 8 + 16 + 8 + 2);
  const iv = new DataView(invalid.buffer);
  invalid.set([0x52, 0x49, 0x46, 0x46], 0);
  iv.setUint32(4, invalid.length - 8, true);
  invalid.set([0x57, 0x41, 0x56, 0x45], 8);
  invalid.set([0x66, 0x6d, 0x74, 0x20], 12);
  iv.setUint32(16, 16, true);
  iv.setUint16(20, 3, true); // IEEE float
  iv.setUint16(22, 1, true);
  iv.setUint32(24, 8000, true);
  iv.setUint32(28, 16000, true);
  iv.setUint16(32, 2, true);
  iv.setUint16(34, 16, true); // ...but 16-bit
  invalid.set([0x64, 0x61, 0x74, 0x61], 36);
  iv.setUint32(40, 2, true);
  assert.throws(() => parseWav(invalid, 'invalid.wav'), /float format requires/);
});

test('integer encode clips instead of overflowing', () => {
  const parsed = roundTrip(16, 'int', new Float64Array([2.5, -2.5]));
  assert.ok(Math.abs(parsed.data[0] - 1) < 1e-4);
  assert.equal(parsed.data[1], -1);
});

test('WavError carries a useful name', () => {
  const error = new WavError('boom');
  assert.equal(error.name, 'WavError');
  assert.equal(error.message, 'boom');
});
