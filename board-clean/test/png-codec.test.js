import test from 'node:test';
import assert from 'node:assert/strict';
import { encodePNG, decodePNG } from '../src/io/png.js';

function makeImage(width, height, channels, seed = 1) {
  const data = new Uint8Array(width * height * channels);
  let x = seed >>> 0;
  const rnd = () => {
    x = (Math.imul(x, 1664525) + 1013904223) >>> 0;
    return x / 4294967296;
  };
  for (let i = 0; i < data.length; i += 1) data[i] = Math.floor(rnd() * 256);
  return { width, height, channels, data };
}

for (const channels of [1, 3, 4]) {
  for (const filter of ['adaptive', 0, 1, 2, 3, 4]) {
    test(`PNG 往返无损 channels=${channels} filter=${filter}（含奇数尺寸）`, () => {
      const img = makeImage(13, 7, channels, channels * 31 + (typeof filter === 'number' ? filter : 9));
      const png = encodePNG(img, { filter });
      assert.ok(Buffer.isBuffer(png) && png.length > 8);
      assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
      const dec = decodePNG(png);
      assert.equal(dec.width, 13);
      assert.equal(dec.height, 7);
      assert.equal(dec.channels, channels);
      assert.equal(dec.data.length, img.data.length);
      for (let i = 0; i < img.data.length; i += 1) {
        assert.equal(dec.data[i], img.data[i], `像素 ${i} 不一致`);
      }
    });
  }
}

test('解码非法 PNG 签名给出明确错误', () => {
  assert.throws(() => decodePNG(Buffer.from([1, 2, 3, 4, 5, 6, 7, 8, 9])), /PNG/);
});

test('编码拒绝不支持的通道数', () => {
  assert.throws(() => encodePNG(makeImage(4, 4, 2)), /channels/);
});

test('灰度 PNG（color type 0）可被解码为单通道', () => {
  const gray = makeImage(16, 12, 1, 7);
  const dec = decodePNG(encodePNG(gray, { filter: 'adaptive' }));
  assert.equal(dec.channels, 1);
  assert.deepEqual(Array.from(dec.data), Array.from(gray.data));
});
