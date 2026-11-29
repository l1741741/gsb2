import test from 'node:test';
import assert from 'node:assert/strict';
import { crc32, decodePng, encodePng } from '../src/png-codec.js';
import { deflate, inflate } from '../src/node-zlib.js';
import { buildPng } from './chunk-helper.js';

function makeRgba(width, height, pixelFn) {
  const rgba = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const p = (y * width + x) * 4;
      const [r, g, b, a] = pixelFn(x, y);
      rgba[p] = r; rgba[p + 1] = g; rgba[p + 2] = b; rgba[p + 3] = a;
    }
  }
  return rgba;
}

function ihdr(width, height, colorType, interlace = 0) {
  const data = new Uint8Array(13);
  const view = new DataView(data.buffer);
  view.setUint32(0, width);
  view.setUint32(4, height);
  data[8] = 8; // 8 位色深
  data[9] = colorType;
  data[12] = interlace;
  return data;
}

test('RGBA 图像编码后解码可逐字节还原（含透明格）', async () => {
  const width = 7;
  const height = 5;
  const rgba = makeRgba(width, height, (x, y) => [
    (x * 37) & 255,
    (y * 91 + 12) & 255,
    (x * 17 + y * 53) & 255,
    (x + y) % 4 === 0 ? 0 : 255,
  ]);
  const bytes = await encodePng({ width, height, rgba }, deflate);
  const decoded = await decodePng(bytes, inflate);
  assert.equal(decoded.width, width);
  assert.equal(decoded.height, height);
  assert.deepEqual(Array.from(decoded.rgba), Array.from(rgba));
});

test('解码灰度与灰度+Alpha PNG 时正确补齐 RGBA', async () => {
  const width = 2;
  const height = 1;

  const grayPng = buildPng(ihdr(width, height, 0), await deflate(new Uint8Array([0, 10, 200])));
  const decoded = await decodePng(grayPng, inflate);
  assert.deepEqual(Array.from(decoded.rgba), [10, 10, 10, 255, 200, 200, 200, 255]);

  const gaPng = buildPng(ihdr(width, height, 4), await deflate(new Uint8Array([0, 40, 255, 80, 0])));
  const decodedGA = await decodePng(gaPng, inflate);
  assert.deepEqual(
    Array.from(decodedGA.rgba),
    [40, 40, 40, 255, 80, 80, 80, 0],
  );
});

test('解码 RGB PNG 时补齐不透明 Alpha', async () => {
  const rgbPng = buildPng(
    ihdr(1, 1, 2),
    await deflate(new Uint8Array([0, 12, 34, 56])),
  );
  const decoded = await decodePng(rgbPng, inflate);
  assert.deepEqual(Array.from(decoded.rgba), [12, 34, 56, 255]);
});

test('CRC-32 与 PNG 标准校验值一致（"123456789" -> 0xcbf43926）', () => {
  const bytes = new TextEncoder().encode('123456789');
  assert.equal(crc32(bytes), 0xcbf43926);
});

test('损坏的 CRC 与错误签名被拒绝', async () => {
  const bytes = await encodePng({
    width: 2, height: 2,
    rgba: new Uint8ClampedArray(16).fill(128),
  }, deflate);
  const corrupted = bytes.slice();
  corrupted[30] ^= 0xff;
  await assert.rejects(() => decodePng(corrupted, inflate), /CRC/);

  const badSignature = bytes.slice();
  badSignature[1] = 0;
  await assert.rejects(() => decodePng(badSignature, inflate), /签名/);
});

test('拒绝 16 位色深与隔行 PNG', async () => {
  const idat = await deflate(new Uint8Array([0, 0, 0]));
  const deepIhdr = ihdr(1, 1, 0);
  deepIhdr[8] = 16;
  await assert.rejects(() => decodePng(buildPng(deepIhdr, idat), inflate), /8 位/);

  await assert.rejects(
    () => decodePng(buildPng(ihdr(1, 1, 0, 1), idat), inflate),
    /隔行/,
  );
});

test('编码时校验 RGBA 缓冲长度', async () => {
  await assert.rejects(
    () => encodePng({ width: 2, height: 2, rgba: new Uint8ClampedArray(7) }, deflate),
    /不匹配/,
  );
});
