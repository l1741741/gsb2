import { deflateSync, inflateSync } from 'node:zlib';

export const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const COLOR_TYPE_CHANNELS = new Map([[0, 1], [2, 3], [3, 1], [4, 2], [6, 4]]);

const CRC_TABLE = new Int32Array(256);
for (let n = 0; n < 256; n += 1) {
  let c = n;
  for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  CRC_TABLE[n] = c;
}

export function crc32(buffer) {
  let crc = 0xffffffff;
  for (let i = 0; i < buffer.length; i += 1) {
    crc = CRC_TABLE[(crc ^ buffer[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function paethPredictor(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

function makeChunk(type, payload) {
  const out = Buffer.alloc(12 + payload.length);
  out.writeUInt32BE(payload.length, 0);
  out.write(type, 4, 'ascii');
  payload.copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + payload.length)), 8 + payload.length);
  return out;
}

function filterRow(filterType, row, prevRow, bpp) {
  const out = Buffer.alloc(row.length);
  for (let i = 0; i < row.length; i += 1) {
    const left = i >= bpp ? row[i - bpp] : 0;
    const up = prevRow ? prevRow[i] : 0;
    const upLeft = i >= bpp && prevRow ? prevRow[i - bpp] : 0;
    let value;
    switch (filterType) {
      case 0: value = row[i]; break;
      case 1: value = row[i] - left; break;
      case 2: value = row[i] - up; break;
      case 3: value = row[i] - ((left + up) >> 1); break;
      case 4: value = row[i] - paethPredictor(left, up, upLeft); break;
      default: throw new Error(`unsupported filter type ${filterType}`);
    }
    out[i] = value & 0xff;
  }
  return out;
}

function filterScore(filteredRow) {
  let score = 0;
  for (let i = 0; i < filteredRow.length; i += 1) {
    const byte = filteredRow[i];
    score += byte < 128 ? byte : 256 - byte;
  }
  return score;
}

/**
 * Encodes an RGBA raster ({ width, height, data: 4 bytes per pixel }) as a
 * non-interlaced 8-bit RGBA PNG. Each scanline uses the filter (0-4) with the
 * smallest absolute-byte sum, which keeps the encoder simple yet exercises
 * every decoder filter path.
 */
export function encodePng(raster) {
  const { width, height, data } = raster;
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1) {
    throw new Error(`invalid raster dimensions ${width}x${height}`);
  }
  if (data.length !== width * height * 4) {
    throw new Error(`raster data length ${data.length} does not match ${width}x${height} RGBA`);
  }
  const bytes = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  let prevRow = null;
  for (let y = 0; y < height; y += 1) {
    const row = bytes.subarray(y * stride, (y + 1) * stride);
    let bestType = 0;
    let bestRow = filterRow(0, row, prevRow, 4);
    let bestScore = filterScore(bestRow);
    for (let type = 1; type <= 4; type += 1) {
      const candidate = filterRow(type, row, prevRow, 4);
      const score = filterScore(candidate);
      if (score < bestScore) {
        bestType = type;
        bestRow = candidate;
        bestScore = score;
      }
    }
    raw[y * (stride + 1)] = bestType;
    bestRow.copy(raw, y * (stride + 1) + 1);
    prevRow = row;
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // color type RGBA
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter method
  ihdr[12] = 0; // no interlace
  return Buffer.concat([
    PNG_SIGNATURE,
    makeChunk('IHDR', ihdr),
    makeChunk('IDAT', deflateSync(raw, { level: 9 })),
    makeChunk('IEND', Buffer.alloc(0)),
  ]);
}

function unfilterScanlines(raw, width, height, channels) {
  const stride = width * channels;
  if (raw.length !== (stride + 1) * height) {
    throw new Error(`unexpected image data length ${raw.length}, expected ${(stride + 1) * height}`);
  }
  const out = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y += 1) {
    const filterType = raw[y * (stride + 1)];
    const rowOffset = y * stride;
    const prevOffset = (y - 1) * stride;
    for (let i = 0; i < stride; i += 1) {
      const rawValue = raw[y * (stride + 1) + 1 + i];
      const left = i >= channels ? out[rowOffset + i - channels] : 0;
      const up = y > 0 ? out[prevOffset + i] : 0;
      const upLeft = y > 0 && i >= channels ? out[prevOffset + i - channels] : 0;
      let predictor;
      switch (filterType) {
        case 0: predictor = 0; break;
        case 1: predictor = left; break;
        case 2: predictor = up; break;
        case 3: predictor = (left + up) >> 1; break;
        case 4: predictor = paethPredictor(left, up, upLeft); break;
        default: throw new Error(`unsupported PNG filter type ${filterType} on row ${y}`);
      }
      out[rowOffset + i] = (rawValue + predictor) & 0xff;
    }
  }
  return out;
}

/**
 * Decodes a non-interlaced 8-bit PNG (color types 0, 2, 3, 4, 6, with tRNS
 * honored) into an RGBA raster { width, height, data: Uint8Array }.
 */
export function decodePng(buffer) {
  if (buffer.length < 8 || !buffer.subarray(0, 8).equals(PNG_SIGNATURE)) {
    throw new Error('not a PNG file (bad signature)');
  }
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = -1;
  let interlace = 0;
  let palette = null;
  let transparency = null;
  const idatParts = [];
  let offset = 8;
  let sawIend = false;
  while (offset + 8 <= buffer.length) {
    const length = buffer.readUInt32BE(offset);
    const type = buffer.toString('ascii', offset + 4, offset + 8);
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > buffer.length) throw new Error(`truncated PNG chunk ${type}`);
    const payload = buffer.subarray(dataStart, dataEnd);
    const expectedCrc = buffer.readUInt32BE(dataEnd);
    if (crc32(buffer.subarray(offset + 4, dataEnd)) !== expectedCrc) {
      throw new Error(`CRC mismatch in PNG chunk ${type}`);
    }
    switch (type) {
      case 'IHDR':
        width = payload.readUInt32BE(0);
        height = payload.readUInt32BE(4);
        bitDepth = payload[8];
        colorType = payload[9];
        if (payload[10] !== 0 || payload[11] !== 0) throw new Error('unsupported PNG compression/filter method');
        interlace = payload[12];
        break;
      case 'PLTE': palette = payload; break;
      case 'tRNS': transparency = payload; break;
      case 'IDAT': idatParts.push(payload); break;
      case 'IEND': sawIend = true; break;
      default: break; // ancillary chunks are ignored
    }
    offset = dataEnd + 4;
    if (sawIend) break;
  }
  if (!sawIend) throw new Error('PNG is missing IEND');
  if (width < 1 || height < 1) throw new Error(`invalid PNG dimensions ${width}x${height}`);
  if (bitDepth !== 8) throw new Error(`unsupported PNG bit depth ${bitDepth} (only 8 is supported)`);
  if (interlace !== 0) throw new Error('interlaced (Adam7) PNGs are not supported');
  const channels = COLOR_TYPE_CHANNELS.get(colorType);
  if (channels === undefined) throw new Error(`unsupported PNG color type ${colorType}`);
  if (idatParts.length === 0) throw new Error('PNG has no IDAT data');

  const pixels = unfilterScanlines(inflateSync(Buffer.concat(idatParts)), width, height, channels);
  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i += 1) {
    const s = i * channels;
    const d = i * 4;
    switch (colorType) {
      case 0: {
        const gray = pixels[s];
        rgba[d] = gray; rgba[d + 1] = gray; rgba[d + 2] = gray;
        rgba[d + 3] = transparency && gray === transparency.readUInt16BE(0) ? 0 : 255;
        break;
      }
      case 2: {
        rgba[d] = pixels[s]; rgba[d + 1] = pixels[s + 1]; rgba[d + 2] = pixels[s + 2];
        rgba[d + 3] = transparency
          && pixels[s] === transparency.readUInt16BE(0)
          && pixels[s + 1] === transparency.readUInt16BE(2)
          && pixels[s + 2] === transparency.readUInt16BE(4) ? 0 : 255;
        break;
      }
      case 3: {
        const index = pixels[s];
        if (!palette || index * 3 + 2 >= palette.length) throw new Error(`palette index ${index} out of range`);
        rgba[d] = palette[index * 3];
        rgba[d + 1] = palette[index * 3 + 1];
        rgba[d + 2] = palette[index * 3 + 2];
        rgba[d + 3] = transparency && index < transparency.length ? transparency[index] : 255;
        break;
      }
      case 4: {
        const gray = pixels[s];
        rgba[d] = gray; rgba[d + 1] = gray; rgba[d + 2] = gray;
        rgba[d + 3] = pixels[s + 1];
        break;
      }
      case 6: {
        rgba[d] = pixels[s]; rgba[d + 1] = pixels[s + 1];
        rgba[d + 2] = pixels[s + 2]; rgba[d + 3] = pixels[s + 3];
        break;
      }
      default: throw new Error(`unsupported PNG color type ${colorType}`);
    }
  }
  return { width, height, data: rgba };
}
