// 零依赖 PNG 编解码：仅依赖 node:zlib。
// 支持的输入：8-bit、非隔行（interlace method 0），色彩类型 0/2/3/6（含 tRNS、PLTE）。
// 输出：8-bit RGBA（色彩类型 6），逐行自适应选择 0-4 号滤波器。
// 16-bit、位深 1/2/4、Adam7 隔行图会被明确拒绝（工具的数学按 8-bit/通道量化设计）。
import zlib from 'node:zlib';

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

// ---------------------------------------------------------------- CRC / Adler
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

// ------------------------------------------------------------- chunk 读写
function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const out = Buffer.concat([len, typeBuf, data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([out, crc]);
}

function* readChunks(buf) {
  if (buf.length < 8 || !buf.subarray(0, 8).equals(PNG_SIGNATURE)) {
    throw new Error('不是合法 PNG：文件头签名不匹配');
  }
  let p = 8;
  while (p + 8 <= buf.length) {
    const length = buf.readUInt32BE(p);
    const type = buf.toString('ascii', p + 4, p + 8);
    if (p + 12 + length > buf.length) throw new Error('PNG chunk 长度越界');
    yield { type, data: buf.subarray(p + 8, p + 8 + length) };
    p += 12 + length;
    if (type === 'IEND') break;
  }
}

// ----------------------------------------------------------------- Paeth
function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

// ----------------------------------------------------------------- 解码
/**
 * 解码 PNG。
 * @returns {{width:number,height:number,channels:number,data:Uint8Array,
 *            colorType:number, gammaAssumed:string}}
 *   data 为紧密排列的像素数据；返回时统一展开为 RGBA（channels=4）。
 *   gammaAssumed 记录文件声明：'sRGB' | 'gAMA' | 'unspecified'。
 */
export function decodePng(buf) {
  let width = 0, height = 0, bitDepth = 0, colorType = -1, interlace = 0;
  const idat = [];
  let palette = null;
  let trns = null;
  let gammaAssumed = 'unspecified';

  for (const c of readChunks(buf)) {
    switch (c.type) {
      case 'IHDR':
        width = c.data.readUInt32BE(0);
        height = c.data.readUInt32BE(4);
        bitDepth = c.data[8];
        colorType = c.data[9];
        interlace = c.data[12];
        break;
      case 'PLTE':
        palette = c.data;
        break;
      case 'tRNS':
        trns = c.data;
        break;
      case 'IDAT':
        idat.push(c.data);
        break;
      case 'sRGB':
        gammaAssumed = 'sRGB';
        break;
      case 'gAMA':
        if (gammaAssumed === 'unspecified') gammaAssumed = 'gAMA';
        break;
      default:
        break;
    }
  }

  if (interlace !== 0) {
    throw new Error('不支持 Adam7 隔行 PNG（interlace=1），请先在图像软件中转为非隔行');
  }
  if (bitDepth !== 8) {
    throw new Error(`仅支持 8-bit/通道 PNG，收到 bitDepth=${bitDepth}（16-bit 请先压到 8-bit）`);
  }
  const channelCount = { 0: 1, 2: 3, 3: 1, 6: 4 }[colorType];
  if (!channelCount) throw new Error(`不支持的 PNG 色彩类型 colorType=${colorType}`);
  if (colorType === 3 && !palette) throw new Error('索引色 PNG 缺少 PLTE 调色板');

  const raw = zlib.inflateSync(Buffer.concat(idat));
  const bpp = channelCount; // 8-bit 时每像素字节数 = 通道数
  const stride = width * bpp;
  const filtered = Buffer.alloc(height * stride);

  let pos = 0;
  for (let y = 0; y < height; y++) {
    const filterType = raw[pos++];
    const rowStart = y * stride;
    const prevStart = rowStart - stride;
    for (let x = 0; x < stride; x++) {
      const rawByte = raw[pos++];
      const a = x >= bpp ? filtered[rowStart + x - bpp] : 0;
      const b = y > 0 ? filtered[prevStart + x] : 0;
      const cc = y > 0 && x >= bpp ? filtered[prevStart + x - bpp] : 0;
      let v;
      switch (filterType) {
        case 0: v = rawByte; break;
        case 1: v = rawByte + a; break;
        case 2: v = rawByte + b; break;
        case 3: v = rawByte + ((a + b) >> 1); break;
        case 4: v = rawByte + paeth(a, b, cc); break;
        default: throw new Error(`PNG 出现非法滤波器类型 ${filterType}`);
      }
      filtered[rowStart + x] = v & 0xff;
    }
  }

  // 统一展开为 RGBA8
  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    let r, g, b, a = 255;
    if (colorType === 6) {
      r = filtered[i * 4]; g = filtered[i * 4 + 1]; b = filtered[i * 4 + 2]; a = filtered[i * 4 + 3];
    } else if (colorType === 2) {
      r = filtered[i * 3]; g = filtered[i * 3 + 1]; b = filtered[i * 3 + 2];
    } else if (colorType === 0) {
      r = g = b = filtered[i];
      if (trns && trns.length >= 2) {
        const gv = trns.readUInt16BE(0) >> 8; // 8-bit 图像 tRNS 灰度只有高字节有效
        if (gv === filtered[i]) a = 0;
      }
    } else { // colorType === 3
      const idx = filtered[i];
      r = palette[idx * 3]; g = palette[idx * 3 + 1]; b = palette[idx * 3 + 2];
      if (trns && idx < trns.length) a = trns[idx];
    }
    rgba[i * 4] = r; rgba[i * 4 + 1] = g; rgba[i * 4 + 2] = b; rgba[i * 4 + 3] = a;
  }

  return { width, height, channels: 4, data: rgba, colorType, gammaAssumed };
}

