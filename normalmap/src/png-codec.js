// 极简 PNG 编解码器：仅支持本工具需要的子集，无第三方依赖。
// 解码：8 位色深、非隔行；颜色类型 0（灰）、2（RGB）、4（灰+Alpha）、6（RGBA）。
// 编码：输出 8 位 RGBA（颜色类型 6），逐扫描线自适应选择 PNG 五种滤波器。
// inflate/deflate 以参数注入，核心模块不直接依赖 node:zlib，浏览器端可复用同一实现。

const PNG_SIGNATURE = Object.freeze([137, 80, 78, 71, 13, 10, 26, 10]);
const COLOR_GRAY = 0;
const COLOR_RGB = 2;
const COLOR_GRAY_ALPHA = 4;
const COLOR_RGBA = 6;
const CHANNELS = {
  [COLOR_GRAY]: 1,
  [COLOR_RGB]: 3,
  [COLOR_GRAY_ALPHA]: 2,
  [COLOR_RGBA]: 4,
};

// 与 IEEE 多项式一致的 CRC-32（zlib/Png 标准），表惰性构建。
let crcTable = null;
function buildCrcTable() {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[n] = c >>> 0;
  }
  return table;
}

export function crc32(bytes) {
  if (!crcTable) crcTable = buildCrcTable();
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i += 1) {
    crc = crcTable[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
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

function chunk(type, data) {
  const typeBytes = new TextEncoder().encode(type);
  const length = data.length;
  // 布局：4 字节长度 + 4 字节类型 + 数据 + 4 字节 CRC。
  const out = new Uint8Array(8 + length + 4);
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
  view.setUint32(0, length);
  out.set(typeBytes, 4);
  out.set(data, 8);
  const checksum = crc32(out.subarray(4, 8 + length));
  view.setUint32(8 + length, checksum);
  return out;
}

function joinBytes(parts) {
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

// 逆滤波：把含每行滤波器字节的扫描线数据还原为原始像素字节。
function unfilter(raw, width, height, channels) {
  const stride = width * channels;
  const out = new Uint8Array(stride * height);
  let pos = 0;
  let outPos = 0;
  for (let y = 0; y < height; y += 1) {
    const filterType = raw[pos];
    pos += 1;
    for (let x = 0; x < stride; x += 1) {
      const rawByte = raw[pos];
      pos += 1;
      const a = x >= channels ? out[outPos + x - channels] : 0;
      const b = y > 0 ? out[outPos - stride + x] : 0;
      const c = (x >= channels && y > 0) ? out[outPos - stride + x - channels] : 0;
      let value;
      switch (filterType) {
        case 0: value = rawByte; break;
        case 1: value = rawByte + a; break;
        case 2: value = rawByte + b; break;
        case 3: value = rawByte + ((a + b) >> 1); break;
        case 4: value = rawByte + paethPredictor(a, b, c); break;
        default:
          throw new Error(`不支持的 PNG 滤波器类型: ${filterType}`);
      }
      out[outPos + x] = value & 0xff;
    }
    outPos += stride;
  }
  return out;
}

function readChunks(bytes) {
  for (let i = 0; i < PNG_SIGNATURE.length; i += 1) {
    if (bytes[i] !== PNG_SIGNATURE[i]) {
      throw new Error('文件不是有效的 PNG（签名不匹配）');
    }
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const chunks = [];
  let offset = PNG_SIGNATURE.length;
  while (offset < bytes.length) {
    if (offset + 8 > bytes.length) throw new Error('PNG 数据被截断');
    const length = view.getUint32(offset);
    const type = new TextDecoder().decode(bytes.subarray(offset + 4, offset + 8));
    const dataStart = offset + 8;
    if (dataStart + length + 4 > bytes.length) throw new Error('PNG 块被截断');
    const data = bytes.subarray(dataStart, dataStart + length);
    const expectedCrc = view.getUint32(dataStart + length);
    const actualCrc = crc32(bytes.subarray(offset + 4, dataStart + length));
    if (expectedCrc !== actualCrc) {
      throw new Error(`PNG 块 ${type} 的 CRC 校验失败，文件可能已损坏`);
    }
    chunks.push({ type, data });
    offset = dataStart + length + 4;
  }
  return chunks;
}

// 解码为 RGBA Uint8ClampedArray（长度 width*height*4）。
export async function decodePng(bytes, inflate) {
  if (typeof inflate !== 'function') {
    throw new TypeError('decodePng 需要注入 inflate 函数');
  }
  const chunks = readChunks(bytes);
  const ihdr = chunks.find((item) => item.type === 'IHDR');
  if (!ihdr) throw new Error('PNG 缺少 IHDR 块');
  const ihdrView = new DataView(ihdr.data.buffer, ihdr.data.byteOffset, ihdr.data.byteLength);
  const width = ihdrView.getUint32(0);
  const height = ihdrView.getUint32(4);
  const bitDepth = ihdr.data[8];
  const colorType = ihdr.data[9];
  const interlace = ihdr.data[12];
  if (bitDepth !== 8) {
    throw new Error(`仅支持 8 位色深的 PNG，当前为 ${bitDepth} 位`);
  }
  if (interlace !== 0) {
    throw new Error('不支持隔行（Adam7）PNG，请先在图像软件中转为非隔行');
  }
  const channels = CHANNELS[colorType];
  if (!channels) {
    throw new Error(`不支持的 PNG 颜色类型: ${colorType}`);
  }
  const idat = joinBytes(chunks.filter((item) => item.type === 'IDAT').map((item) => item.data));
  const raw = await inflate(idat);
  const pixels = unfilter(raw, width, height, channels);
  const rgba = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < width * height; i += 1) {
    const src = i * channels;
    const dst = i * 4;
    if (colorType === COLOR_GRAY) {
      rgba[dst] = pixels[src];
      rgba[dst + 1] = pixels[src];
      rgba[dst + 2] = pixels[src];
      rgba[dst + 3] = 255;
    } else if (colorType === COLOR_GRAY_ALPHA) {
      rgba[dst] = pixels[src];
      rgba[dst + 1] = pixels[src];
      rgba[dst + 2] = pixels[src];
      rgba[dst + 3] = pixels[src + 1];
    } else if (colorType === COLOR_RGB) {
      rgba[dst] = pixels[src];
      rgba[dst + 1] = pixels[src + 1];
      rgba[dst + 2] = pixels[src + 2];
      rgba[dst + 3] = 255;
    } else {
      rgba.set(pixels.subarray(src, src + 4), dst);
    }
  }
  return { width, height, rgba };
}

// 对一条扫描线尝试五种滤波器，返回绝对差之和最小的方案。
function bestFilterLine(line, previousLine, channels) {
  const stride = line.length;
  const candidates = new Uint8Array(5 * (stride + 1));
  const costs = [0, 0, 0, 0, 0];
  for (let filterType = 0; filterType < 5; filterType += 1) {
    const base = filterType * (stride + 1);
    candidates[base] = filterType;
    for (let x = 0; x < stride; x += 1) {
      const value = line[x];
      const a = x >= channels ? line[x - channels] : 0;
      const b = previousLine ? previousLine[x] : 0;
      const c = (x >= channels && previousLine) ? previousLine[x - channels] : 0;
      let filtered;
      switch (filterType) {
        case 0: filtered = value; break;
        case 1: filtered = value - a; break;
        case 2: filtered = value - b; break;
        case 3: filtered = value - ((a + b) >> 1); break;
        default: filtered = value - paethPredictor(a, b, c); break;
      }
      const byte = filtered & 0xff;
      candidates[base + 1 + x] = byte;
      // 到 0/255 的最近距离作为“压缩友好度”代价。
      costs[filterType] += Math.min(byte, 256 - byte);
    }
  }
  let best = 0;
  for (let filterType = 1; filterType < 5; filterType += 1) {
    if (costs[filterType] < costs[best]) best = filterType;
  }
  return candidates.subarray(best * (stride + 1), (best + 1) * (stride + 1));
}

// 编码 8 位 RGBA 数据；deflate 需返回 Uint8Array 的 zlib 流（RFC 1950）。
export async function encodePng({ width, height, rgba }, deflate) {
  if (typeof deflate !== 'function') {
    throw new TypeError('encodePng 需要注入 deflate 函数');
  }
  if (rgba.length !== width * height * 4) {
    throw new RangeError('RGBA 数据长度与宽高不匹配');
  }
  const ihdr = new Uint8Array(13);
  const ihdrView = new DataView(ihdr.buffer);
  ihdrView.setUint32(0, width);
  ihdrView.setUint32(4, height);
  ihdr[8] = 8; // 色深
  ihdr[9] = COLOR_RGBA;
  ihdr[10] = 0; // 压缩方法
  ihdr[11] = 0; // 滤波器方法
  ihdr[12] = 0; // 非隔行

  const stride = width * 4;
  const filtered = [];
  for (let y = 0; y < height; y += 1) {
    const line = rgba.subarray(y * stride, (y + 1) * stride);
    const previousLine = y > 0 ? rgba.subarray((y - 1) * stride, y * stride) : null;
    filtered.push(bestFilterLine(line, previousLine, 4));
  }
  const compressed = await deflate(joinBytes(filtered));
  return joinBytes([
    Uint8Array.from(PNG_SIGNATURE),
    chunk('IHDR', ihdr),
    chunk('IDAT', compressed),
    chunk('IEND', new Uint8Array(0)),
  ]);
}
