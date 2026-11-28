import test from 'node:test';
import assert from 'node:assert/strict';
import { crc32, decodePng, encodePng, PNG_SIGNATURE } from '../src/png.js';
import { createRaster } from '../src/raster.js';

function pngWithIhdr({ bitDepth = 8, interlace = 0 }) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(2, 0);
  ihdr.writeUInt32BE(2, 4);
  ihdr[8] = bitDepth;
  ihdr[9] = 6;
  ihdr[12] = interlace;
  const chunk = Buffer.alloc(25);
  chunk.writeUInt32BE(13, 0);
  chunk.write('IHDR', 4, 'ascii');
  ihdr.copy(chunk, 8);
  chunk.writeUInt32BE(crc32(chunk.subarray(4, 21)), 21);
  const iend = Buffer.alloc(12);
  iend.write('IEND', 4, 'ascii');
  iend.writeUInt32BE(crc32(iend.subarray(4, 8)), 8);
  return Buffer.concat([PNG_SIGNATURE, chunk, iend]);
}

function gradientRaster(width, height) {
  const raster = createRaster(width, height);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const i = (y * width + x) * 4;
      raster.data[i] = (x * 7 + y * 3) % 256;
      raster.data[i + 1] = (x * 2 + y * 11) % 256;
      raster.data[i + 2] = (x * 5 + y * 5) % 256;
      raster.data[i + 3] = (x * 13 + y * 17) % 256;
    }
  }
  return raster;
}

test('PNG encode/decode round-trips RGBA data exactly', () => {
  const raster = gradientRaster(13, 7);
  const decoded = decodePng(encodePng(raster));
  assert.equal(decoded.width, 13);
  assert.equal(decoded.height, 7);
  assert.deepEqual([...decoded.data], [...raster.data]);
});

test('round-trip preserves RGB junk stored under fully transparent pixels', () => {
  const raster = createRaster(4, 4);
  raster.data[0] = 255; // red channel junk with alpha 0
  const decoded = decodePng(encodePng(raster));
  assert.equal(decoded.data[0], 255);
  assert.equal(decoded.data[3], 0);
});

test('decoder rejects non-PNG input and truncated files', () => {
  assert.throws(() => decodePng(Buffer.from('not a png at all')), /not a PNG/);
  const png = encodePng(gradientRaster(3, 3));
  assert.throws(() => decodePng(png.subarray(0, png.length - 20)));
});

test('decoder rejects interlaced and non-8-bit headers with clear errors', () => {
  assert.throws(() => decodePng(pngWithIhdr({ interlace: 1 })), /interlaced/);
  assert.throws(() => decodePng(pngWithIhdr({ bitDepth: 16 })), /bit depth/);
});
