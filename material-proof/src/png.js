// Node-side PNG codec. The filter/CRC logic lives in png-common.js; this file
// only wires it to Node's built-in zlib and the filesystem-style byte arrays.
//
// Supported subset: 8-bit depth, colour type 0 (grayscale) or 2 (RGB),
// filters 0..4 on decode, filter type 1 ("sub") on encode, no interlacing.

import zlib from 'node:zlib';
import {
  assembleChunk,
  concatBytes,
  crc32,
  filterScanlines,
  ihdrChunk,
  pngSignature,
  unfilterScanlines,
} from './png-common.js';

export function encodePng(width, height, channels, data) {
  if (channels !== 1 && channels !== 3) {
    throw new RangeError('only grayscale (1) and RGB (3) PNGs are supported');
  }
  if (data.length !== width * height * channels) {
    throw new RangeError('data length does not match width/height/channels');
  }
  const filtered = filterScanlines(width, height, channels, data);
  const compressed = zlib.deflateSync(filtered);
  return concatBytes([
    pngSignature(),
    ihdrChunk(width, height, channels),
    assembleChunk('IDAT', compressed),
    assembleChunk('IEND', new Uint8Array(0)),
  ]);
}

export function decodePng(bytes) {
  const input = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const signature = [137, 80, 78, 71, 13, 10, 26, 10];
  if (!signature.every((byte, i) => input[i] === byte)) {
    throw new Error('not a PNG file (bad signature)');
  }
  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colourType = 0;
  let interlace = 0;
  const idat = [];
  while (offset < input.length) {
    const length = new DataView(
      input.buffer,
      input.byteOffset + offset,
      4,
    ).getUint32(0);
    const type = new TextDecoder().decode(input.subarray(offset + 4, offset + 8));
    const data = input.subarray(offset + 8, offset + 8 + length);
    const storedCrc = new DataView(
      input.buffer,
      input.byteOffset + offset + 8 + length,
      4,
    ).getUint32(0);
    if (crc32(input.subarray(offset + 4, offset + 8 + length)) !== storedCrc) {
      throw new Error(`PNG ${type} chunk failed CRC check`);
    }
    if (type === 'IHDR') {
      const ihdr = new DataView(data.buffer, data.byteOffset, 13);
      width = ihdr.getUint32(0);
      height = ihdr.getUint32(4);
      bitDepth = data[8];
      colourType = data[9];
      interlace = data[12];
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      break;
    }
    offset += 12 + length;
  }
  if (bitDepth !== 8) throw new Error(`unsupported bit depth ${bitDepth}`);
  if (interlace !== 0) throw new Error('interlaced PNGs are not supported');
  const channels = colourType === 2 ? 3 : colourType === 0 ? 1 : 0;
  if (channels === 0) throw new Error(`unsupported PNG colour type ${colourType}`);

  const inflated = zlib.inflateSync(
    Buffer.concat(idat.map((part) => Buffer.from(part))),
  );
  const data = unfilterScanlines(width, height, channels, inflated);
  return { width, height, channels, data };
}
