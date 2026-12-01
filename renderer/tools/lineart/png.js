// Minimal, dependency-free PNG codec for the offline line-art shrinker.
// Node's built-in zlib handles the compressed stream; this module owns chunk
// parsing, scanline filters and colour conversion. Pixels are kept in straight
// (un-premultiplied) RGBA end to end so resampling can never leak an invisible
// backdrop colour into the output.

import { inflateSync, deflateSync } from 'node:zlib';

const PNG_SIGNATURE = Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a);
const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
const VALID_DEPTHS = {
  0: [1, 2, 4, 8, 16],
  2: [8, 16],
  3: [1, 2, 4, 8],
  4: [8, 16],
  6: [8, 16],
};

export function createImage(width, height, data) {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
    throw new RangeError('image size must be positive integers');
  }
  if (!(data instanceof Uint8Array) || data.length !== width * height * 4) {
    throw new RangeError('RGBA data length does not match the image size');
  }
  return { width, height, data };
}

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

function unfilter(scanline, previous, filter, bpp) {
  for (let i = 0; i < scanline.length; i += 1) {
    const left = i >= bpp ? scanline[i - bpp] : 0;
    const up = previous ? previous[i] : 0;
    const upLeft = previous && i >= bpp ? previous[i - bpp] : 0;
    switch (filter) {
      case 0: break;
      case 1: scanline[i] = (scanline[i] + left) & 0xff; break;
      case 2: scanline[i] = (scanline[i] + up) & 0xff; break;
      case 3: scanline[i] = (scanline[i] + ((left + up) >> 1)) & 0xff; break;
      case 4: scanline[i] = (scanline[i] + paeth(left, up, upLeft)) & 0xff; break;
      default: throw new RangeError(`unsupported PNG filter type ${filter}`);
    }
  }
}

function readUint32(bytes, offset) {
  return ((bytes[offset] << 24) | (bytes[offset + 1] << 16) | (bytes[offset + 2] << 8) | bytes[offset + 3]) >>> 0;
}

