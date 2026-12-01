// 零第三方依赖的 PNG 读写（Node 环境）。
// 编码：8bit，支持灰度(1)/RGB(3)/RGBA(4)，逐行自适应或指定滤波 + zlib。
// 解码：支持 color type 0/2/3/4/6、位深 1/2/4/8/16、五种行滤波；
// 调色板展开为 RGBA，其余归一化为 8bit。非隔行；Adam7 遇到时给出明确错误。

import { deflateSync, inflateSync } from 'node:zlib';
import { readFileSync, writeFileSync } from 'node:fs';

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) crc = CRC_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crc]);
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

function filterScanline(rawRow, prevRawRow, widthBytes, bpp, filterType) {
  const out = Buffer.alloc(widthBytes);
  for (let i = 0; i < widthBytes; i += 1) {
    const x = rawRow[i];
    // 编码时预测器引用的是「原始（未滤波）」邻字节，与解码器重建后的字节一致。
    const left = i >= bpp ? rawRow[i - bpp] : 0;
    const up = prevRawRow ? prevRawRow[i] : 0;
    const upLeft = prevRawRow && i >= bpp ? prevRawRow[i - bpp] : 0;
    let v;
    switch (filterType) {
      case 1: v = x - left; break;
      case 2: v = x - up; break;
      case 3: v = x - ((left + up) >> 1); break;
      case 4: v = x - paethPredictor(left, up, upLeft); break;
      default: v = x;
    }
    out[i] = v & 0xff;
  }
  return out;
}

function filterScore(row) {
  let score = 0;
  for (let i = 0; i < row.length; i += 1) {
    const v = row[i] > 127 ? row[i] - 256 : row[i];
    score += Math.abs(v);
  }
  return score;
}

/**
 * 编码 PNG。
 * @param {{width:number,height:number,channels:number,data:Uint8Array|Uint8ClampedArray}} image
 * @param {{filter?: 'adaptive'|0|1|2|3|4, level?:number}} options
 * @returns {Buffer}
 */
