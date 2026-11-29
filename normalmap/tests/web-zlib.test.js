import test from 'node:test';
import assert from 'node:assert/strict';
import { deflate as webDeflate, inflate as webInflate } from '../demo/web-zlib.js';
import { deflate as nodeDeflate, inflate as nodeInflate } from '../src/node-zlib.js';
import { encodePng, decodePng } from '../src/png-codec.js';

test('Web Streams 适配的 deflate 能被 Node zlib 解压且字节一致', async () => {
  const payload = new Uint8Array(200);
  for (let i = 0; i < payload.length; i += 1) payload[i] = (i * 31 + 7) & 255;
  const webCompressed = await webDeflate(payload);
  // zlib 头两字节固定。
  assert.equal(webCompressed[0], 0x78);
  assert.equal(webCompressed[1], 0x9c);
  const decodedByNode = await nodeInflate(webCompressed);
  assert.deepEqual(Array.from(decodedByNode), Array.from(payload));

  // 反向：Node 压的流 Web 适配器能解。
  const nodeCompressed = await nodeDeflate(payload);
  const decodedByWeb = await webInflate(nodeCompressed);
  assert.deepEqual(Array.from(decodedByWeb), Array.from(payload));
});

test('用浏览器适配器完成 PNG 编码并由标准解码器读回', async () => {
  const rgba = new Uint8ClampedArray(4 * 3 * 4);
  for (let i = 0; i < 4 * 3; i += 1) {
    rgba[i * 4] = (i * 40) & 255;
    rgba[i * 4 + 1] = (i * 17) & 255;
    rgba[i * 4 + 2] = 200;
    rgba[i * 4 + 3] = i % 3 === 0 ? 0 : 255;
  }
  const png = await encodePng({ width: 4, height: 3, rgba }, webDeflate);
  // 用 Node 侧解码器（标准 zlib）读回，证明 Web 流封装的是合法 zlib 流。
  const decoded = await decodePng(png, nodeInflate);
  assert.deepEqual(Array.from(decoded.rgba), Array.from(rgba));

  // 再用 Web 适配器解码自己的产物。
  const decodedByWeb = await decodePng(png, webInflate);
  assert.deepEqual(Array.from(decodedByWeb.rgba), Array.from(rgba));
});

test('Adler-32 校验尾正确（与 zlib 规范的已知向量一致）', async () => {
  // "Wikipedia" 的 Adler-32 为 0x11e60398。
  const bytes = new TextEncoder().encode('Wikipedia');
  const compressed = await webDeflate(bytes);
  const view = new DataView(compressed.buffer, compressed.byteOffset);
  assert.equal(view.getUint32(compressed.length - 4), 0x11e60398);
});
