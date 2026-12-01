// 零依赖 PNG 编解码（Node 侧用于 CLI / 样例生成 / 验收）。
// 浏览器侧导出走 Canvas API，不引用本模块（本模块依赖 node:zlib）。
// 编码：8-bit RGBA、filter 0、zlib deflate。
// 解码：8-bit 灰度 / RGB / 灰度+Alpha / RGBA，支持全部五种 PNG 滤波器；
//       不支持隔行扫描与位深 < 8（本工具自身产物均为 8-bit 非隔行）。
import zlib from 'node:zlib';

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

function crc32(bytes) {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i += 1) {
    crc = CRC_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function makeChunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const typeBytes = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBytes, data])), 0);
  return Buffer.concat([length, typeBytes, data, crc]);
}

/**
 * 把 { width, height, data(RGBA) } 编码为 PNG Buffer。
 */
export function encodePNG(image) {
  const { width, height, data } = image;
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
    throw new TypeError('encodePNG: width/height must be positive integers');
  }
  const expected = width * height * 4;
  if (!data || data.length < expected) {
    throw new TypeError('encodePNG: data must contain at least width*height*4 bytes');
  }
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // color type: RGBA
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace

  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * (stride + 1);
    raw[rowStart] = 0; // filter: None
    Buffer.from(data.buffer, data.byteOffset + y * stride, stride).copy(raw, rowStart + 1);
  }
  const idat = zlib.deflateSync(raw, { level: 6 });
  return Buffer.concat([
    signature,
    makeChunk('IHDR', ihdr),
    makeChunk('IDAT', idat),
    makeChunk('IEND', Buffer.alloc(0)),
  ]);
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

function unfilterRow(filter, current, previous, stride, bpp) {
  for (let i = 0; i < stride; i += 1) {
    const raw = current[i];
    const left = i >= bpp ? current[i - bpp] : 0;
    const up = previous[i];
    const upLeft = i >= bpp ? previous[i - bpp] : 0;
    let value;
    switch (filter) {
      case 0: value = raw; break;
      case 1: value = raw + left; break;
      case 2: value = raw + up; break;
      case 3: value = raw + Math.floor((left + up) / 2); break;
      case 4: value = raw + paethPredictor(left, up, upLeft); break;
      default: throw new Error(`PNG decoder: unsupported filter type ${filter}`);
    }
    current[i] = value & 0xff;
  }
}

/**
 * 解码 8-bit 非隔行 PNG，返回 { width, height, data: Uint8Array(RGBA) }。
 * 接受 Buffer / Uint8Array / ArrayBuffer。
 */
export function decodePNG(input) {
  const buffer = Buffer.isBuffer(input) ? input : Buffer.from(input.buffer ?? input, input.byteOffset ?? 0, input.byteLength ?? input.length);
  const signature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  for (let i = 0; i < 8; i += 1) {
    if (buffer[i] !== signature[i]) throw new Error('decodePNG: not a PNG file');
  }

  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  const idatChunks = [];

  while (offset + 8 <= buffer.length) {
    const length = buffer.readUInt32BE(offset);
    offset += 4;
    const type = buffer.toString('ascii', offset, offset + 4);
    offset += 4;
    const dataStart = offset;
    const data = buffer.subarray(dataStart, dataStart + length);
    offset += length + 4; // 跳过数据与 CRC
    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
      if (data[12] !== 0) throw new Error('decodePNG: interlaced PNG is not supported');
    } else if (type === 'IDAT') {
      idatChunks.push(data);
    } else if (type === 'IEND') {
      break;
    }
  }

  if (!width || !height) throw new Error('decodePNG: missing IHDR');
  if (bitDepth !== 8) throw new Error(`decodePNG: bit depth ${bitDepth} is not supported (only 8)`);
  const channelsByType = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
  const channels = channelsByType[colorType];
  if (!channels) throw new Error(`decodePNG: color type ${colorType} is not supported`);
  if (colorType === 3) throw new Error('decodePNG: palette PNG is not supported (convert to RGB/RGBA first)');

  const inflated = zlib.inflateSync(Buffer.concat(idatChunks));
  const stride = width * channels;
  const rgba = new Uint8Array(width * height * 4);
  const previous = Buffer.alloc(stride);
  const current = Buffer.alloc(stride);
  let pos = 0;

  for (let y = 0; y < height; y += 1) {
    const filter = inflated[pos++];
    inflated.copy(current, 0, pos, pos + stride);
    pos += stride;
    unfilterRow(filter, current, previous, stride, channels);

    const rowOffset = y * width * 4;
    for (let x = 0; x < width; x += 1) {
      const si = x * channels;
      const di = rowOffset + x * 4;
      if (colorType === 6) {
        rgba[di] = current[si];
        rgba[di + 1] = current[si + 1];
        rgba[di + 2] = current[si + 2];
        rgba[di + 3] = current[si + 3];
      } else if (colorType === 2) {
        rgba[di] = current[si];
        rgba[di + 1] = current[si + 1];
        rgba[di + 2] = current[si + 2];
        rgba[di + 3] = 255;
      } else if (colorType === 0) {
        rgba[di] = current[si];
        rgba[di + 1] = current[si];
        rgba[di + 2] = current[si];
        rgba[di + 3] = 255;
      } else { // colorType 4: gray + alpha
        rgba[di] = current[si];
        rgba[di + 1] = current[si];
        rgba[di + 2] = current[si];
        rgba[di + 3] = current[si + 1];
      }
    }
    current.copy(previous);
  }

  return { width, height, data: rgba };
}
