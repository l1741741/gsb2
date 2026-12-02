// Encoders for the slice sample output.
//
// PNG is written by hand (RGBA, 8-bit, no interlace) with a zlib stream
// using stored (uncompressed) deflate blocks. A stored stream is trivially
// deterministic and needs no compressor, at the cost of a larger file. Every
// scanline filter is 0 (None).

import { deflateStored } from './hash.js';

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

export function crc32(bytes) {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i += 1) {
    crc = CRC_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function u32(value) {
  const bytes = new Uint8Array(4);
  bytes[0] = (value >>> 24) & 0xff;
  bytes[1] = (value >>> 16) & 0xff;
  bytes[2] = (value >>> 8) & 0xff;
  bytes[3] = value & 0xff;
  return bytes;
}

function concat(parts) {
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function chunk(type, payload) {
  const typeBytes = new TextEncoder().encode(type);
  const crc = crc32(concat([typeBytes, payload]));
  return concat([u32(payload.length), typeBytes, payload, u32(crc)]);
}

/** Encode RGBA pixel data as a PNG byte array. */
export function encodePng(width, height, rgba) {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1) {
    throw new RangeError('PNG width and height must be positive integers');
  }
  if (rgba.length !== width * height * 4) {
    throw new RangeError('RGBA buffer length does not match width/height');
  }
  const header = new Uint8Array(13);
  const view = new DataView(header.buffer);
  view.setUint32(0, width);
  view.setUint32(4, height);
  header[8] = 8;   // bit depth
  header[9] = 6;   // colour type RGBA
  header[10] = 0;  // compression
  header[11] = 0;  // filter
  header[12] = 0;  // interlace

  // Raw image: each scanline prefixed with filter byte 0.
  const raw = new Uint8Array(height * (1 + width * 4));
  for (let y = 0; y < height; y += 1) {
    const rawOffset = y * (1 + width * 4);
    raw[rawOffset] = 0;
    raw.set(rgba.subarray(y * width * 4, (y + 1) * width * 4), rawOffset + 1);
  }

  const signature = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = chunk('IHDR', header);
  const idat = chunk('IDAT', deflateStored(raw));
  const iend = chunk('IEND', new Uint8Array(0));
  return concat([signature, ihdr, idat, iend]);
}

/** The reverse of encodePng for the subset this module emits (filter 0). */
export function decodePng(bytes) {
  const signature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  for (let i = 0; i < 8; i += 1) {
    if (bytes[i] !== signature[i]) throw new TypeError('not a PNG file');
  }
  let offset = 8;
  let width = null;
  let height = null;
  let idat = null;
  while (offset < bytes.length) {
    const length = (bytes[offset] << 24 | bytes[offset + 1] << 16 | bytes[offset + 2] << 8 | bytes[offset + 3]) >>> 0;
    const type = String.fromCharCode(bytes[offset + 4], bytes[offset + 5], bytes[offset + 6], bytes[offset + 7]);
    const payload = bytes.subarray(offset + 8, offset + 8 + length);
    const recorded = (bytes[offset + 8 + length] << 24 | bytes[offset + 9 + length] << 16
      | bytes[offset + 10 + length] << 8 | bytes[offset + 11 + length]) >>> 0;
    if (crc32(concat([new Uint8Array([bytes[offset + 4], bytes[offset + 5], bytes[offset + 6], bytes[offset + 7]]), payload])) !== recorded) {
      throw new TypeError(`PNG chunk CRC mismatch in ${type}`);
    }
    if (type === 'IHDR') {
      width = (payload[0] << 24 | payload[1] << 16 | payload[2] << 8 | payload[3]) >>> 0;
      height = (payload[4] << 24 | payload[5] << 16 | payload[6] << 8 | payload[7]) >>> 0;
      if (payload[8] !== 8 || payload[9] !== 6) throw new TypeError('only 8-bit RGBA PNGs are supported');
    } else if (type === 'IDAT') {
      idat = idat === null ? payload : concat([idat, payload]);
    } else if (type === 'IEND') {
      break;
    }
    offset += 12 + length;
  }
  if (width === null || height === null || idat === null) throw new TypeError('PNG is missing required chunks');
  const raw = inflateStored(idat);
  if (raw.length !== height * (1 + width * 4)) throw new TypeError('PNG data length mismatch');
  const rgba = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    const rawOffset = y * (1 + width * 4);
    if (raw[rawOffset] !== 0) throw new TypeError('only filter type 0 is supported');
    rgba.set(raw.subarray(rawOffset + 1, rawOffset + 1 + width * 4), y * width * 4);
  }
  return { width, height, rgba };
}

/** Inflate the stored-block zlib streams emitted by deflateStored. */
function inflateStored(stream) {
  if (stream[0] !== 0x78 || stream[1] !== 0x01) throw new TypeError('unexpected zlib header');
  const out = new Uint8Array(stream.length * 2);
  let outLength = 0;
  let offset = 2;
  while (offset < stream.length) {
    const final = stream[offset] & 1;
    const type = (stream[offset] >> 1) & 3;
    if (type !== 0) throw new TypeError('only stored deflate blocks are supported');
    const length = stream[offset + 1] | (stream[offset + 2] << 8);
    const complement = stream[offset + 3] | (stream[offset + 4] << 8);
    if ((length ^ complement) !== 0xffff) throw new TypeError('invalid stored block length');
    offset += 5;
    if (outLength + length > out.length) throw new TypeError('decompressed PNG data is too large');
    out.set(stream.subarray(offset, offset + length), outLength);
    outLength += length;
    offset += length;
    if (final) break;
  }
  // Skip the 4-byte Adler-32 trailer.
  return out.subarray(0, outLength);
}
