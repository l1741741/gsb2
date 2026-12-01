import test from 'node:test';
import assert from 'node:assert/strict';
import { crc32, createImage, decodePng, encodePng } from '../../tools/lineart/png.js';

function solidImage(width, height, [r, g, b, a]) {
  const data = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i += 1) {
    data[i * 4] = r;
    data[i * 4 + 1] = g;
    data[i * 4 + 2] = b;
    data[i * 4 + 3] = a;
  }
  return { width, height, data };
}

test('PNG encode/decode round-trips straight alpha and leaves transparent RGB zeroed', () => {
  const image = solidImage(7, 5, [200, 30, 40, 255]);
  // Punch a hole and give it a hidden red backdrop; the encoder writes the
  // bytes it is given, and the rest of the tool zeroes transparent RGB.
  for (let i = 0; i < 5; i += 1) {
    const offset = i * 4;
    image.data[offset] = 255;
    image.data[offset + 3] = 0;
  }
  const decoded = decodePng(encodePng(image));
  assert.equal(decoded.width, 7);
  assert.equal(decoded.height, 5);
  for (let i = 0; i < 5; i += 1) {
    assert.equal(decoded.data[i * 4 + 3], 0);
  }
  assert.deepEqual([...decoded.data.subarray(20, 24)], [200, 30, 40, 255]);
});

test('PNG round-trip preserves odd sizes and every alpha step', () => {
  const width = 13;
  const height = 9;
  const data = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i += 1) {
    data[i * 4] = i % 256;
    data[i * 4 + 1] = (i * 7) % 256;
    data[i * 4 + 2] = (i * 13) % 256;
    data[i * 4 + 3] = i % 256;
  }
  const image = createImage(width, height, data);
  const decoded = decodePng(encodePng(image));
  assert.deepEqual([...decoded.data], [...data]);
});

test('decoding rejects a corrupted CRC instead of silently accepting pixels', () => {
  const bytes = encodePng(solidImage(4, 4, [1, 2, 3, 255]));
  // Corrupt the first IDAT payload byte.
  const copy = Uint8Array.from(bytes);
  const index = copy.indexOf(0x49); // 'I' of IDAT
  copy[index + 6] ^= 0xff;
  assert.throws(() => decodePng(copy), /CRC mismatch/);
});

test('decoding rejects non-PNG and truncated input', () => {
  assert.throws(() => decodePng(Uint8Array.of(1, 2, 3, 4)), /not a PNG/);
  const bytes = encodePng(solidImage(3, 3, [0, 0, 0, 0]));
  assert.throws(() => decodePng(bytes.subarray(0, 20)), /truncated|CRC/);
});

test('CRC32 matches the standard PNG test vector', () => {
  const ascii = Uint8Array.from([0x49, 0x45, 0x4e, 0x44]); // "IEND"
  assert.equal(crc32(ascii), 0xae426082);
});

test('createImage validates dimensions and data length', () => {
  assert.throws(() => createImage(0, 4, new Uint8Array(0)), /positive integers/);
  assert.throws(() => createImage(2, 2, new Uint8Array(4)), /does not match/);
});