// ----------------------------------------------------------------- 编码
function applyFilter(type, row, prev, bpp, out, outPos) {
  for (let x = 0; x < row.length; x++) {
    const a = x >= bpp ? row[x - bpp] : 0;
    const b = prev ? prev[x] : 0;
    const c = prev && x >= bpp ? prev[x - bpp] : 0;
    let v;
    switch (type) {
      case 0: v = row[x]; break;
      case 1: v = row[x] - a; break;
      case 2: v = row[x] - b; break;
      case 3: v = row[x] - ((a + b) >> 1); break;
      case 4: v = row[x] - paeth(a, b, c); break;
    }
    out[outPos + x] = v & 0xff;
  }
}

/**
 * 编码 RGBA8 为 PNG（色彩类型 6，非隔行）。
 * @param {Uint8Array} rgba 宽高*4 紧密排列
 * @param {object} [opts]
 * @param {boolean} [opts.tagSrgb=true] 是否写入 sRGB/gAMA/cHRM 标记块
 */
export function encodePng(rgba, width, height, opts = {}) {
  if (rgba.length !== width * height * 4) throw new Error('encodePng: 像素数据尺寸不匹配');
  const bpp = 4;
  const stride = width * 4;
  const filtered = Buffer.alloc(height * (stride + 1));
  const tmp = Buffer.alloc(stride);

  for (let y = 0; y < height; y++) {
    const row = Buffer.from(rgba.buffer, rgba.byteOffset + y * stride, stride);
    const prev = y > 0 ? Buffer.from(rgba.buffer, rgba.byteOffset + (y - 1) * stride, stride) : null;
    // 逐行选绝对误差和最小的滤波器
    let bestType = 0, bestCost = Infinity;
    for (let type = 0; type <= 4; type++) {
      applyFilter(type, row, prev, bpp, tmp, 0);
      let cost = 0;
      for (let x = 0; x < stride; x++) {
        const v = tmp[x];
        cost += v <= 127 ? v : 256 - v; // |int8|
      }
      if (cost < bestCost) { bestCost = cost; bestType = type; }
    }
    const fPos = y * (stride + 1);
    filtered[fPos] = bestType;
    applyFilter(bestType, row, prev, bpp, filtered, fPos + 1);
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;   // bit depth
  ihdr[9] = 6;   // color type RGBA
  ihdr[10] = 0;  // compression
  ihdr[11] = 0;  // filter
  ihdr[12] = 0;  // no interlace

  const parts = [PNG_SIGNATURE, chunk('IHDR', ihdr)];
  if (opts.tagSrgb !== false) {
    parts.push(chunk('sRGB', Buffer.from([0]))); // 0 = perceptual rendering intent
    const gama = Buffer.alloc(4);
    gama.writeUInt32BE(Math.round(45455), 0); // gamma 1/2.2 风格的 sRGB 声明
    parts.push(chunk('gAMA', gama));
  }
  parts.push(chunk('IDAT', zlib.deflateSync(filtered, { level: 9 })));
  parts.push(chunk('IEND', Buffer.alloc(0)));
  return Buffer.concat(parts);
}
