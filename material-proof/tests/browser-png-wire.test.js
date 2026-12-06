// Verify the browser encoder's wire format without a browser: emulate
// CompressionStream('deflate') with Node zlib and confirm the shared chunk
// assembly produces a PNG the Node codec decodes bit-exactly.

import test from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import { decodePng } from '../src/png.js';
import {
  assembleChunk,
  concatBytes,
  filterScanlines,
  ihdrChunk,
  pngSignature,
} from '../src/png-common.js';

// Mirrors demo/browser-png.js encodePng, swapping CompressionStream for zlib.
function browserStyleEncode(width, height, channels, data) {
  const filtered = filterScanlines(width, height, channels, data);
  const compressed = zlib.deflateSync(filtered);
  return concatBytes([
    pngSignature(),
    ihdrChunk(width, height, channels),
    assembleChunk('IDAT', compressed),
    assembleChunk('IEND', new Uint8Array(0)),
  ]);
}

test('browser encoder output is a valid PNG for both grayscale and RGB', () => {
  const rgb = Uint8ClampedArray.from({ length: 33 * 17 * 3 }, (_, i) => (i * 17 + 5) % 256);
  const gray = Uint8ClampedArray.from({ length: 33 * 17 }, (_, i) => (i * 29 + 3) % 256);
  for (const [channels, data] of [[3, rgb], [1, gray]]) {
    const decoded = decodePng(browserStyleEncode(33, 17, channels, data));
    assert.equal(decoded.channels, channels);
    assert.deepEqual(Array.from(decoded.data), Array.from(data));
  }
});