export function encodePNG(image, options = {}) {
  const { width, height, channels, data } = image;
  if (![1, 3, 4].includes(channels)) throw new TypeError(`encodePNG: unsupported channels ${channels}`);
  const colorType = channels === 1 ? 0 : channels === 3 ? 2 : 6;
  const widthBytes = width * channels;
  const bpp = channels;
  const filterMode = options.filter ?? 'adaptive';

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = colorType;
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace

  const raw = Buffer.alloc(height * (widthBytes + 1));
  let offset = 0;
  let prevRawRow = null;
  for (let y = 0; y < height; y += 1) {
    const rawRow = Buffer.from(data.subarray(y * widthBytes, (y + 1) * widthBytes));
    let chosenType = 0;
    let filtered;
    if (filterMode === 'adaptive') {
      let bestScore = Infinity;
      for (const ft of [0, 1, 2, 3, 4]) {
        const candidate = filterScanline(rawRow, prevRawRow, widthBytes, bpp, ft);
        const score = filterScore(candidate);
        if (score < bestScore) { bestScore = score; chosenType = ft; filtered = candidate; }
      }
    } else {
      chosenType = filterMode;
      filtered = filterScanline(rawRow, prevRawRow, widthBytes, bpp, chosenType);
    }
    raw[offset] = chosenType;
    filtered.copy(raw, offset + 1);
    offset += widthBytes + 1;
    prevRawRow = rawRow;
  }

  const idat = deflateSync(raw, { level: options.level ?? 6 });
  return Buffer.concat([
    PNG_SIGNATURE,
    chunk('IHDR', ihdr),
    chunk('IDAT', idat),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

/** 解码 PNG Buffer → { width, height, channels, data: Uint8Array }（8bit 归一化）。 */
export function decodePNG(buffer) {
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
  if (buf.length < 8 || !buf.subarray(0, 8).equals(PNG_SIGNATURE)) {
    throw new Error('PNG 解码失败：不是合法的 PNG 文件（签名不匹配）');
  }
  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 8;
  let colorType = 2;
  let interlace = 0;
  const idatChunks = [];
  let palette = null;
  let trns = null;

  while (offset + 8 <= buf.length) {
    const length = buf.readUInt32BE(offset);
    const type = buf.toString('ascii', offset + 4, offset + 8);
    const dataStart = offset + 8;
    const data = buf.subarray(dataStart, dataStart + length);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
      interlace = data[12];
    } else if (type === 'PLTE') {
      palette = Buffer.from(data);
    } else if (type === 'tRNS') {
      trns = Buffer.from(data);
    } else if (type === 'IDAT') {
      idatChunks.push(data);
    } else if (type === 'IEND') {
      break;
    }
    offset = dataStart + length + 4;
  }

  if (interlace !== 0) {
    throw new Error('PNG 解码失败：暂不支持 Adam7 隔行扫描的 PNG，请用普通（非隔行）PNG 导出');
  }
  if (!width || !height) throw new Error('PNG 解码失败：缺少 IHDR');

  const encodedChannels = colorType === 0 ? 1 : colorType === 2 ? 3 : colorType === 3 ? 1 : colorType === 4 ? 2 : 4;
  const bitsPerPixel = bitDepth * encodedChannels;
  const strideBits = width * bitsPerPixel;
  const stride = Math.ceil(strideBits / 8);
  const filterBpp = Math.max(1, Math.floor(bitsPerPixel / 8));

  const inflated = inflateSync(Buffer.concat(idatChunks));
  const reconstructed = Buffer.alloc(height * stride);
  let srcPos = 0;
  let prevRow = null;
  for (let y = 0; y < height; y += 1) {
    const filterType = inflated[srcPos];
    srcPos += 1;
    const filtered = inflated.subarray(srcPos, srcPos + stride);
    srcPos += stride;
    const rowStart = y * stride;
    const row = Buffer.alloc(stride);
    for (let i = 0; i < stride; i += 1) {
      const x = filtered[i];
      const left = i >= filterBpp ? row[i - filterBpp] : 0;
      const up = prevRow ? prevRow[i] : 0;
      const upLeft = prevRow && i >= filterBpp ? prevRow[i - filterBpp] : 0;
      let v;
      switch (filterType) {
        case 1: v = x + left; break;
        case 2: v = x + up; break;
        case 3: v = x + ((left + up) >> 1); break;
        case 4: v = x + paethPredictor(left, up, upLeft); break;
        case 0: v = x; break;
        default: throw new Error(`PNG 解码失败：未知滤波类型 ${filterType}`);
      }
      row[i] = v & 0xff;
    }
    row.copy(reconstructed, rowStart);
    prevRow = row;
  }

  return expandPixels({ width, height, bitDepth, colorType, encodedChannels, stride, reconstructed, palette, trns });
}

function scaleSample(v, bitDepth) {
  if (bitDepth === 8) return v;
  if (bitDepth === 16) return v >> 8;
  const max = (1 << bitDepth) - 1;
  return Math.round((v * 255) / max);
}

function expandPixels({ width, height, bitDepth, colorType, encodedChannels, stride, reconstructed, palette, trns }) {
  const pixelCount = width * height;

  if (colorType === 3) {
    if (!palette) throw new Error('PNG 解码失败：调色板图像缺少 PLTE');
    const out = new Uint8Array(pixelCount * 4);
    const maxIndex = (1 << bitDepth) - 1;
    for (let p = 0; p < pixelCount; p += 1) {
      let index;
      if (bitDepth === 8) {
        index = reconstructed[p];
      } else if (bitDepth === 16) {
        index = reconstructed[p * 2];
      } else {
        const bitOffset = p * bitDepth;
        const byte = reconstructed[bitOffset >> 3];
        const bitsIntoByte = bitOffset & 7;
        index = (byte >> (8 - bitDepth - bitsIntoByte)) & maxIndex;
      }
      const pi = index * 3;
      const di = p * 4;
      out[di] = palette[pi];
      out[di + 1] = palette[pi + 1];
      out[di + 2] = palette[pi + 2];
      out[di + 3] = trns && index < trns.length ? trns[index] : 255;
    }
    return { width, height, channels: 4, data: out };
  }

  if (bitDepth === 16) {
    const outChannels = encodedChannels;
    const out = new Uint8Array(pixelCount * outChannels);
    for (let p = 0; p < pixelCount; p += 1) {
      for (let c = 0; c < outChannels; c += 1) {
        out[p * outChannels + c] = reconstructed[(p * outChannels + c) * 2];
      }
    }
    return { width, height, channels: outChannels, data: out };
  }

  if (bitDepth < 8) {
    const outChannels = encodedChannels; // 仅灰度（colorType 0）
    const out = new Uint8Array(pixelCount * outChannels);
    const max = (1 << bitDepth) - 1;
    for (let p = 0; p < pixelCount; p += 1) {
      const bitOffset = p * bitDepth;
      const byteIndex = bitOffset >> 3;
      const bitsIntoByte = bitOffset & 7;
      const raw = (reconstructed[byteIndex] >> (8 - bitDepth - bitsIntoByte)) & max;
      out[p] = Math.round((raw * 255) / max);
    }
    return { width, height, channels: 1, data: out };
  }

  // 8bit 直接返回（灰度/ RGB / 灰+alpha / RGBA）。
  return { width, height, channels: encodedChannels, data: new Uint8Array(reconstructed) };
}

export function readPNGFile(path) {
  return decodePNG(readFileSync(path));
}

export function writePNGFile(path, image, options) {
  writeFileSync(path, encodePNG(image, options));
}
