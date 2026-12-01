/**
 * PNG 编解码核心：零依赖。deflate/inflate 由平台适配层注入
 * （Node 用 zlib，浏览器用 CompressionStream/DecompressionStream）。
 *
 * 支持：8-bit RGBA（color type 6）与 RGB（color type 2），非隔行。
 * 输出统一为 RGBA 栅格数据；编码时写入 color type 6。
 */

const PNG_SIGNATURE = [137, 80, 78, 71, 13, 10, 26, 10];

const crcTable = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes) {
  let crc = 0xffffffff;
  for (const b of bytes) crc = crcTable[(crc ^ b) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function adler32(bytes) {
  let a = 1;
  let b = 0;
  for (const byte of bytes) {
    a = (a + byte) % 65521;
    b = (b + a) % 65521;
  }
  return ((b << 16) | a) >>> 0;
}

function chunk(type, data) {
  const typeBytes = new TextEncoder().encode(type);
  const body = new Uint8Array(typeBytes.length + data.length);
  body.set(typeBytes, 0);
  body.set(data, typeBytes.length);
  // 块布局 = 长度(4) + 类型与数据 body + CRC(4)，共 8 + body.length 字节。
  const out = new Uint8Array(8 + body.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  out.set(body, 4);
  view.setUint32(4 + body.length, crc32(body));
  return out;
}

function u32Bytes(value) {
  const buf = new Uint8Array(4);
  new DataView(buf.buffer).setUint32(0, value);
  return buf;
}

/** 生成带 None 滤波字节的原始扫描线。 */
function buildRawScanlines(rgba, width, height) {
  const stride = width * 4;
  const raw = new Uint8Array((stride + 1) * height);
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * (stride + 1);
    raw[rowStart] = 0;
    raw.set(rgba.slice(y * stride, (y + 1) * stride), rowStart + 1);
  }
  return raw;
}

function ihdrChunk(width, height) {
  const ihdr = new Uint8Array(13);
  const iv = new DataView(ihdr.buffer);
  iv.setUint32(0, width);
  iv.setUint32(4, height);
  ihdr[8] = 8;   // bit depth
  ihdr[9] = 6;   // color type RGBA
  ihdr[10] = 0;  // compression
  ihdr[11] = 0;  // filter
  ihdr[12] = 0;  // interlace
  return chunk('IHDR', ihdr);
}

function physChunk(dpi) {
  const ppm = Math.round(dpi / 25.4 * 1000);
  const phys = new Uint8Array(9);
  const pv = new DataView(phys.buffer);
  pv.setUint32(0, ppm);
  pv.setUint32(4, ppm);
  phys[8] = 1; // meter
  return chunk('pHYs', phys);
}

function assembleChunks(parts) {
  const total = parts.reduce((sum, p) => sum + p.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

/**
 * 同步编码（Node 注入 zlib 的同步 deflate）。
 * @param {Uint8ClampedArray|Uint8Array} rgba 长度 width*height*4
 * @param {{deflate:(bytes:Uint8Array)=>Uint8Array, dpi?:number}} options
 */
export function encodePng(rgba, width, height, { deflate, dpi }) {
  if (typeof deflate !== 'function') throw new TypeError('encodePng 需要注入 deflate 函数');
  const raw = buildRawScanlines(rgba, width, height);
  const parts = [Uint8Array.from(PNG_SIGNATURE), ihdrChunk(width, height)];
  if (dpi) parts.push(physChunk(dpi));
  parts.push(chunk('IDAT', deflate(raw)));
  parts.push(chunk('IEND', new Uint8Array(0)));
  return assembleChunks(parts);
}

/**
 * 异步编码（浏览器注入基于 CompressionStream 的异步 deflate）。
 * 参数与 encodePng 相同，仅 deflate 返回 Promise。
 */
export async function encodePngAsync(rgba, width, height, { deflate, dpi }) {
  if (typeof deflate !== 'function') throw new TypeError('encodePngAsync 需要注入 deflate 函数');
  const raw = buildRawScanlines(rgba, width, height);
  const parts = [Uint8Array.from(PNG_SIGNATURE), ihdrChunk(width, height)];
  if (dpi) parts.push(physChunk(dpi));
  parts.push(chunk('IDAT', await deflate(raw)));
  parts.push(chunk('IEND', new Uint8Array(0)));
  return assembleChunks(parts);
}

/**
 * 解析 PNG 块结构（不解压），返回元数据与合并后的 IDAT 字节。
 */
function parsePngChunks(bytes) {
  for (let i = 0; i < PNG_SIGNATURE.length; i += 1) {
    if (bytes[i] !== PNG_SIGNATURE[i]) throw new Error('不是有效的 PNG 文件（签名不匹配）');
  }
  // 复制到独立缓冲，使 DataView 基址为 0，后续可用相对 bytes 的偏移直接读取，
  // 避免「视图 byteOffset + 读取 offset」双重偏移导致的错位。
  const bytesView = bytes.byteOffset === 0 && bytes.buffer.byteLength === bytes.byteLength
    ? bytes
    : new Uint8Array(bytes);
  const view = new DataView(bytesView.buffer, 0, bytesView.byteLength);
  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  let dpi = null;
  const idat = [];

  while (offset < bytesView.length) {
    const length = view.getUint32(offset);
    const type = String.fromCharCode(
      bytesView[offset + 4], bytesView[offset + 5], bytesView[offset + 6], bytesView[offset + 7],
    );
    const dataStart = offset + 8;
    const data = bytesView.subarray(dataStart, dataStart + length);
    const expectedCrc = view.getUint32(dataStart + length);
    if (crc32(bytesView.subarray(offset + 4, dataStart + length)) !== expectedCrc) {
      throw new Error(`PNG ${type} 块 CRC 校验失败`);
    }
    if (type === 'IHDR') {
      const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
      width = dv.getUint32(0);
      height = dv.getUint32(4);
      bitDepth = data[8];
      colorType = data[9];
      if (data[10] !== 0) throw new Error('不支持的压缩方式');
      if (data[11] > 1) throw new Error('不支持的 PNG 滤波方式');
      interlace = data[12];
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'pHYs') {
      const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
      if (data[8] === 1) dpi = dv.getUint32(0) * 25.4 / 1000;
    }
    offset = dataStart + length + 4;
  }

  if (interlace !== 0) throw new Error('不支持隔行扫描（Adam7）的 PNG');
  if (bitDepth !== 8) throw new Error(`仅支持 8-bit PNG，收到 bit depth ${bitDepth}`);
  if (![2, 6].includes(colorType)) throw new Error(`仅支持 RGB/RGBA PNG，收到 color type ${colorType}`);
  return { width, height, colorType, dpi, idat: concat(idat) };
}

/** 把解压后的扫描线还原为 RGBA。 */
function scanlinesToRgba(inflated, width, height, colorType) {
  const channels = colorType === 6 ? 4 : 3;
  const stride = width * channels;
  if (inflated.length !== (stride + 1) * height) {
    throw new Error('PNG 解压后尺寸与 IHDR 不符');
  }
  const rgba = new Uint8ClampedArray(width * height * 4);
  const prevRow = new Uint8Array(stride);
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * (stride + 1);
    const filter = inflated[rowStart];
    const row = inflated.subarray(rowStart + 1, rowStart + 1 + stride);
    const fixed = unfilter(filter, row, prevRow, channels);
    for (let x = 0; x < width; x += 1) {
      const si = x * channels;
      const di = (y * width + x) * 4;
      rgba[di] = fixed[si];
      rgba[di + 1] = fixed[si + 1];
      rgba[di + 2] = fixed[si + 2];
      rgba[di + 3] = channels === 4 ? fixed[si + 3] : 255;
    }
    prevRow.set(fixed);
  }
  return rgba;
}

/**
 * 同步解析 PNG（Node 注入 zlib 的同步 inflate）。
 * @param {Uint8Array} bytes
 * @param {{inflate:(bytes:Uint8Array)=>Uint8Array}} options
 * @returns {{width:number,height:number,data:Uint8ClampedArray,dpi:number|null}}
 */
export function decodePng(bytes, { inflate }) {
  if (typeof inflate !== 'function') throw new TypeError('decodePng 需要注入 inflate 函数');
  const meta = parsePngChunks(bytes);
  const inflated = inflate(meta.idat);
  return {
    width: meta.width, height: meta.height, dpi: meta.dpi,
    data: scanlinesToRgba(inflated, meta.width, meta.height, meta.colorType),
  };
}

/**
 * 异步解析 PNG（浏览器注入基于 DecompressionStream 的异步 inflate）。
 */
export async function decodePngAsync(bytes, { inflate }) {
  if (typeof inflate !== 'function') throw new TypeError('decodePngAsync 需要注入 inflate 函数');
  const meta = parsePngChunks(bytes);
  const inflated = await inflate(meta.idat);
  return {
    width: meta.width, height: meta.height, dpi: meta.dpi,
    data: scanlinesToRgba(inflated, meta.width, meta.height, meta.colorType),
  };
}

function concat(chunks) {
  const total = chunks.reduce((sum, c) => sum + c.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

function unfilter(filter, row, prevRow, channels) {
  const out = new Uint8Array(row.length);
  const paeth = (a, b, c) => {
    const p = a + b - c;
    const pa = Math.abs(p - a);
    const pb = Math.abs(p - b);
    const pc = Math.abs(p - c);
    if (pa <= pb && pa <= pc) return a;
    if (pb <= pc) return b;
    return c;
  };
  for (let i = 0; i < row.length; i += 1) {
    const a = i >= channels ? out[i - channels] : 0;
    const b = prevRow[i];
    const c = i >= channels ? prevRow[i - channels] : 0;
    switch (filter) {
      case 0: out[i] = row[i]; break;
      case 1: out[i] = (row[i] + a) & 0xff; break;
      case 2: out[i] = (row[i] + b) & 0xff; break;
      case 3: out[i] = (row[i] + ((a + b) >> 1)) & 0xff; break;
      case 4: out[i] = (row[i] + paeth(a, b, c)) & 0xff; break;
      default: throw new Error(`不支持的 PNG 滤波器 ${filter}`);
    }
  }
  return out;
}

export { adler32, crc32, u32Bytes };
