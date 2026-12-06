// Browser-side PNG support using only platform APIs:
//   - decode: createImageBitmap + 2D canvas getImageData
//   - encode: CompressionStream('deflate') for the IDAT zlib payload
// alongside the shared chunk/filter logic also used by the Node codec.

import {
  assembleChunk,
  concatBytes,
  filterScanlines,
  ihdrChunk,
  pngSignature,
} from '../src/png-common.js';

async function bytesToBitmap(bytes) {
  const blob = new Blob([bytes], { type: 'image/png' });
  return createImageBitmap(blob);
}

// Decode a PNG and return either its RGB triplet (expectedChannels = 3) or a
// single grayscale plane (expectedChannels = 1). Grayscale PNGs decode to
// equal R=G=B on a canvas, so the red plane carries the roughness value.
export async function decodePngChannels(bytes, expectedChannels) {
  const bitmap = await bytesToBitmap(bytes);
  try {
    const canvas = document.createElement('canvas');
    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(bitmap, 0, 0);
    const rgba = ctx.getImageData(0, 0, bitmap.width, bitmap.height).data;
    const count = bitmap.width * bitmap.height;
    const data = new Uint8ClampedArray(count * expectedChannels);
    for (let i = 0; i < count; i += 1) {
      if (expectedChannels === 3) {
        data[i * 3] = rgba[i * 4];
        data[i * 3 + 1] = rgba[i * 4 + 1];
        data[i * 3 + 2] = rgba[i * 4 + 2];
      } else {
        data[i] = rgba[i * 4];
      }
    }
    return { width: bitmap.width, height: bitmap.height, channels: expectedChannels, data };
  } finally {
    bitmap.close();
  }
}

async function deflateZlib(bytes) {
  const stream = new CompressionStream('deflate');
  const writer = stream.writable.getWriter();
  writer.write(bytes);
  writer.close();
  return new Uint8Array(await new Response(stream.readable).arrayBuffer());
}

export async function encodePng(width, height, channels, data) {
  const filtered = filterScanlines(width, height, channels, data);
  const compressed = await deflateZlib(filtered);
  return concatBytes([
    pngSignature(),
    ihdrChunk(width, height, channels),
    assembleChunk('IDAT', compressed),
    assembleChunk('IEND', new Uint8Array(0)),
  ]);
}

export function downloadBytes(bytes, filename, mime = 'image/png') {
  const blob = new Blob([bytes], { type: mime });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