export function decodePng(bytes) {
  if (!(bytes instanceof Uint8Array)) throw new TypeError('expected image bytes as a Uint8Array');
  if (bytes.length < 8 || !PNG_SIGNATURE.every((value, i) => bytes[i] === value)) {
    throw new RangeError('not a PNG file');
  }
  let offset = 8;
  let header = null;
  let palette = null;
  let transparency = null;
  let ended = false;
  const compressed = [];
  while (offset + 8 <= bytes.length) {
    const length = readUint32(bytes, offset);
    const type = String.fromCharCode(bytes[offset + 4], bytes[offset + 5], bytes[offset + 6], bytes[offset + 7]);
    const start = offset + 8;
    const end = start + length;
    if (end + 4 > bytes.length) throw new RangeError(`truncated PNG ${type} chunk`);
    const payload = bytes.subarray(start, end);
    const expectedCrc = readUint32(bytes, end);
    const actualCrc = crc32(bytes, offset + 4, end);
    if (actualCrc !== expectedCrc) throw new RangeError(`CRC mismatch in PNG ${type} chunk`);
    if (type === 'IHDR') {
      if (length !== 13) throw new RangeError('invalid IHDR length');
      header = {
        width: readUint32(payload, 0),
        height: readUint32(payload, 4),
        bitDepth: payload[8],
        colorType: payload[9],
        interlace: payload[12],
      };
    } else if (type === 'PLTE') {
      palette = payload;
    } else if (type === 'tRNS') {
      transparency = payload;
    } else if (type === 'IDAT') {
      compressed.push(payload);
    } else if (type === 'IEND') {
      ended = true;
      break;
    }
    offset = end + 4;
  }
  if (!header) throw new RangeError('PNG has no IHDR chunk');
  if (!ended) throw new RangeError('PNG has no IEND chunk');
  if (!compressed.length) throw new RangeError('PNG has no IDAT data');
  if (header.interlace !== 0) throw new RangeError('interlaced PNG files are not supported');
  if (header.width === 0 || header.height === 0) throw new RangeError('PNG has zero dimensions');
  const channels = CHANNELS[header.colorType];
  if (channels === undefined) throw new RangeError(`unsupported PNG colour type ${header.colorType}`);
  if (!VALID_DEPTHS[header.colorType].includes(header.bitDepth)) {
    throw new RangeError(`PNG colour type ${header.colorType} cannot use bit depth ${header.bitDepth}`);
  }
  if (header.colorType === 3 && !palette) throw new RangeError('indexed PNG has no PLTE chunk');

  const joined = new Uint8Array(compressed.reduce((sum, part) => sum + part.length, 0));
  let cursor = 0;
  for (const part of compressed) {
    joined.set(part, cursor);
    cursor += part.length;
  }
  const raw = inflateSync(joined);
  const bitsPerPixel = channels * header.bitDepth;
  const stride = Math.ceil((header.width * bitsPerPixel) / 8);
  const bpp = Math.max(1, Math.ceil(bitsPerPixel / 8));
  if (raw.length < (stride + 1) * header.height) throw new RangeError('PNG pixel data is too short');

  const out = new Uint8Array(header.width * header.height * 4);
  const maxSample = (1 << header.bitDepth) - 1;
  let previous = null;
  for (let y = 0; y < header.height; y += 1) {
    const rowStart = y * (stride + 1);
    const scanline = Uint8Array.from(raw.subarray(rowStart + 1, rowStart + 1 + stride));
    unfilter(scanline, previous, raw[rowStart], bpp);
    previous = scanline;
    for (let x = 0; x < header.width; x += 1) {
      const target = (y * header.width + x) * 4;
      let r;
      let g;
      let b;
      let a = 255;
      if (header.bitDepth === 16) {
        const base = x * channels * 2;
        const sample = (index) => scanline[base + index * 2]; // high byte keeps 8-bit precision
        if (header.colorType === 6) {
          [r, g, b, a] = [sample(0), sample(1), sample(2), sample(3)];
        } else if (header.colorType === 2) {
          [r, g, b] = [sample(0), sample(1), sample(2)];
        } else if (header.colorType === 0) {
          r = g = b = sample(0);
        } else {
          r = g = b = sample(0);
          a = sample(1);
        }
      } else if (header.bitDepth === 8) {
        const base = x * channels;
        if (header.colorType === 6) {
          [r, g, b, a] = [scanline[base], scanline[base + 1], scanline[base + 2], scanline[base + 3]];
        } else if (header.colorType === 2) {
          [r, g, b] = [scanline[base], scanline[base + 1], scanline[base + 2]];
        } else if (header.colorType === 0) {
          r = g = b = scanline[base];
        } else if (header.colorType === 4) {
          r = g = b = scanline[base];
          a = scanline[base + 1];
        } else {
          const index = scanline[base];
          if (index * 3 + 2 >= palette.length) throw new RangeError('PNG palette index is out of range');
          [r, g, b] = [palette[index * 3], palette[index * 3 + 1], palette[index * 3 + 2]];
          a = transparency && index < transparency.length ? transparency[index] : 255;
        }
      } else {
        const perByte = 8 / header.bitDepth;
        const byteIndex = Math.floor(x / perByte);
        const shift = 8 - header.bitDepth * ((x % perByte) + 1);
        const value = (scanline[byteIndex] >> shift) & maxSample;
        if (header.colorType === 3) {
          if (value * 3 + 2 >= palette.length) throw new RangeError('PNG palette index is out of range');
          [r, g, b] = [palette[value * 3], palette[value * 3 + 1], palette[value * 3 + 2]];
          a = transparency && value < transparency.length ? transparency[value] : 255;
        } else {
          r = g = b = Math.round((value * 255) / maxSample);
        }
      }
      out[target] = r;
      out[target + 1] = g;
      out[target + 2] = b;
      out[target + 3] = a;
    }
  }
  return { width: header.width, height: header.height, data: out };
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

export function crc32(bytes, start = 0, end = bytes.length) {
  let c = 0xffffffff;
  for (let i = start; i < end; i += 1) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, payload) {
  const out = new Uint8Array(12 + payload.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, payload.length);
  for (let i = 0; i < 4; i += 1) out[4 + i] = type.charCodeAt(i);
  out.set(payload, 8);
  view.setUint32(8 + payload.length, crc32(out, 4, 8 + payload.length));
  return out;
}

function signedCost(scanline) {
  let cost = 0;
  for (let i = 0; i < scanline.length; i += 1) cost += scanline[i] < 128 ? scanline[i] : 256 - scanline[i];
  return cost;
}

function filterRow(current, previous, filter, bpp, target) {
  for (let i = 0; i < current.length; i += 1) {
    const left = i >= bpp ? current[i - bpp] : 0;
    const up = previous ? previous[i] : 0;
    const upLeft = previous && i >= bpp ? previous[i - bpp] : 0;
    let predictor = 0;
    if (filter === 1) predictor = left;
    else if (filter === 2) predictor = up;
    else if (filter === 3) predictor = (left + up) >> 1;
    else if (filter === 4) predictor = paeth(left, up, upLeft);
    target[i] = (current[i] - predictor) & 0xff;
  }
}

export function encodePng(image) {
  if (!image || !(image.data instanceof Uint8Array)) throw new TypeError('an RGBA image is required');
  const { width, height, data } = image;
  createImage(width, height, data);
  const stride = width * 4;
  const raw = new Uint8Array((stride + 1) * height);
  const candidate = new Uint8Array(stride);
  const bpp = 4;
  for (let y = 0; y < height; y += 1) {
    const row = y * stride;
    const previous = y > 0 ? data.subarray(row - stride, row) : null;
    const current = data.subarray(row, row + stride);
    let bestFilter = 0;
    let bestCost = Infinity;
    let bestBytes = current;
    for (let filter = 0; filter <= 4; filter += 1) {
      if (filter !== 0) filterRow(current, previous, filter, bpp, candidate);
      const cost = filter === 0 ? signedCost(current) : signedCost(candidate);
      if (cost < bestCost) {
        bestCost = cost;
        bestFilter = filter;
        bestBytes = filter === 0 ? current : Uint8Array.from(candidate);
      }
    }
    raw[y * (stride + 1)] = bestFilter;
    raw.set(bestBytes, y * (stride + 1) + 1);
  }
  const header = new Uint8Array(13);
  const view = new DataView(header.buffer);
  view.setUint32(0, width);
  view.setUint32(4, height);
  header[8] = 8;
  header[9] = 6;
  const compressed = deflateSync(raw, { level: 9 });
  return concatBytes([
    PNG_SIGNATURE,
    chunk('IHDR', header),
    chunk('IDAT', compressed),
    chunk('IEND', new Uint8Array(0)),
  ]);
}

function concatBytes(chunks) {
  let total = 0;
  for (const part of chunks) total += part.length;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of chunks) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}
