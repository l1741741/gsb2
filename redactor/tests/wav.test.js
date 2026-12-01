import test from 'node:test';
import assert from 'node:assert/strict';
import { decodeWav, encodeWav } from '../src/wav.js';

test('round-trips 16-bit integer PCM exactly', () => {
  const left = new Float64Array([0, 1 / 32768, -1 / 32768, 0.5, -0.5, 12345 / 32768, -32768 / 32768, 32767 / 32768]);
  const right = new Float64Array(left.length).fill(-0.25);
  const bytes = encodeWav([left, right], 48_000, 16);
  const decoded = decodeWav(bytes);

  assert.equal(decoded.sampleRate, 48_000);
  assert.equal(decoded.channels, 2);
  assert.equal(decoded.bitsPerSample, 16);
  assert.equal(decoded.sampleCount, left.length);
  for (let i = 0; i < left.length; i += 1) {
    assert.equal(decoded.data[0][i], left[i]);
    assert.equal(decoded.data[1][i], right[i]);
  }
});

test('round-trips 24-bit and 32-bit PCM exactly', () => {
  for (const bits of [24, 32]) {
    const scale = 2 ** (bits - 1);
    const samples = new Float64Array([0, 1 / scale, -1 / scale, 0.25, -0.75, (scale - 1) / scale, -1]);
    const decoded = decodeWav(encodeWav([samples], 44_100, bits));
    assert.equal(decoded.bitsPerSample, bits, `${bits}-bit depth survives`);
    for (let i = 0; i < samples.length; i += 1) assert.equal(decoded.data[0][i], samples[i], `${bits}-bit sample ${i}`);
  }
});

test('writes a standard 44-byte RIFF header with the declared sizes', () => {
  const frames = 16;
  const bytes = encodeWav([new Float64Array(frames), new Float64Array(frames)], 48_000, 16);
  const view = new DataView(bytes.buffer);

  assert.equal(String.fromCharCode(...bytes.subarray(0, 4)), 'RIFF');
  assert.equal(String.fromCharCode(...bytes.subarray(8, 12)), 'WAVE');
  assert.equal(String.fromCharCode(...bytes.subarray(12, 16)), 'fmt ');
  assert.equal(view.getUint32(16, true), 16);
  assert.equal(view.getUint16(20, true), 1, 'integer PCM tag');
  assert.equal(view.getUint16(22, true), 2);
  assert.equal(view.getUint32(24, true), 48_000);
  assert.equal(view.getUint32(28, true), 48_000 * 4);
  assert.equal(view.getUint16(32, true), 4);
  assert.equal(view.getUint16(34, true), 16);
  assert.equal(String.fromCharCode(...bytes.subarray(36, 40)), 'data');
  assert.equal(view.getUint32(40, true), frames * 4);
  assert.equal(bytes.byteLength, 44 + frames * 4);
});

test('rejects float WAV input explicitly instead of silently re-quantising it', () => {
  const bytes = encodeWav([new Float64Array(8).fill(0.1)], 48_000, 16);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  view.setUint16(20, 3, true); // WAVE_FORMAT_IEEE_FLOAT
  assert.throws(() => decodeWav(bytes), /integer PCM is required/);
});

test('rejects truncated chunks and non-WAV data', () => {
  const bytes = encodeWav([new Float64Array(8)], 48_000, 16);
  assert.throws(() => decodeWav(bytes.subarray(0, bytes.length - 4)), /truncated/);
  assert.throws(() => decodeWav(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12])), /not a RIFF/);
});

test('reads WAVE_FORMAT_EXTENSIBLE PCM and honours the valid-bits field', () => {
  // Build a 20-bit-in-24-bit extensible file manually: header is 68 bytes.
  const channels = 1;
  const sampleRate = 48_000;
  const bits = 24;
  const frames = 4;
  const dataSize = frames * 3;
  const bytes = new Uint8Array(68 + dataSize);
  const view = new DataView(bytes.buffer);
  const ascii = (offset, text) => {
    for (let i = 0; i < text.length; i += 1) bytes[offset + i] = text.charCodeAt(i);
  };
  ascii(0, 'RIFF');
  view.setUint32(4, bytes.length - 8, true);
  ascii(8, 'WAVE');
  ascii(12, 'fmt ');
  view.setUint32(16, 40, true);
  view.setUint16(20, 0xfffe, true); // WAVE_FORMAT_EXTENSIBLE
  view.setUint16(22, channels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 3, true);
  view.setUint16(32, 3, true);
  view.setUint16(34, bits, true);
  view.setUint16(36, 22, true); // cbSize
  view.setUint16(38, 20, true); // valid bits
  view.setUint32(40, 0, true); // channel mask
  view.setUint16(44, 1, true); // sub-format GUID starts with the PCM tag
  ascii(60, 'data');
  view.setUint32(64, dataSize, true);
  // Sample 0: 0x100000 (positive), then 0, then -1 LSB step.
  bytes[68] = 0x00; bytes[69] = 0x00; bytes[70] = 0x10;
  bytes[71] = 0; bytes[72] = 0; bytes[73] = 0;
  bytes[74] = 0xff; bytes[75] = 0xff; bytes[76] = 0xff;

  const decoded = decodeWav(bytes);
  assert.equal(decoded.bitsPerSample, 24, 'container width drives decoding');
  assert.equal(decoded.validBits, 20, 'the valid-bits field is reported separately');
  assert.equal(decoded.data[0][0], 0x100000 / 8388608);
  assert.equal(decoded.data[0][2], -1 / 8388608);
});

test('handles a mono 8-bit file without signedness surprises', () => {
  const samples = new Float64Array([0, 1 / 128, -1 / 128, 0.5, -0.5]);
  const decoded = decodeWav(encodeWav([samples], 8_000, 8));
  assert.equal(decoded.bitsPerSample, 8);
  for (let i = 0; i < samples.length; i += 1) assert.equal(decoded.data[0][i], samples[i]);
});
