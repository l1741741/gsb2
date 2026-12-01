import test from 'node:test';
import assert from 'node:assert/strict';
import { encodePNG, decodePNG } from '../src/png.js';
import { createImage } from '../src/image.js';

function patternImage(width, height) {
  const image = createImage(width, height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      image.data[i] = (x * 7 + y * 13) & 0xff;
      image.data[i + 1] = (x * 3 + y * 11) & 0xff;
      image.data[i + 2] = ((x ^ y) * 5) & 0xff;
      image.data[i + 3] = 255;
    }
  }
  return image;
}

test('PNG 编码后可无损解码 RGBA 小图', () => {
  const image = patternImage(4, 3);
  const png = encodePNG(image);
  assert.ok(Buffer.isBuffer(png) || png instanceof Uint8Array);
  assert.equal(png.subarray(0, 8).toString('latin1'), '\x89PNG\r\n\x1a\n');
  const decoded = decodePNG(png);
  assert.equal(decoded.width, 4);
  assert.equal(decoded.height, 3);
  assert.deepEqual(Array.from(decoded.data), Array.from(image.data));
});

test('PNG 往返在较大图案上保持像素一致（含 zlib 滤波路径）', () => {
  const image = patternImage(37, 21);
  const decoded = decodePNG(encodePNG(image));
  assert.equal(decoded.width, 37);
  assert.equal(decoded.height, 21);
  assert.deepEqual(Array.from(decoded.data), Array.from(image.data));
});

test('解码器拒绝非 PNG 数据', () => {
  assert.throws(() => decodePNG(Buffer.from('not a png file at all')), /PNG/);
});

test('编码器拒绝非法尺寸', () => {
  assert.throws(() => encodePNG({ width: 0, height: 4, data: new Uint8Array(0) }), /positive integers/);
});
