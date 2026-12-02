// Dependency-free PNG codec for the height-field workbench.
//
// Decode supports the PNG flavors used by real 16-bit height maps:
// grayscale (color type 0), RGB (2), grayscale+alpha (4) and RGBA (6),
// at bit depths 8 and 16, non-interlaced. Encode covers the outputs the
// workbench produces: 8-bit grayscale, RGB and RGBA images.
//
// DEFLATE is delegated to the platform streams API (CompressionStream /
// DecompressionStream with the zlib "deflate" format), available in
// Node >= 18 and every modern browser. No third-party packages are used.

const PNG_SIGNATURE = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);

const COLOR_TYPES = {
  GRAYSCALE: 0,
  RGB: 2,
  GRAYSCALE_ALPHA: 4,
  RGBA: 6,
};

const CHANNELS_BY_COLOR_TYPE = {
  0: 1,
  2: 3,
  4: 2,
  6: 4,
};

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

function crc32(bytes) {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i += 1) {
    crc = CRC_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

async function inflateZlib(bytes) {
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

async function deflateZlib(bytes) {
  const stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream('deflate'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

function readUint32(view, offset) {
  return view.getUint32(offset, false);
}

function paethPredictor(left, up, upLeft) {
  const p = left + up - upLeft;
  const pa = Math.abs(p - left);
  const pb = Math.abs(p - up);
  const pc = Math.abs(p - upLeft);
  if (pa <= pb && pa <= pc) return left;
  if (pb <= pc) return up;
  return upLeft;
}

function unfilter(raw, width, height, bytesPerPixel) {
  const stride = width * bytesPerPixel;
  const out = new Uint8Array(stride * height);
  let rawOffset = 0;
  let outOffset = 0;
  for (let row = 0; row < height; row += 1) {
    const filterType = raw[rawOffset];
    rawOffset += 1;
    const rowStart = rawOffset;
    const prevStart = outOffset - stride;
    for (let i = 0; i < stride; i += 1) {
      const current = raw[rowStart + i];
      const left = i >= bytesPerPixel ? out[outOffset + i - bytesPerPixel] : 0;
      const up = row > 0 ? out[prevStart + i] : 0;
      const upLeft = row > 0 && i >= bytesPerPixel ? out[prevStart + i - bytesPerPixel] : 0;
      let value;
      switch (filterType) {
        case 0: value = current; break;
        case 1: value = current + left; break;
        case 2: value = current + up; break;
        case 3: value = current + ((left + up) >> 1); break;
        case 4: value = current + paethPredictor(left, up, upLeft); break;
        default:
          throw new Error(`unsupported PNG filter type ${filterType} on row ${row}`);
      }
      out[outOffset + i] = value & 0xff;
    }
    rawOffset += stride;
    outOffset += stride;
  }
  return out;
}

function parseChunks(bytes) {
  if (bytes.length < PNG_SIGNATURE.length || !PNG_SIGNATURE.every((v, i) => bytes[i] === v)) {
    throw new Error('not a PNG file: signature mismatch');
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const chunks = [];
  let offset = PNG_SIGNATURE.length;
  while (offset < bytes.length) {
    const length = readUint32(view, offset);
    const typeBytes = bytes.subarray(offset + 4, offset + 8);
    const type = String.fromCharCode(...typeBytes);
    const dataStart = offset + 8;
    const data = bytes.subarray(dataStart, dataStart + length);
    const declaredCrc = readUint32(view, dataStart + length);
    const actualCrc = crc32(bytes.subarray(offset + 4, dataStart + length));
    if (declaredCrc !== actualCrc) {
      throw new Error(`PNG chunk ${type} failed CRC validation`);
    }
    chunks.push({ type, data });
    offset = dataStart + length + 4;
    if (type === 'IEND') break;
  }
  return chunks;
}

// Decodes a PNG into unfiltered, tightly packed sample bytes.
// Returns { width, height, bitDepth, colorType, channels, bytesPerSample, data }.
export async function decodePng(bytes) {
  const chunks = parseChunks(bytes);
  const ihdr = chunks.find((chunk) => chunk.type === 'IHDR');
  if (!ihdr) throw new Error('PNG missing IHDR chunk');
  const ihdrView = new DataView(ihdr.data.buffer, ihdr.data.byteOffset, ihdr.data.byteLength);
  const width = ihdrView.getUint32(0, false);
  const height = ihdrView.getUint32(4, false);
  const bitDepth = ihdr.data[8];
  const colorType = ihdr.data[9];
  const compressionMethod = ihdr.data[10];
  const filterMethod = ihdr.data[11];
  const interlaceMethod = ihdr.data[12];
  if (compressionMethod !== 0 || filterMethod !== 0) {
    throw new Error('unsupported PNG compression or filter method');
  }
  if (interlaceMethod !== 0) {
    throw new Error('interlaced PNGs are not supported; re-export without Adam7 interlacing');
  }
  const channels = CHANNELS_BY_COLOR_TYPE[colorType];
  if (!channels) {
    throw new Error(`unsupported PNG color type ${colorType}; use grayscale, RGB or RGBA`);
  }
  if (bitDepth !== 8 && bitDepth !== 16) {
    throw new Error(`unsupported PNG bit depth ${bitDepth}; use 8 or 16 bits per sample`);
  }
  const bytesPerSample = bitDepth / 8;
  const bytesPerPixel = channels * bytesPerSample;
  const compressed = chunks
    .filter((chunk) => chunk.type === 'IDAT')
    .reduce((acc, chunk) => {
      const merged = new Uint8Array(acc.length + chunk.data.length);
      merged.set(acc, 0);
      merged.set(chunk.data, acc.length);
      return merged;
    }, new Uint8Array(0));
  const filtered = await inflateZlib(compressed);
  const expectedLength = height * (1 + width * bytesPerPixel);
  if (filtered.length !== expectedLength) {
    throw new Error(`PNG payload length ${filtered.length} does not match expected ${expectedLength}`);
  }
  const data = unfilter(filtered, width, height, bytesPerPixel);
  return { width, height, bitDepth, colorType, channels, bytesPerSample, data };
}

// Reads one sample as an unsigned 16-bit value regardless of source bit depth
// (8-bit samples are scaled into the 16-bit range the height field uses).
export function sampleUint16(png, x, y, channel) {
  const pixelBytes = png.channels * png.bytesPerSample;
  const index = (y * png.width + x) * pixelBytes + channel * png.bytesPerSample;
  if (png.bytesPerSample === 2) {
    return (png.data[index] << 8) | png.data[index + 1];
  }
  return png.data[index] * 257; // 0..255 -> 0..65535 preserving white/black
}

function chunk(type, data) {
  const typeBytes = Uint8Array.from([...type].map((c) => c.charCodeAt(0)));
  const length = new Uint8Array(4);
  new DataView(length.buffer).setUint32(0, data.length, false);
  const body = new Uint8Array(typeBytes.length + data.length);
  body.set(typeBytes, 0);
  body.set(data, typeBytes.length);
  const crc = new Uint8Array(4);
  new DataView(crc.buffer).setUint32(0, crc32(body), false);
  return { length, body, crc };
}

// Encodes an 8-bit image. `channels` must be 1 (grayscale), 3 (RGB) or 4 (RGBA).
export async function encodePng(width, height, channels, data) {
  const colorTypeByChannels = { 1: COLOR_TYPES.GRAYSCALE, 3: COLOR_TYPES.RGB, 4: COLOR_TYPES.RGBA };
  const colorType = colorTypeByChannels[channels];
  if (colorType === undefined) throw new Error('encodePng supports 1, 3 or 4 channels');
  if (data.length !== width * height * channels) {
    throw new Error('image data length does not match width x height x channels');
  }
  const ihdr = new Uint8Array(13);
  const ihdrView = new DataView(ihdr.buffer);
  ihdrView.setUint32(0, width, false);
  ihdrView.setUint32(4, height, false);
  ihdr[8] = 8;
  ihdr[9] = colorType;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  // Filter byte zero (None) before every scanline.
  const filtered = new Uint8Array(height * (1 + width * channels));
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * (1 + width * channels);
    filtered[rowStart] = 0;
    filtered.set(data.subarray(y * width * channels, (y + 1) * width * channels), rowStart + 1);
  }
  const compressed = await deflateZlib(filtered);
  const parts = [PNG_SIGNATURE];
  for (const [type, payload] of [['IHDR', ihdr], ['IDAT', compressed], ['IEND', new Uint8Array(0)]]) {
    const { length, body, crc } = chunk(type, payload);
    parts.push(length, body, crc);
  }
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const output = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    output.set(part, offset);
    offset += part.length;
  }
  return output;
}

export async function encodeGrayPng(width, height, gray) {
  return encodePng(width, height, 1, gray);
}
