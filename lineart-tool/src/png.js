// Minimal, dependency-free PNG decode/encode for the line-art shrink tool.
//
// Supported on input: colour types 0 (grey), 2 (RGB), 4 (grey+alpha),
// 6 (RGBA), bit depth 8, non-interlaced. Palette (type 3) and lower bit
// depths are rejected with a clear message rather than silently guessed,
// because a transparent line-art master must carry a real alpha channel.
//
// Decoded images are stored as straight (non-premultiplied) RGBA in a
// Uint8Array, 4 bytes per pixel. This matters for requirement 1: Canvas-
// style premultiplied resampling bleeds the RGB of transparent pixels into
// the edges; keeping straight alpha and forcing fully-transparent pixels to
// a neutral colour (0,0,0,0) guarantees the saved file has no hidden colour
// in transparent areas.

import zlib from 'node:zlib';

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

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

function crc32(buffer) {
  let c = 0xffffffff;
  for (let i = 0; i < buffer.length; i += 1) {
    c = CRC_TABLE[(c ^ buffer[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

const CHANNELS = {
  0: 1,
  2: 3,
  4: 2,
  6: 4,
};

const VALID_DEPTHS = {
  0: [8],
  2: [8],
  4: [8],
  6: [8],
};

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

function unfilter(raw, width, height, bytesPerPixel) {
  const stride = width * bytesPerPixel;
  const out = new Uint8Array(stride * height);
  let src = 0;
  for (let y = 0; y < height; y += 1) {
    const filter = raw[src];
    src += 1;
    const rowStart = y * stride;
    const prevStart = rowStart - stride;
    for (let x = 0; x < stride; x += 1) {
      const value = raw[src + x];
      const left = x >= bytesPerPixel ? out[rowStart + x - bytesPerPixel] : 0;
      const up = y > 0 ? out[prevStart + x] : 0;
      const upLeft = y > 0 && x >= bytesPerPixel ? out[prevStart + x - bytesPerPixel] : 0;
      let restored;
      switch (filter) {
        case 0: restored = value; break;
        case 1: restored = value + left; break;
        case 2: restored = value + up; break;
        case 3: restored = value + ((left + up) >> 1); break;
        case 4: restored = value + paeth(left, up, upLeft); break;
        default: throw new Error(`unsupported PNG filter type ${filter}`);
      }
      out[rowStart + x] = restored & 0xff;
    }
    src += stride;
  }
  return out;
}

function bytesPerRow(width, bitDepth, channels) {
  return Math.ceil((width * bitDepth * channels) / 8);
}

/**
 * Decode a PNG buffer into straight RGBA8.
 *
 * @param {Buffer|Uint8Array} input
 * @param {{ normalize?: boolean }} [options] normalize = true (default) forces
 *   RGB to 0 wherever alpha is 0. Pass false when auditing an existing file
 *   for hidden undercolour.
 * @returns {{ width: number, height: number, data: Uint8Array }}
 */
export function decodePng(input, { normalize = true } = {}) {
  const buffer = Buffer.isBuffer(input) ? input : Buffer.from(input);
  if (buffer.length < 8 || !buffer.subarray(0, 8).equals(PNG_SIGNATURE)) {
    throw new Error('not a PNG file (signature mismatch)');
  }

  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  let palette = null;
  let transparency = null;
  let sawIhdr = false;
  let sawIend = false;
  const idat = [];

  while (offset + 8 <= buffer.length) {
    const length = buffer.readUInt32BE(offset);
    const type = buffer.toString('ascii', offset + 4, offset + 8);
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > buffer.length) throw new Error(`truncated PNG chunk ${type}`);
    // A file without IEND is truncated even when the last chunk looked whole.
    if (type === 'IEND' && dataEnd + 4 !== buffer.length) {
      throw new Error('trailing data after IEND; file may be truncated or corrupted');
    }
    const data = buffer.subarray(dataStart, dataEnd);
    const expectedCrc = buffer.readUInt32BE(dataEnd);
    const typeAndData = buffer.subarray(offset + 4, dataEnd);
    if (crc32(typeAndData) !== expectedCrc) {
      throw new Error(`PNG chunk ${type} has a bad CRC`);
    }

    if (type === 'IHDR') {
      if (sawIhdr) throw new Error('duplicate IHDR chunk');
      sawIhdr = true;
      if (length !== 13) throw new Error('invalid IHDR length');
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
      const compression = data[10];
      const filterMethod = data[11];
      interlace = data[12];
      if (compression !== 0 || filterMethod !== 0) {
        throw new Error('unsupported PNG compression or filter method');
      }
    } else if (type === 'PLTE') {
      if (length % 3 !== 0) throw new Error('invalid PLTE length');
      palette = Buffer.from(data);
    } else if (type === 'tRNS') {
      transparency = Buffer.from(data);
    } else if (type === 'IDAT') {
      idat.push(Buffer.from(data));
    } else if (type === 'IEND') {
      sawIend = true;
      break;
    }
    offset = dataEnd + 4;
  }

  if (!sawIhdr) throw new Error('PNG is missing its IHDR chunk');
  if (!sawIend) throw new Error('PNG is missing its IEND chunk; the file is truncated');
  if (idat.length === 0) throw new Error('PNG has no IDAT image data');
  if (width <= 0 || height <= 0) throw new Error('PNG has no valid IHDR dimensions');
  const channels = CHANNELS[colorType];
  if (!channels) throw new Error(`unsupported PNG colour type ${colorType} (palette PNGs must be converted to RGBA first)`);
  if (!VALID_DEPTHS[colorType].includes(bitDepth)) {
    throw new Error(`unsupported PNG bit depth ${bitDepth} for colour type ${colorType}`);
  }
  if (interlace !== 0) throw new Error('interlaced PNGs are not supported; re-save as non-interlaced');

  const compressed = Buffer.concat(idat);
  const expectedRaw = (bytesPerRow(width, bitDepth, channels) + 1) * height;
  let raw;
  try {
    raw = zlib.inflateSync(compressed, { maxOutputLength: expectedRaw });
  } catch (error) {
    throw new Error(`failed to inflate PNG image data: ${error.message}`);
  }
  if (raw.length < expectedRaw) {
    throw new Error(`PNG image data is short (${raw.length} < ${expectedRaw} bytes)`);
  }

  const bytesPerPixel = channels * (bitDepth / 8);
  const planes = unfilter(raw, width, height, bytesPerPixel);
  const rgba = new Uint8Array(width * height * 4);
  const pixelCount = width * height;

  for (let i = 0; i < pixelCount; i += 1) {
    const base = i * bytesPerPixel;
    let r;
    let g;
    let b;
    let a = 255;
    if (colorType === 0) {
      r = g = b = planes[base];
    } else if (colorType === 2) {
      r = planes[base];
      g = planes[base + 1];
      b = planes[base + 2];
    } else if (colorType === 4) {
      r = g = b = planes[base];
      a = planes[base + 1];
    } else {
      r = planes[base];
      g = planes[base + 1];
      b = planes[base + 2];
      a = planes[base + 3];
    }
    const out = i * 4;
    rgba[out] = r;
    rgba[out + 1] = g;
    rgba[out + 2] = b;
    rgba[out + 3] = a;
  }

  // tRNS for greyscale/RGB marks one exact colour as transparent. It is
  // rare for line art but cheap to honour.
  if (transparency && colorType === 0 && transparency.length >= 2) {
    const key = transparency.readUInt16BE(0);
    for (let i = 0; i < pixelCount; i += 1) {
      if (rgba[i * 4] === key) rgba[i * 4 + 3] = 0;
    }
  } else if (transparency && colorType === 2 && transparency.length >= 6) {
    const kr = transparency.readUInt16BE(0);
    const kg = transparency.readUInt16BE(2);
    const kb = transparency.readUInt16BE(4);
    for (let i = 0; i < pixelCount; i += 1) {
      const o = i * 4;
      if (rgba[o] === kr && rgba[o + 1] === kg && rgba[o + 2] === kb) rgba[o + 3] = 0;
    }
  }
  if (normalize) normalizeTransparentRgb(rgba);
  return { width, height, data: rgba };
}

/**
 * Force fully-transparent pixels to (0,0,0,0). Straight-alpha PNGs from a
 * painter often keep stale RGB under alpha=0 ("invisible undercolour").
 * Flattening it here means the output can never leak that colour when a
 * viewer composites it differently.
 */
export function normalizeTransparentRgb(rgba) {
  for (let i = 0; i < rgba.length; i += 4) {
    if (rgba[i + 3] === 0) {
      rgba[i] = 0;
      rgba[i + 1] = 0;
      rgba[i + 2] = 0;
    }
  }
  return rgba;
}

function chunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const typeBuffer = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuffer, data])), 0);
  return Buffer.concat([length, typeBuffer, data, crc]);
}

