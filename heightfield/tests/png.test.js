import test from 'node:test';
import assert from 'node:assert/strict';
import { decodePng, encodeGrayPng, encodePng, sampleUint16 } from '../src/png.js';

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

async function roundTripGray(width, height, bytes) {
  const encoded = await encodeGrayPng(width, height, bytes);
  const decoded = await decodePng(encoded);
  assert.equal(decoded.width, width);
  assert.equal(decoded.height, height);
  assert.equal(decoded.bitDepth, 8);
  assert.equal(decoded.colorType, 0);
  assert.deepEqual(Array.from(decoded.data), Array.from(bytes));
  return decoded;
}

test('encodes and decodes an 8-bit grayscale PNG byte-for-byte', async () => {
  const width = 7;
  const height = 4;
  const gray = new Uint8Array(width * height);
  for (let i = 0; i < gray.length; i += 1) gray[i] = (i * 37) % 256;
  await roundTripGray(width, height, gray);
});

test('larger grayscale image survives PNG filters and zlib round trip', async () => {
  const width = 137;
  const height = 91;
  const gray = new Uint8Array(width * height);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      gray[y * width + x] = (x * 3 + y * 7 + ((x ^ y) & 31)) & 0xff;
    }
  }
  await roundTripGray(width, height, gray);
});

test('RGB and RGBA encodes decode with the same channel layout', async () => {
  const width = 3;
  const height = 2;
  const rgb = new Uint8Array([
    1, 2, 3, 40, 50, 60, 200, 210, 220,
    0, 0, 0, 128, 96, 64, 255, 255, 255,
  ]);
  const rgbPng = await encodePng(width, height, 3, rgb);
  const rgbDecoded = await decodePng(rgbPng);
  assert.equal(rgbDecoded.channels, 3);
  assert.deepEqual(Array.from(rgbDecoded.data), Array.from(rgb));

  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0; i < rgb.length; i += 1) rgba[(i / 3 | 0) * 4 + i % 3] = rgb[i];
  for (let i = 0; i < width * height; i += 1) rgba[i * 4 + 3] = 255 - i * 40;
  const rgbaPng = await encodePng(width, height, 4, rgba);
  const rgbaDecoded = await decodePng(rgbaPng);
  assert.equal(rgbaDecoded.channels, 4);
  assert.deepEqual(Array.from(rgbaDecoded.data), Array.from(rgba));
});

test('decodes all five PNG row filter types on a hand-built image', async () => {
  // Build one image, re-encode is always filter 0, so instead craft a raw
  // payload with one row per filter type and compress it ourselves.
  const width = 4;
  const height = 5;
  const channels = 1;
  const stride = width * channels;
  const sourceRows = [
    [10, 20, 30, 40],
    [15, 25, 35, 45],
    [12, 22, 32, 42],
    [18, 28, 38, 48],
    [14, 24, 34, 44],
  ];
  const filtered = new Uint8Array(height * (1 + stride));
  const prev = new Uint8Array(stride);
  for (let row = 0; row < height; row += 1) {
    const filterType = row; // rows 0..4 exercise filters 0..4
    const base = row * (1 + stride);
    filtered[base] = filterType;
    for (let i = 0; i < stride; i += 1) {
      const current = sourceRows[row][i];
      const left = i >= channels ? sourceRows[row][i - channels] : 0;
      const up = row > 0 ? sourceRows[row - 1][i] : 0;
      const upLeft = row > 0 && i >= channels ? sourceRows[row - 1][i - channels] : 0;
      let raw;
      if (filterType === 0) raw = current;
      else if (filterType === 1) raw = current - left;
      else if (filterType === 2) raw = current - up;
      else if (filterType === 3) raw = current - ((left + up) >> 1);
      else {
        const p = left + up - upLeft;
        const pa = Math.abs(p - left);
        const pb = Math.abs(p - up);
        const pc = Math.abs(p - upLeft);
        const predictor = pa <= pb && pa <= pc ? left : pb <= pc ? up : upLeft;
        raw = current - predictor;
      }
      filtered[base + 1 + i] = raw & 0xff;
    }
    prev.set(sourceRows[row]);
  }
  const compressed = new Uint8Array(
    await new Response(
      new Blob([filtered]).stream().pipeThrough(new CompressionStream('deflate')),
    ).arrayBuffer(),
  );

  // Assemble a minimal grayscale 8-bit PNG.
  const ihdr = new Uint8Array(13);
  const view = new DataView(ihdr.buffer);
  view.setUint32(0, width, false);
  view.setUint32(4, height, false);
  ihdr[8] = 8;
  ihdr[9] = 0;

  const crcTable = CRC_TABLE;
  const chunk = (type, data) => {
    const typeBytes = Uint8Array.from([...type].map((c) => c.charCodeAt(0)));
    const length = new Uint8Array(4);
    new DataView(length.buffer).setUint32(0, data.length, false);
    const body = new Uint8Array(typeBytes.length + data.length);
    body.set(typeBytes);
    body.set(data, typeBytes.length);
    const crc = new Uint8Array(4);
    new DataView(crc.buffer).setUint32(0, crc32(body), false);
    return [length, body, crc];
  };
  const signature = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
  const parts = [signature, ...chunk('IHDR', ihdr), ...chunk('IDAT', compressed), ...chunk('IEND', new Uint8Array(0))];
  const png = new Uint8Array(parts.reduce((sum, p) => sum + p.length, 0));
  let offset = 0;
  for (const part of parts) {
    png.set(part, offset);
    offset += part.length;
  }

  const decoded = await decodePng(png);
  assert.deepEqual(
    Array.from(decoded.data),
    sourceRows.flat(),
  );
});

test('sampleUint16 scales 8-bit samples into the 16-bit range preserving endpoints', async () => {
  const gray = new Uint8Array([0, 1, 128, 255]);
  const png = await decodePng(await encodeGrayPng(4, 1, gray));
  assert.equal(sampleUint16(png, 0, 0, 0), 0);
  assert.equal(sampleUint16(png, 3, 0, 0), 65535);
  assert.equal(sampleUint16(png, 2, 0, 0), 128 * 257);
});

test('rejects non-PNG input and interlaced headers', async () => {
  await assert.rejects(() => decodePng(new Uint8Array([1, 2, 3, 4, 5])), /signature/);
  const ihdr = new Uint8Array(13);
  const view = new DataView(ihdr.buffer);
  view.setUint32(0, 2, false);
  view.setUint32(4, 2, false);
  ihdr[8] = 8;
  ihdr[9] = 0;
  ihdr[12] = 1; // Adam7
  const signature = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
  const typeBytes = Uint8Array.from([73, 72, 68, 82]); // IHDR
  const body = new Uint8Array(typeBytes.length + ihdr.length);
  body.set(typeBytes);
  body.set(ihdr, typeBytes.length);
  const crc = new Uint8Array(4);
  new DataView(crc.buffer).setUint32(0, crc32(body), false);
  const len = new Uint8Array(4);
  new DataView(len.buffer).setUint32(0, ihdr.length, false);
  const fake = new Uint8Array(signature.length + len.length + body.length + crc.length);
  let offset = 0;
  fake.set(signature, offset); offset += signature.length;
  fake.set(len, offset); offset += len.length;
  fake.set(body, offset); offset += body.length;
  fake.set(crc, offset);
  await assert.rejects(() => decodePng(fake), /interlac/);
});
