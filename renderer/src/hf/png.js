// Dependency-free PNG codec for 8/16-bit height maps and exported images.
//
// The browser and Node 20+ both provide CompressionStream / DecompressionStream.
// CompressionStream('deflate') emits the zlib-wrapped DEFLATE stream that PNG
// IDAT chunks require (verified against node:zlib). No native modules or
// remote assets are involved, so the whole workbench stays offline.
//
// Supported inputs: non-interlaced PNG, color types 0 (gray), 2 (RGB),
// 4 (gray + alpha), 6 (RGBA), bit depths 8 and 16. Palette / Adam7 are
// rejected with a clear error rather than silently misread.

import { crc32 } from './crc32.js';

const PNG_SIGNATURE = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);

const COLOR_CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

function concatBytes(parts) {
  let length = 0;
  for (const part of parts) length += part.length;
  const out = new Uint8Array(length);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

async function inflateZlib(compressed) {
  const decompressor = new DecompressionStream('deflate');
  const writer = decompressor.writable.getWriter();
  const reader = decompressor.readable.getReader();
  writer.write(compressed instanceof Uint8Array ? compressed : new Uint8Array(compressed));
  writer.close();
  const chunks = [];
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
  }
  return concatBytes(chunks);
}

async function deflateZlib(raw) {
  const compressor = new CompressionStream('deflate');
  const writer = compressor.writable.getWriter();
  const reader = compressor.readable.getReader();
  writer.write(raw);
  writer.close();
  const chunks = [];
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
  }
  return concatBytes(chunks);
}

function u32be(value) {
  return new Uint8Array([
    (value >>> 24) & 0xff,
    (value >>> 16) & 0xff,
    (value >>> 8) & 0xff,
    value & 0xff,
  ]);
}

function chunk(type, data) {
  const typeBytes = new TextEncoder().encode(type);
  const body = concatBytes([typeBytes, data]);
  const out = new Uint8Array(12 + data.length);
  const len = u32be(data.length);
  out.set(len, 0);
  out.set(typeBytes, 4);
  out.set(data, 8);
  const crc = crc32(body);
  out.set(u32be(crc), 8 + data.length);
  return out;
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

/**
 * Decode a PNG file into de-filtered scanline bytes.
 * Returns { width, height, bitDepth, colorType, channels, data }.
 * For 16-bit images each sample is big-endian; use samplesFromDecoded().
 */
export async function decodePNG(input) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  if (bytes.length < 8 || PNG_SIGNATURE.some((v, i) => bytes[i] !== v)) {
    throw new TypeError('not a PNG file: bad signature');
  }

  let offset = 8;
  let ihdr = null;
  const idatParts = [];
  while (offset + 8 <= bytes.length) {
    const length = ((bytes[offset] << 24) | (bytes[offset + 1] << 16) |
      (bytes[offset + 2] << 8) | bytes[offset + 3]) >>> 0;
    offset += 4;
    const type = String.fromCharCode(bytes[offset], bytes[offset + 1], bytes[offset + 2], bytes[offset + 3]);
    offset += 4;
    const data = bytes.subarray(offset, offset + length);
    offset += length + 4; // data + CRC

    if (type === 'IHDR') {
      if (length !== 13) throw new Error('invalid IHDR length');
      ihdr = {
        width: ((data[0] << 24) | (data[1] << 16) | (data[2] << 8) | data[3]) >>> 0,
        height: ((data[4] << 24) | (data[5] << 16) | (data[6] << 8) | data[7]) >>> 0,
        bitDepth: data[8],
        colorType: data[9],
        compression: data[10],
        filter: data[11],
        interlace: data[12],
      };
    } else if (type === 'IDAT') {
      idatParts.push(data);
    } else if (type === 'IEND') {
      break;
    }
  }

  if (!ihdr) throw new Error('PNG missing IHDR');
  const { width, height, bitDepth, colorType, interlace } = ihdr;
  if (interlace !== 0) throw new Error('interlaced (Adam7) PNG is not supported by this workbench');
  if (bitDepth !== 8 && bitDepth !== 16) {
    throw new Error(`unsupported PNG bit depth ${bitDepth} (need 8 or 16)`);
  }
  const channels = COLOR_CHANNELS[colorType];
  if (channels === undefined) {
    throw new Error(`unsupported PNG color type ${colorType}`);
  }

  const compressed = concatBytes(idatParts.map((part) => new Uint8Array(part)));
  const filtered = await inflateZlib(compressed);

  const bytesPerSample = bitDepth === 16 ? 2 : 1;
  const bpp = channels * bytesPerSample;
  const stride = width * bpp;
  const pixels = new Uint8Array(height * stride);

  let source = 0;
  let previous = new Uint8Array(stride); // synthetic all-zero row above the first
  for (let y = 0; y < height; y += 1) {
    const filterType = filtered[source++];
    const lineStart = y * stride;
    const line = pixels.subarray(lineStart, lineStart + stride);
    for (let x = 0; x < stride; x += 1) {
      const rawByte = filtered[source++];
      const left = x >= bpp ? line[x - bpp] : 0;
      const above = previous[x];
      const aboveLeft = x >= bpp ? previous[x - bpp] : 0;
      let value;
      switch (filterType) {
        case 0: value = rawByte; break;
        case 1: value = rawByte + left; break;
        case 2: value = rawByte + above; break;
        case 3: value = rawByte + ((left + above) >> 1); break;
        case 4: value = rawByte + paeth(left, above, aboveLeft); break;
        default: throw new Error(`unsupported PNG filter type ${filterType}`);
      }
      line[x] = value & 0xff;
    }
    previous = line;
  }

  return { width, height, bitDepth, colorType, channels, data: pixels };
}