const ADAM7 = [
  [0, 0, 8, 8],
  [4, 0, 8, 8],
  [0, 4, 4, 8],
  [2, 0, 4, 4],
  [0, 2, 2, 4],
  [1, 0, 2, 2],
  [0, 1, 1, 2],
];

function filterRow(row, prev, bytesPerPixel, filterType) {
  const out = Buffer.alloc(row.length);
  for (let x = 0; x < row.length; x += 1) {
    const raw = row[x];
    const left = x >= bytesPerPixel ? row[x - bytesPerPixel] : 0;
    const up = prev ? prev[x] : 0;
    const upLeft = prev && x >= bytesPerPixel ? prev[x - bytesPerPixel] : 0;
    let predicted;
    switch (filterType) {
      case 0: predicted = 0; break;
      case 1: predicted = left; break;
      case 2: predicted = up; break;
      case 3: predicted = (left + up) >> 1; break;
      case 4: predicted = paeth(left, up, upLeft); break;
      default: throw new Error(`bad filter type ${filterType}`);
    }
    out[x] = (raw - predicted) & 0xff;
  }
  return out;
}

function chooseFilter(row, prev, bytesPerPixel) {
  // Smallest sum of absolute signed residuals is a cheap standard heuristic.
  let bestType = 0;
  let bestScore = Infinity;
  let best = null;
  for (let type = 0; type <= 4; type += 1) {
    const filtered = filterRow(row, prev, bytesPerPixel, type);
    let score = 0;
    for (let i = 0; i < filtered.length; i += 1) {
      score += filtered[i] < 128 ? filtered[i] : 256 - filtered[i];
    }
    if (score < bestScore) {
      bestScore = score;
      bestType = type;
      best = filtered;
    }
  }
  return { type: bestType, bytes: best };
}

