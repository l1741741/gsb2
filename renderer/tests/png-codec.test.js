import test from 'node:test';
import assert from 'node:assert/strict';
import { deflateSync } from 'node:zlib';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { encodePNG, decodePNG } from '../src/png-codec.js';

const here = dirname(fileURLToPath(import.meta.url));

function seededRandom(seed) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 4294967296;
  };
}

test('PNG 编解码往返保留 RGBA 像素（含透明与渐变）', () => {
  const width = 37;
  const height = 23;
  const data = new Uint8ClampedArray(width * height * 4);
  const rnd = seededRandom(42);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const i = (y * width + x) * 4;
      data[i] = Math.floor(rnd() * 256);
      data[i + 1] = Math.floor(rnd() * 256);
      data[i + 2] = Math.floor(rnd() * 256);
      data[i + 3] = (x + y) % 7 === 0 ? 0 : Math.floor(rnd() * 256);
    }
  }
  const png = encodePNG({ width, height, data });
  assert.ok(Buffer.isBuffer(png) || png instanceof Uint8Array);
  assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');

  const decoded = decodePNG(png);
  assert.equal(decoded.width, width);
  assert.equal(decoded.height, height);
  assert.deepEqual(Array.from(decoded.data), Array.from(data));
});

test('编码器产出标准 IHDR 结构与签名', () => {
  const png = encodePNG({ width: 4, height: 4, data: new Uint8ClampedArray(4 * 4 * 4).fill(255) });
  assert.equal(png.toString('ascii', 12, 16), 'IHDR');
  assert.equal(png.readUInt32BE(16), 4);
  assert.equal(png.readUInt32BE(20), 4);
  assert.equal(png[24], 8);  // bit depth
  assert.equal(png[25], 6);  // RGBA
  assert.ok(png.includes(Buffer.from('IEND', 'ascii')));
});

test('解码器拒绝非法签名与截断数据', () => {
  assert.throws(() => decodePNG(Buffer.from('not a png at all')), /签名/);
  const good = encodePNG({ width: 2, height: 2, data: new Uint8ClampedArray(16).fill(128) });
  assert.throws(() => decodePNG(good.subarray(0, good.length - 20)), /截断|CRC|IEND/);
});

test('解码手工构造的 1 位灰度 PNG（位打包展开）', () => {
  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = (c & 1) ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crcTable[n] = c >>> 0;
  }
  function crc32(buf) {
    let crc = 0xffffffff;
    for (const b of buf) crc = crcTable[(crc ^ b) & 0xff] ^ (crc >>> 8);
    return (crc ^ 0xffffffff) >>> 0;
  }
  function chunk(type, data) {
    const tb = Buffer.from(type, 'ascii');
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(Buffer.concat([tb, data])), 0);
    return Buffer.concat([len, tb, data, crc]);
  }
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(4, 0);
  ihdr.writeUInt32BE(1, 4);
  ihdr[8] = 1;
  ihdr[9] = 0; // 1-bit grayscale
  const raw = Buffer.from([0, 0b10100000]); // filter None + 4 采样 1/0/1/0
  const idat = deflateSync(raw);
  const png = Buffer.concat([sig, chunk('IHDR', ihdr), chunk('IDAT', idat), chunk('IEND', Buffer.alloc(0))]);
  const decoded = decodePNG(png);
  assert.deepEqual(Array.from(decoded.data), [
    255, 255, 255, 255,
    0, 0, 0, 255,
    255, 255, 255, 255,
    0, 0, 0, 255,
  ]);
});

// --- 真实滤波器回归：手工构造使用 Up/Paeth（且以上一原始行为上文）的 RGBA PNG ---
function crc32Buffer(buf) {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = (c & 1) ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  let crc = 0xffffffff;
  for (const b of buf) crc = table[(crc ^ b) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const tb = Buffer.from(type, 'ascii');
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32Buffer(Buffer.concat([tb, data])), 0);
  return Buffer.concat([len, tb, data, crc]);
}

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

test('解码器正确还原外部编码器常用的 Up/Paeth 滤波行（回归 copy 方向 bug）', () => {
  const W = 4, H = 3, bpp = 4, stride = W * bpp;
  // 三行确定性 RGBA 原始像素
  const rows = [
    Buffer.from([255, 255, 255, 255, 10, 20, 30, 255, 200, 100, 50, 255, 0, 0, 0, 255]),
    Buffer.from([240, 240, 240, 255, 12, 22, 32, 255, 210, 110, 60, 255, 5, 5, 5, 255]),
    Buffer.from([200, 210, 220, 255, 14, 24, 34, 255, 220, 120, 70, 255, 9, 9, 9, 255]),
  ];
  const filtered = [];
  // 第 0 行：None
  filtered.push(Buffer.concat([Buffer.from([0]), rows[0]]));
  // 第 1 行：Up（filter 2），以上一原始行为上文
  const up1 = Buffer.alloc(stride);
  for (let i = 0; i < stride; i += 1) up1[i] = (rows[1][i] - rows[0][i]) & 0xff;
  filtered.push(Buffer.concat([Buffer.from([2]), up1]));
  // 第 2 行：Paeth（filter 4），左/上/左上均取原始字节
  const paeth2 = Buffer.alloc(stride);
  for (let i = 0; i < stride; i += 1) {
    const a = i >= bpp ? rows[2][i - bpp] : 0;
    const b = rows[1][i];
    const c = i >= bpp ? rows[1][i - bpp] : 0;
    paeth2[i] = (rows[2][i] - paeth(a, b, c)) & 0xff;
  }
  filtered.push(Buffer.concat([Buffer.from([4]), paeth2]));

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(W, 0);
  ihdr.writeUInt32BE(H, 4);
  ihdr[8] = 8; ihdr[9] = 6;
  const png = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(Buffer.concat(filtered))),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
  const decoded = decodePNG(png);
  const expected = Buffer.concat(rows);
  assert.deepEqual(Array.from(decoded.data), Array.from(expected));
});

test('解码器兼容真实 CoreGraphics 输出的示例 PNG（若已生成 examples/realistic/page.png）', { skip: !existsSync(resolve(here, '../examples/realistic/page.png')) }, () => {
  const img = decodePNG(readFileSync(resolve(here, '../examples/realistic/page.png')));
  assert.equal(img.width, 1200);
  assert.equal(img.height, 1600);
  const px = (x, y) => {
    const i = (y * img.width + x) * 4;
    return [img.data[i], img.data[i + 1], img.data[i + 2], img.data[i + 3]];
  };
  assert.deepEqual(px(600, 230), [28, 77, 184, 255]);  // 深蓝 banner
  assert.deepEqual(px(850, 1110), [15, 120, 110, 255]); // 青绿块
  assert.deepEqual(px(485, 1420), [176, 56, 46, 255]);  // 馆藏章红
  assert.deepEqual(px(2, 2), [0, 0, 0, 0]);             // 圆角透明角
});
