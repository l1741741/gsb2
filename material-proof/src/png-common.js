// Pure PNG building blocks shared by the Node codec (src/png.js) and the
// browser codec (demo/browser-png.js). No Node or DOM APIs appear here.

export function crcTable() {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
}

const CRC_TABLE = crcTable();

export function crc32(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

export function u32(value) {
  return Uint8Array.from([
    (value >>> 24) & 0xff,
    (value >>> 16) & 0xff,
    (value >>> 8) & 0xff,
    value & 0xff,
  ]);
}

// Assemble length + type + data + CRC. The compressed payload is supplied by
// the caller because Node and browsers expose different deflate APIs.
export function assembleChunk(type, data) {
  const typeBytes = new TextEncoder().encode(type);
  const body = new Uint8Array(typeBytes.length + data.length);
  body.set(typeBytes, 0);
  body.set(data, typeBytes.length);
  const output = new Uint8Array(8 + body.length);
  output.set(u32(data.length), 0);
  output.set(body, 4);
  output.set(u32(crc32(body)), 4 + body.length);
  return output;
}

export function pngSignature() {
  return Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10]);
}

export function ihdrChunk(width, height, channels) {
  const ihdr = new Uint8Array(13);
  const view = new DataView(ihdr.buffer);
  view.setUint32(0, width);
  view.setUint32(4, height);
  ihdr[8] = 8; // bit depth
  ihdr[9] = channels === 3 ? 2 : 0; // colour type
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  return assembleChunk('IHDR', ihdr);
}

// Apply the PNG "sub" filter (type 1) to tightly packed channel rows.
export function filterScanlines(width, height, channels, data) {
  const stride = width * channels;
  const filtered = new Uint8Array((stride + 1) * height);
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * (stride + 1);
    filtered[rowStart] = 1;
    for (let x = 0; x < stride; x += 1) {
      const raw = data[y * stride + x];
      const left = x >= channels ? data[y * stride + x - channels] : 0;
      filtered[rowStart + 1 + x] = (raw - left) & 0xff;
    }
  }
  return filtered;
}

export function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

// Reverse filters 0..4 from an inflated zlib payload into raw channel bytes.
export function unfilterScanlines(width, height, channels, inflated) {
  const stride = width * channels;
  const data = new Uint8ClampedArray(width * height * channels);
  const previous = new Uint8Array(stride);
  const current = new Uint8Array(stride);
  let source = 0;
  for (let y = 0; y < height; y += 1) {
    const filter = inflated[source];
    source += 1;
    for (let x = 0; x < stride; x += 1) {
      const raw = inflated[source + x];
      const a = x >= channels ? current[x - channels] : 0;
      const b = previous[x];
      const c = x >= channels ? previous[x - channels] : 0;
      let value;
      switch (filter) {
        case 0: value = raw; break;
        case 1: value = raw + a; break;
        case 2: value = raw + b; break;
        case 3: value = raw + ((a + b) >> 1); break;
        case 4: value = raw + paeth(a, b, c); break;
        default: throw new Error(`unsupported PNG filter ${filter}`);
      }
      current[x] = value & 0xff;
    }
    data.set(current, y * stride);
    previous.set(current);
    source += stride;
  }
  return data;
}

export function concatBytes(parts) {
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const output = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    output.set(part, offset);
    offset += part.length;
  }
  return output;
}