/**
 * Encode straight RGBA8 to a PNG buffer.
 *
 * Fully transparent pixels are always written as (0,0,0,0). This is the last
 * line of defence for requirement 1: whatever the caller computed, the file
 * itself cannot carry invisible undercolour.
 *
 * @param {{ width: number, height: number, data: Uint8Array }} image
 * @param {{ interlace?: boolean }} [options]
 * @returns {Buffer}
 */
export function encodePng(image, { interlace = false, preserveTransparentRgb = false } = {}) {
  const { width, height } = image;
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
    throw new Error('width and height must be positive integers');
  }
  if (!image.data || image.data.length !== width * height * 4) {
    throw new Error('pixel data length does not match width * height * 4');
  }
  const data = new Uint8Array(image.data);
  if (!preserveTransparentRgb) normalizeTransparentRgb(data);

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // truecolour with alpha
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = interlace ? 1 : 0;

  const stride = width * 4;
  const rows = [];
  const passes = interlace ? ADAM7 : [[0, 0, 1, 1]];
  for (const [xStart, yStart, xStep, yStep] of passes) {
    const passWidth = Math.ceil((width - xStart) / xStep);
    const passHeight = Math.ceil((height - yStart) / yStep);
    if (passWidth <= 0 || passHeight <= 0) continue;
    let prev = null;
    for (let py = 0; py < passHeight; py += 1) {
      const row = Buffer.alloc(passWidth * 4);
      const y = yStart + py * yStep;
      for (let px = 0; px < passWidth; px += 1) {
        const x = xStart + px * xStep;
        const src = (y * width + x) * 4;
        const dst = px * 4;
        row[dst] = data[src];
        row[dst + 1] = data[src + 1];
        row[dst + 2] = data[src + 2];
        row[dst + 3] = data[src + 3];
      }
      const { type, bytes } = chooseFilter(row, prev, 4);
      rows.push(Buffer.from([type]), bytes);
      prev = row;
    }
  }

  const raw = Buffer.concat(rows);
  const compressed = zlib.deflateSync(raw, { level: 9 });

  return Buffer.concat([
    PNG_SIGNATURE,
    chunk('IHDR', ihdr),
    chunk('IDAT', compressed),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}
