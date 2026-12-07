// 极简 PNG 编解码（仅 Node 侧使用：样片生成、CLI 读入美术 PNG、导出 PNG）。
// 浏览器端用 Canvas 解码 / toBlob 编码，不导入本模块。
//
// 编码：8-bit RGBA（color type 6），每扫描行 filter 0。
// 解码：支持非隔行常见 PNG —— color type 0/2/3/4/6，位深 1/2/4/8/16，
// 含 PLTE + tRNS。Adam7 隔行与异常数据会抛出明确错误。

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
  let crc = 0xffffffff;
  for (let i = 0; i < buffer.length; i += 1) {
    crc = CRC_TABLE[(crc ^ buffer[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const typeBuffer = Buffer.from(type, 'ascii');
  const lengthBuffer = Buffer.alloc(4);
  lengthBuffer.writeUInt32BE(data.length, 0);
  const crcBuffer = Buffer.alloc(4);
  crcBuffer.writeUInt32BE(crc32(Buffer.concat([typeBuffer, data])), 0);
  return Buffer.concat([lengthBuffer, typeBuffer, data, crcBuffer]);
}

// rgba: Uint8Array/Uint8ClampedArray，长度必须等于 width*height*4。
export function encodePng(width, height, rgba, options = {}) {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
    throw new Error(`PNG 尺寸非法：${width}×${height}`);
  }
  const expected = width * height * 4;
  if (!rgba || rgba.length < expected) {
    throw new Error(`RGBA 数据长度不足：需要 ${expected}，实际 ${rgba?.length}`);
  }
  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y += 1) {
    raw[y * (stride + 1)] = 0; // filter: None
    Buffer.from(rgba.buffer, rgba.byteOffset + y * stride, stride).copy(
      raw, y * (stride + 1) + 1,
    );
  }
  const compressed = zlib.deflateSync(raw, { level: options.level ?? 6 });

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;  // bit depth
  ihdr[9] = 6;  // color type: RGBA
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace: none

  return Buffer.concat([
    PNG_SIGNATURE,
    chunk('IHDR', ihdr),
    chunk('IDAT', compressed),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

export function decodePng(input) {
  const buffer = Buffer.isBuffer(input) ? input : Buffer.from(input);
  if (buffer.length < 8 || !buffer.subarray(0, 8).equals(PNG_SIGNATURE)) {
    throw new Error('不是合法的 PNG 文件（签名不匹配）');
  }

  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  const idatParts = [];
  let palette = null; // [{r,g,b,a}]
  let trns = null;   // 索引色：每索引 alpha；灰度/RGB：透明色键

  while (offset + 8 <= buffer.length) {
    const length = buffer.readUInt32BE(offset);
    const type = buffer.toString('ascii', offset + 4, offset + 8);
    const dataStart = offset + 8;
    const data = buffer.subarray(dataStart, dataStart + length);
    // CRC 校验（解码阶段先不强制，损坏数据会在解压/解析时报错）。
    if (type === 'IHDR') {
      if (length !== 13) throw new Error('PNG IHDR 长度应为 13');
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
      interlace = data[12];
      if (data[10] !== 0 || data[11] !== 0) throw new Error('不支持的 PNG 压缩/滤波方法');
    } else if (type === 'PLTE') {
      if (length % 3 !== 0) throw new Error('PLTE 长度非法');
      palette = [];
      for (let i = 0; i < length; i += 3) {
        palette.push({ r: data[i], g: data[i + 1], b: data[i + 2], a: 255 });
      }
    } else if (type === 'tRNS') {
      trns = Buffer.from(data);
    } else if (type === 'IDAT') {
      idatParts.push(data);
    } else if (type === 'IEND') {
      break;
    }
    offset = dataStart + length + 4; // 跳过 CRC
  }

  if (!width || !height) throw new Error('PNG 缺少 IHDR');
  if (interlace === 1) {
    throw new Error('暂不支持 Adam7 隔行 PNG，请在导出时选择「非隔行 / progressive=关闭」');
  }
  if (idatParts.length === 0) throw new Error('PNG 缺少 IDAT 数据');

  const inflated = zlib.inflateSync(Buffer.concat(idatParts));
  const { channels, bitsPerPixel } = pngFormat(colorType, bitDepth);
  const bytesPerPixel = Math.max(1, Math.ceil(bitsPerPixel / 8));
  const stride = Math.ceil((width * bitsPerPixel) / 8);
  const raw = unfilter(inflated, width, height, stride, bytesPerPixel, bitDepth);
  const rgba = expandPixels(raw, {
    width, height, bitDepth, colorType, channels, palette, trns,
  });
  return { width, height, data: rgba, colorType, bitDepth };
}

function pngFormat(colorType, bitDepth) {
  switch (colorType) {
    case 0: return { channels: 1, bitsPerPixel: bitDepth }; // 灰度
    case 2: return { channels: 3, bitsPerPixel: bitDepth * 3 }; // RGB
    case 3: return { channels: 1, bitsPerPixel: bitDepth }; // 索引
    case 4: return { channels: 2, bitsPerPixel: bitDepth * 2 }; // 灰度+alpha
    case 6: return { channels: 4, bitsPerPixel: bitDepth * 4 }; // RGBA
    default: throw new Error(`不支持的 PNG color type：${colorType}`);
  }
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

function unfilter(inflated, width, height, stride, bytesPerPixel, bitDepth) {
  const out = Buffer.alloc(stride * height);
  let pos = 0;
  for (let y = 0; y < height; y += 1) {
    const filterType = inflated[pos++];
    const rowStart = y * stride;
    const prevStart = (y - 1) * stride;
    for (let x = 0; x < stride; x += 1) {
      const rawByte = inflated[pos++];
      const left = x >= bytesPerPixel ? out[rowStart + x - bytesPerPixel] : 0;
      const up = y > 0 ? out[prevStart + x] : 0;
      const upLeft = y > 0 && x >= bytesPerPixel ? out[prevStart + x - bytesPerPixel] : 0;
      let value;
      switch (filterType) {
        case 0: value = rawByte; break; // None
        case 1: value = rawByte + left; break; // Sub
        case 2: value = rawByte + up; break; // Up
        case 3: value = rawByte + ((left + up) >> 1); break; // Average
        case 4: value = rawByte + paeth(left, up, upLeft); break; // Paeth
        default: throw new Error(`PNG 未知滤波器类型 ${filterType}`);
      }
      out[rowStart + x] = value & 0xff;
    }
  }
  return out;
}

function scaleDepth(value, bitDepth, maxValue) {
  if (bitDepth === 8) return value;
  if (bitDepth === 16) return Math.round((value / 65535) * 255);
  const max = (1 << bitDepth) - 1;
  return Math.round((value / max) * 255);
}

function expandPixels(raw, meta) {
  const { width, height, bitDepth, colorType, palette, trns } = meta;
  const rgba = new Uint8ClampedArray(width * height * 4);
  const samplesPerRow = width; // 像素数（子字节打包在 expandIndex/gray 内处理）

  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < samplesPerRow; x += 1) {
      const o = (y * width + x) * 4;
      if (colorType === 6) {
        if (bitDepth === 8) {
          const i = (y * width + x) * 4;
          rgba[o] = raw[i]; rgba[o + 1] = raw[i + 1]; rgba[o + 2] = raw[i + 2]; rgba[o + 3] = raw[i + 3];
        } else { // 16
          const i = (y * width + x) * 8;
          rgba[o] = scaleDepth((raw[i] << 8) | raw[i + 1], 16);
          rgba[o + 1] = scaleDepth((raw[i + 2] << 8) | raw[i + 3], 16);
          rgba[o + 2] = scaleDepth((raw[i + 4] << 8) | raw[i + 5], 16);
          rgba[o + 3] = scaleDepth((raw[i + 6] << 8) | raw[i + 7], 16);
        }
      } else if (colorType === 2) {
        if (bitDepth === 8) {
          const i = (y * width + x) * 3;
          rgba[o] = raw[i]; rgba[o + 1] = raw[i + 1]; rgba[o + 2] = raw[i + 2]; rgba[o + 3] = 255;
        } else {
          const i = (y * width + x) * 6;
          rgba[o] = scaleDepth((raw[i] << 8) | raw[i + 1], 16);
          rgba[o + 1] = scaleDepth((raw[i + 2] << 8) | raw[i + 3], 16);
          rgba[o + 2] = scaleDepth((raw[i + 4] << 8) | raw[i + 5], 16);
          rgba[o + 3] = 255;
        }
        if (trns && trns.length >= 6) {
          // RGB 透明色键：trns 为两个 16-bit 大端 RGB 值
          const keyR = (trns[0] << 8) | trns[1];
          const keyG = (trns[2] << 8) | trns[3];
          const keyB = (trns[4] << 8) | trns[5];
          const pr = bitDepth === 16 ? (raw[(y * width + x) * 6] << 8 | raw[(y * width + x) * 6 + 1]) : raw[(y * width + x) * 3];
          const pg = bitDepth === 16 ? (raw[(y * width + x) * 6 + 2] << 8 | raw[(y * width + x) * 6 + 3]) : raw[(y * width + x) * 3 + 1];
          const pb = bitDepth === 16 ? (raw[(y * width + x) * 6 + 4] << 8 | raw[(y * width + x) * 6 + 5]) : raw[(y * width + x) * 3 + 2];
          if (pr === keyR && pg === keyG && pb === keyB) rgba[o + 3] = 0;
        }
      } else if (colorType === 4) {
        if (bitDepth === 8) {
          const i = (y * width + x) * 2;
          const g = raw[i];
          rgba[o] = g; rgba[o + 1] = g; rgba[o + 2] = g; rgba[o + 3] = raw[i + 1];
        } else {
          const i = (y * width + x) * 4;
          const g = scaleDepth((raw[i] << 8) | raw[i + 1], 16);
          rgba[o] = g; rgba[o + 1] = g; rgba[o + 2] = g;
          rgba[o + 3] = scaleDepth((raw[i + 2] << 8) | raw[i + 3], 16);
        }
      } else if (colorType === 0) {
        const value = readPackedSample(raw, y, x, width, bitDepth, 1);
        const g = scaleDepth(value, bitDepth, (1 << bitDepth) - 1);
        rgba[o] = g; rgba[o + 1] = g; rgba[o + 2] = g; rgba[o + 3] = 255;
        if (trns && trns.length >= 2) {
          const key = bitDepth === 16 ? (trns[0] << 8) | trns[1] : trns[0];
          if (value === key) rgba[o + 3] = 0;
        }
      } else if (colorType === 3) {
        const index = readPackedSample(raw, y, x, width, bitDepth, 1);
        const entry = palette?.[index];
        if (!entry) throw new Error(`PNG 索引色越界：${index}`);
        rgba[o] = entry.r; rgba[o + 1] = entry.g; rgba[o + 2] = entry.b;
        rgba[o + 3] = trns && index < trns.length ? trns[index] : 255;
      }
    }
  }
  return rgba;
}

// 读取子字节打包的样本（位深 1/2/4），或整字节/16 位样本。
function readPackedSample(raw, y, x, width, bitDepth, channels) {
  if (bitDepth === 8) {
    return raw[(y * width + x) * channels];
  }
  if (bitDepth === 16) {
    const i = (y * width + x) * 2 * channels;
    return (raw[i] << 8) | raw[i + 1];
  }
  const bitsPerRow = width * bitDepth * channels;
  const bitOffset = y * bitsPerRow + x * bitDepth * channels;
  const byteIndex = Math.floor(bitOffset / 8);
  const bitInByte = bitOffset % 8; // 从高位开始
  const byte = raw[byteIndex];
  const mask = (1 << bitDepth) - 1;
  return (byte >> (8 - bitInByte - bitDepth)) & mask;
}