function readSample(bytes, offset, bitDepth) {
  if (bitDepth === 16) return (bytes[offset] << 8) | bytes[offset + 1];
  return bytes[offset] * 257; // expand 8-bit to the 16-bit domain
}

/**
 * Convert a decoded PNG into a 16-bit gray height array plus optional alpha.
 * RGB(A) inputs are converted with Rec.601 luma in the 16-bit domain.
 * Returns { width, height, gray: Uint16Array, alpha: Uint16Array|null }.
 */
export function samplesFromDecoded(decoded) {
  const { width, height, bitDepth, colorType, channels, data } = decoded;
  const count = width * height;
  const gray = new Uint16Array(count);
  let alpha = null;
  if (colorType === 4 || colorType === 6) alpha = new Uint16Array(count);
  const sampleBytes = bitDepth === 16 ? 2 : 1;

  for (let k = 0; k < count; k += 1) {
    const base = k * channels * sampleBytes;
    if (colorType === 0) {
      gray[k] = readSample(data, base, bitDepth);
    } else if (colorType === 4) {
      gray[k] = readSample(data, base, bitDepth);
      alpha[k] = readSample(data, base + sampleBytes, bitDepth);
    } else {
      const r = readSample(data, base, bitDepth);
      const g = readSample(data, base + sampleBytes, bitDepth);
      const b = readSample(data, base + 2 * sampleBytes, bitDepth);
      gray[k] = Math.round(0.2126 * r + 0.7152 * g + 0.0722 * b);
      if (colorType === 6) alpha[k] = readSample(data, base + 3 * sampleBytes, bitDepth);
    }
  }
  return { width, height, gray, alpha };
}

/**
 * Encode raw scanline bytes (channel-packed, already in PNG byte order) into
 * a PNG. Each scanline is prefixed with filter type 0 (None).
 */
export async function encodePNG(width, height, { bitDepth = 8, colorType = 0, bytes } = {}) {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
    throw new RangeError('PNG dimensions must be positive integers');
  }
  const channels = COLOR_CHANNELS[colorType];
  if (channels === undefined) throw new Error(`unsupported PNG color type ${colorType}`);
  if (bitDepth !== 8 && bitDepth !== 16) throw new Error(`unsupported bit depth ${bitDepth}`);
  const stride = width * channels * (bitDepth === 16 ? 2 : 1);
  if (!bytes || bytes.length < stride * height) {
    throw new RangeError(`scanline bytes must be at least ${stride * height} long`);
  }

  const rawWithFilters = new Uint8Array((stride + 1) * height);
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * (stride + 1);
    rawWithFilters[rowStart] = 0;
    rawWithFilters.set(bytes.subarray(y * stride, (y + 1) * stride), rowStart + 1);
  }

  const compressed = await deflateZlib(rawWithFilters);
  const ihdr = new Uint8Array(13);
  ihdr.set(u32be(width), 0);
  ihdr.set(u32be(height), 4);
  ihdr[8] = bitDepth;
  ihdr[9] = colorType;
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // no interlace

  return concatBytes([
    PNG_SIGNATURE,
    chunk('IHDR', ihdr),
    chunk('IDAT', compressed),
    chunk('IEND', new Uint8Array(0)),
  ]);
}

/** Encode a Uint16Array height map as a 16-bit grayscale PNG. */
export async function encodeGray16PNG(width, height, values) {
  if (values.length !== width * height) throw new RangeError('value count does not match dimensions');
  const bytes = new Uint8Array(width * height * 2);
  for (let k = 0; k < values.length; k += 1) {
    const v = Math.max(0, Math.min(65535, Math.round(values[k]))) >>> 0;
    bytes[k * 2] = (v >> 8) & 0xff;
    bytes[k * 2 + 1] = v & 0xff;
  }
  return encodePNG(width, height, { bitDepth: 16, colorType: 0, bytes });
}

/** Encode a Uint8Array as an 8-bit grayscale PNG. */
export async function encodeGray8PNG(width, height, values) {
  if (values.length !== width * height) throw new RangeError('value count does not match dimensions');
  return encodePNG(width, height, { bitDepth: 8, colorType: 0, bytes: values });
}

/** Encode RGBA bytes (Uint8Array or Uint8ClampedArray) as an 8-bit RGBA PNG. */
export async function encodeRGBAPNG(width, height, rgba) {
  if (rgba.length !== width * height * 4) throw new RangeError('RGBA byte count does not match dimensions');
  const bytes = rgba instanceof Uint8Array ? rgba : new Uint8Array(rgba.buffer, rgba.byteOffset, rgba.length);
  return encodePNG(width, height, { bitDepth: 8, colorType: 6, bytes });
}
