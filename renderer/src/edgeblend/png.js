// PNG encoder (8-bit RGBA, no dependencies). Uses CompressionStream when the
// browser provides it, otherwise stored (uncompressed) deflate blocks, so the
// tool still exports offline in older runtimes.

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

function chunk(type, data) {
  const typeBytes = new TextEncoder().encode(type);
  const out = new Uint8Array(12 + data.length);
  new DataView(out.buffer).setUint32(0, data.length);
  out.set(typeBytes, 4);
  out.set(data, 8);
  const crcInput = new Uint8Array(4 + data.length);
  crcInput.set(typeBytes, 0);
  crcInput.set(data, 4);
  new DataView(out.buffer).setUint32(8 + data.length, crc32(crcInput));
  return out;
}

function adler32(bytes) {
  let a = 1;
  let b = 0;
  for (let i = 0; i < bytes.length; i += 1) {
    a = (a + bytes[i]) % 65521;
    b = (b + a) % 65521;
  }
  return ((b << 16) | a) >>> 0;
}

function concatBytes(parts) {
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

// zlib stream made of stored deflate blocks: always valid, no dictionary.
export function zlibStored(bytes) {
  const parts = [];
  const zlibHeader = new Uint8Array([0x78, 0x01]);
  parts.push(zlibHeader);
  const maxBlock = 65535;
  if (bytes.length === 0) {
    const block = new Uint8Array(5);
    block[0] = 1;
    parts.push(block);
  } else {
    for (let offset = 0; offset < bytes.length; offset += maxBlock) {
      const len = Math.min(maxBlock, bytes.length - offset);
      const final = offset + len >= bytes.length ? 1 : 0;
      const block = new Uint8Array(5 + len);
      block[0] = final;
      new DataView(block.buffer).setUint16(1, len, true);
      new DataView(block.buffer).setUint16(3, ~len & 0xffff, true);
      block.set(bytes.subarray(offset, offset + len), 5);
      parts.push(block);
    }
  }
  const trailer = new Uint8Array(4);
  new DataView(trailer.buffer).setUint32(0, adler32(bytes));
  parts.push(trailer);
  return concatBytes(parts);
}

function paethPredictor(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

// Filters each row with the heuristic from the PNG spec: choose the filter
// with the smallest sum of absolute values.
export function filterScanlines(rgba, width, height) {
  const bpp = 4;
  const stride = width * bpp;
  const out = new Uint8Array(height * (stride + 1));
  const candidates = new Uint8Array(stride);
  const best = new Uint8Array(stride);
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * stride;
    let bestFilter = 0;
    let bestScore = Infinity;
    for (let filter = 0; filter < 5; filter += 1) {
      let score = 0;
      for (let i = 0; i < stride; i += 1) {
        const raw = rgba[rowStart + i];
        const left = i >= bpp ? rgba[rowStart + i - bpp] : 0;
        const up = y > 0 ? rgba[rowStart - stride + i] : 0;
        const upLeft = y > 0 && i >= bpp ? rgba[rowStart - stride + i - bpp] : 0;
        let value;
        switch (filter) {
          case 0: value = raw; break;
          case 1: value = raw - left; break;
          case 2: value = raw - up; break;
          case 3: value = raw - ((left + up) >> 1); break;
          default: value = raw - paethPredictor(left, up, upLeft); break;
        }
        value &= 0xff;
        candidates[i] = value;
        score += value < 128 ? value : 256 - value;
      }
      if (score < bestScore) {
        bestScore = score;
        bestFilter = filter;
        best.set(candidates);
      }
    }
    out[y * (stride + 1)] = bestFilter;
    out.set(best, y * (stride + 1) + 1);
  }
  return out;
}

async function deflateScanlines(scanlines) {
  if (typeof CompressionStream === 'function') {
    const compressed = new Blob([scanlines]).stream().pipeThrough(new CompressionStream('deflate'));
    const buffer = await new Response(compressed).arrayBuffer();
    return new Uint8Array(buffer);
  }
  return zlibStored(scanlines);
}

export async function encodePng(width, height, rgba) {
  if (rgba.length !== width * height * 4) {
    throw new RangeError('pixel buffer does not match dimensions');
  }
  const signature = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = new Uint8Array(13);
  const view = new DataView(ihdr.buffer);
  view.setUint32(0, width);
  view.setUint32(4, height);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // colour type RGBA
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace

  const scanlines = filterScanlines(rgba, width, height);
  const compressed = await deflateScanlines(scanlines);

  return concatBytes([
    signature,
    chunk('IHDR', ihdr),
    chunk('IDAT', compressed),
    chunk('IEND', new Uint8Array(0)),
  ]);
}

export function pngDataUrl(bytes) {
  const binary = Array.from(bytes, (b) => String.fromCharCode(b)).join('');
  return `data:image/png;base64,${btoa(binary)}`;
}
