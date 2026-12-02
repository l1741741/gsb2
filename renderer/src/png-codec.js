// 零依赖 PNG 编解码器（仅 Node 脚本/测试使用；浏览器端用 Canvas 原生解码）。
// 支持：8 位 RGB/RGBA/灰度/灰度+Alpha，调色板(1/2/4/8 位)，16 位取高字节；
// 解码全部 5 种行滤波器；不支持 Adam7 隔行扫描（会给出明确错误）。
import { deflateSync, inflateSync } from 'node:zlib';

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buffer) {
  let crc = 0xffffffff;
  for (let i = 0; i < buffer.length; i += 1) {
    crc = CRC_TABLE[(crc ^ buffer[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const typeBuffer = Buffer.from(type, 'ascii');
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuffer, data])), 0);
  return Buffer.concat([length, typeBuffer, data, crc]);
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

/**
 * 将 RGBA 图像编码为 PNG Buffer。
 * @param {{width:number,height:number,data:ArrayLike<number>}} image
 */
export function encodePNG(image) {
  const { width, height } = image;
  const data = image.data;
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
    throw new TypeError('encodePNG: width/height 必须为正整数');
  }
  const expected = width * height * 4;
  if (!data || data.length < expected) {
    throw new TypeError(`encodePNG: data 长度不足（需要 ${expected}，实际 ${data?.length}）`);
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;  // bit depth
  ihdr[9] = 6;  // color type RGBA
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace

  const bpp = 4;
  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  const prevRow = Buffer.alloc(stride);
  const curRow = Buffer.alloc(stride);
  let offset = 0;

  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < stride; x += 1) curRow[x] = data[y * stride + x] & 0xff;

    // 五种滤波器各算一遍，选绝对字节和最小的（标准启发式）
    const candidates = [];
    candidates.push({ type: 0, row: curRow });
    const sub = Buffer.alloc(stride);
    const up = Buffer.alloc(stride);
    const avg = Buffer.alloc(stride);
    const paeth = Buffer.alloc(stride);
    for (let i = 0; i < stride; i += 1) {
      const rawByte = curRow[i];
      const left = i >= bpp ? curRow[i - bpp] : 0;
      const above = prevRow[i];
      const aboveLeft = i >= bpp ? prevRow[i - bpp] : 0;
      sub[i] = (rawByte - left) & 0xff;
      up[i] = (rawByte - above) & 0xff;
      avg[i] = (rawByte - ((left + above) >> 1)) & 0xff;
      paeth[i] = (rawByte - paethPredictor(left, above, aboveLeft)) & 0xff;
    }
    candidates.push({ type: 1, row: sub }, { type: 2, row: up }, { type: 3, row: avg }, { type: 4, row: paeth });

    let best = candidates[0];
    let bestScore = Infinity;
    for (const candidate of candidates) {
      let score = 0;
      for (let i = 0; i < stride; i += 1) {
        const signed = candidate.row[i] > 127 ? candidate.row[i] - 256 : candidate.row[i];
        score += Math.abs(signed);
      }
      if (score < bestScore) {
        bestScore = score;
        best = candidate;
      }
    }

    raw[offset] = best.type;
    raw.fill(best.row, offset + 1, offset + 1 + stride);
    offset += stride + 1;
    // curRow 是本行原始字节；把它复制进 prevRow，作为下一行 Up/Average/Paeth 的上文
    curRow.copy(prevRow);
  }

  const idat = deflateSync(raw, { level: 6 });
  return Buffer.concat([
    PNG_SIGNATURE,
    chunk('IHDR', ihdr),
    chunk('IDAT', idat),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

function readChunks(buffer) {
  if (buffer.length < 8 || !buffer.subarray(0, 8).equals(PNG_SIGNATURE)) {
    throw new Error('不是有效的 PNG 文件（签名不匹配）');
  }
  const chunks = [];
  let pos = 8;
  while (pos + 12 <= buffer.length) {
    const length = buffer.readUInt32BE(pos);
    const type = buffer.toString('ascii', pos + 4, pos + 8);
    const dataStart = pos + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > buffer.length) throw new Error(`PNG 块 ${type} 数据截断`);
    const data = buffer.subarray(dataStart, dataEnd);
    const expectedCrc = buffer.readUInt32BE(dataEnd);
    const actualCrc = crc32(Buffer.concat([Buffer.from(type, 'ascii'), data]));
    if (expectedCrc !== actualCrc) throw new Error(`PNG 块 ${type} CRC 校验失败`);
    chunks.push({ type, data });
    pos = dataEnd + 4;
    if (type === 'IEND') break;
  }
  return chunks;
}

/**
 * 解码 PNG Buffer -> { width, height, data: Uint8ClampedArray(RGBA) }。
 * @param {Buffer|Uint8Array} input
 */
export function decodePNG(input) {
  const buffer = Buffer.isBuffer(input) ? input : Buffer.from(input);
  const chunks = readChunks(buffer);
  const ihdr = chunks.find((c) => c.type === 'IHDR');
  if (!ihdr) throw new Error('PNG 缺少 IHDR 块');
  const width = ihdr.data.readUInt32BE(0);
  const height = ihdr.data.readUInt32BE(4);
  const bitDepth = ihdr.data[8];
  const colorType = ihdr.data[9];
  const interlace = ihdr.data[12];
  if (interlace !== 0) throw new Error('暂不支持 Adam7 隔行 PNG，请在网页版工具中打开后另存为普通 PNG');
  if (width === 0 || height === 0) throw new Error('PNG 尺寸为 0');

  const paletteChunk = chunks.find((c) => c.type === 'PLTE');
  const trnsChunk = chunks.find((c) => c.type === 'tRNS');
  let palette = null;
  if (colorType === 3) {
    if (!paletteChunk) throw new Error('调色板 PNG 缺少 PLTE');
    palette = [];
    for (let i = 0; i < paletteChunk.data.length; i += 3) {
      palette.push([paletteChunk.data[i], paletteChunk.data[i + 1], paletteChunk.data[i + 2]]);
    }
  }
  let trns = null;
  if (trnsChunk) {
    trns = Array.from(trnsChunk.data);
  }

  const idat = Buffer.concat(chunks.filter((c) => c.type === 'IDAT').map((c) => c.data));
  const inflated = inflateSync(idat);

  const channelsByType = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
  const channels = channelsByType[colorType];
  if (!channels) throw new Error(`不支持的 PNG 颜色类型: ${colorType}`);

  // 16 位深度时每采样 2 字节，滤波按字节进行，stride 以字节计
  const bytesPerSample = bitDepth === 16 ? 2 : 1;
  const stride = width * channels * bytesPerSample;
  const reconstructed = Buffer.alloc(stride * height);
  const prevRow = Buffer.alloc(stride);

  let srcPos = 0;
  for (let y = 0; y < height; y += 1) {
    const filterType = inflated[srcPos++];
    const row = Buffer.alloc(stride);
    inflated.copy(row, 0, srcPos, srcPos + stride);
    srcPos += stride;
    const bpp = Math.max(1, channels * bytesPerSample); // 滤波字节步长（子字节深度时为 1）
    for (let i = 0; i < stride; i += 1) {
      const raw = row[i];
      const left = i >= bpp ? row[i - bpp] : 0;
      const above = prevRow[i];
      const aboveLeft = i >= bpp ? prevRow[i - bpp] : 0;
      let value;
      switch (filterType) {
        case 0: value = raw; break;
        case 1: value = (raw + left) & 0xff; break;
        case 2: value = (raw + above) & 0xff; break;
        case 3: value = (raw + ((left + above) >> 1)) & 0xff; break;
        case 4: value = (raw + paethPredictor(left, above, aboveLeft)) & 0xff; break;
        default: throw new Error(`未知 PNG 滤波器类型: ${filterType}`);
      }
      row[i] = value;
    }
    row.copy(reconstructed, y * stride);
    // 注意 Buffer.copy 的接收者是源：把本行重建结果写入 prevRow 供下一行滤波使用
    row.copy(prevRow);
  }

  const out = new Uint8ClampedArray(width * height * 4);
  const sampleAt = (byteIndex) => {
    if (bitDepth === 16) return reconstructed[byteIndex * 2] & 0xff; // 取高字节
    return reconstructed[byteIndex] & 0xff;
  };

  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const outIndex = (y * width + x) * 4;
      let r = 255, g = 255, b = 255, a = 255;

      if (colorType === 6) {
        const base = (y * width + x) * 4 * bytesPerSample;
        r = sampleAt(base); g = sampleAt(base + 1); b = sampleAt(base + 2); a = sampleAt(base + 3);
      } else if (colorType === 2) {
        const base = (y * width + x) * 3 * bytesPerSample;
        r = sampleAt(base); g = sampleAt(base + 1); b = sampleAt(base + 2);
      } else if (colorType === 4) {
        const base = (y * width + x) * 2 * bytesPerSample;
        const gray = sampleAt(base);
        r = g = b = gray;
        a = sampleAt(base + 1);
      } else if (colorType === 0) {
        if (bitDepth === 8 || bitDepth === 16) {
          const base = (y * width + x) * 1 * bytesPerSample;
          const gray = sampleAt(base);
          r = g = b = gray;
          if (trns && trns.length >= 2 && bitDepth === 8) {
            const transparentGray = (trns[0] << 8) | trns[1];
            if (gray === transparentGray) a = 0;
          }
        } else {
          // 子字节灰度：每字节 8/bitDepth 个采样，高位在前
          const bits = bitDepth;
          const perByte = 8 / bits;
          const sampleIndex = y * width + x;
          const byteIndex = Math.floor(sampleIndex / perByte);
          const shift = 8 - bits - (sampleIndex % perByte) * bits;
          const max = (1 << bits) - 1;
          const value = (reconstructed[y * stride + byteIndex] >> shift) & max;
          const gray = Math.round((value / max) * 255);
          r = g = b = gray;
        }
      } else if (colorType === 3) {
        let paletteIndex;
        if (bitDepth === 8) {
          paletteIndex = reconstructed[y * stride + x];
        } else {
          const bits = bitDepth;
          const perByte = 8 / bits;
          const sampleIndex = y * width + x;
          const byteIndex = Math.floor(sampleIndex / perByte);
          const shift = 8 - bits - (sampleIndex % perByte) * bits;
          const max = (1 << bits) - 1;
          paletteIndex = (reconstructed[y * stride + byteIndex] >> shift) & max;
        }
        const entry = palette[paletteIndex];
        if (!entry) throw new Error(`PNG 调色板索引越界: ${paletteIndex}`);
        [r, g, b] = entry;
        if (trns && paletteIndex < trns.length) a = trns[paletteIndex];
      }

      out[outIndex] = r;
      out[outIndex + 1] = g;
      out[outIndex + 2] = b;
      out[outIndex + 3] = a;
    }
  }

  return { width, height, data: out };
}
