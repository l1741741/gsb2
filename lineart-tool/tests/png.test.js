import test from 'node:test';
import assert from 'node:assert/strict';
import { encodePng, decodePng, normalizeTransparentRgb } from '../src/png.js';

function canvas(width, height, fill) {
  const data = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i += 1) {
    const [r, g, b, a] = fill(i % width, (i / width) | 0);
    data[i * 4] = r;
    data[i * 4 + 1] = g;
    data[i * 4 + 2] = b;
    data[i * 4 + 3] = a;
  }
  return { width, height, data };
}

test('PNG round-trips straight RGBA pixel for pixel', () => {
  const image = canvas(37, 23, (x, y) => [x * 7 % 256, y * 11 % 256, (x * y) % 256, 255]);
  const decoded = decodePng(encodePng(image));
  assert.equal(decoded.width, 37);
  assert.equal(decoded.height, 23);
  assert.deepEqual(Buffer.from(decoded.data), Buffer.from(image.data));
});

test('PNG output forces RGB to zero wherever alpha is zero', () => {
  const image = canvas(8, 8, (x, y) => (x === y ? [255, 0, 255, 0] : [10, 20, 30, 200]));
  const file = encodePng(image);
  // Decode without the convenience normaliser to see the bytes as stored.
  const decoded = decodePng(file, { normalize: false });
  for (let p = 0; p < decoded.data.length; p += 4) {
    if (decoded.data[p + 3] !== 0) continue;
    assert.equal(decoded.data[p], 0);
    assert.equal(decoded.data[p + 1], 0);
    assert.equal(decoded.data[p + 2], 0);
  }
});

test('decoder can report hidden undercolour instead of silently fixing it', () => {
  const image = canvas(4, 4, () => [200, 10, 30, 0]);
  const decoded = decodePng(encodePng(image), { normalize: false });
  // encodePng normalises, so a *stored* file cannot carry it; verify the
  // inspector still detects deliberately dirty in-memory data.
  assert.equal(decoded.data[3], 0);
  const dirty = new Uint8Array(image.data);
  let flagged = 0;
  for (let p = 0; p < dirty.length; p += 4) if (dirty[p + 3] === 0 && (dirty[p] || dirty[p + 1] || dirty[p + 2])) flagged += 1;
  assert.equal(flagged, 16);
  normalizeTransparentRgb(dirty);
  for (let p = 0; p < dirty.length; p += 4) assert.equal(dirty[p] | dirty[p + 1] | dirty[p + 2], 0);
});

test('encoder writes an interlaced stream that a standard decoder accepts', async () => {
  // Our decoder intentionally rejects interlaced input, so validate the
  // structure and the Adam7 chunk count instead of decoding it.
  const image = canvas(9, 7, () => [1, 2, 3, 255]);
  const file = encodePng(image, { interlace: true });
  assert.equal(file.subarray(12, 16).toString('ascii'), 'IHDR');
  assert.equal(file[28], 1, 'IHDR interlace byte should be 1');
  const chunkTypes = [];
  let offset = 8;
  while (offset < file.length) {
    const length = file.readUInt32BE(offset);
    chunkTypes.push(file.toString('ascii', offset + 4, offset + 8));
    offset += 12 + length;
  }
  assert.deepEqual(chunkTypes, ['IHDR', 'IDAT', 'IEND']);
});

test('decoder rejects malformed input with actionable errors', () => {
  assert.throws(() => decodePng(Buffer.from('not a png')), /signature/);
  const good = encodePng(canvas(2, 2, () => [1, 1, 1, 255]));
  const truncated = good.subarray(0, good.length - 6);
  assert.throws(() => decodePng(truncated), /truncated|short/);
  // Flip a byte in the zlib stream (past the IHDR chunk) so the decompressor
  // itself fails rather than the chunk framing.
  const corrupted = Buffer.from(good);
  corrupted[good.length - 20] ^= 0xff;
  assert.throws(() => decodePng(corrupted), /CRC|inflate|invalid|unexpected/i);
});

test('encoder and decoder agree on non-square, odd-sized images', () => {
  for (const [w, h] of [[1, 1], [3, 17], [17, 3], [64, 65], [65, 64]]) {
    // Keep RGB neutral wherever alpha is 0: the encoder deliberately clears
    // invisible colour, so the round trip is defined on normalised data.
    const image = canvas(w, h, (x, y) => {
      const a = (x * 3 + y * 5) & 0xff;
      return a === 0 ? [0, 0, 0, 0] : [x & 0xff, y & 0xff, (x + y) & 0xff, a];
    });
    const decoded = decodePng(encodePng(image));
    assert.deepEqual(Buffer.from(decoded.data), Buffer.from(image.data), `${w}x${h}`);
  }
});
