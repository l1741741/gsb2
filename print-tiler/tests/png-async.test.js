import test from 'node:test';
import assert from 'node:assert/strict';
import { promisify } from 'node:util';
import {
  deflate as zdeflate, inflate as zinflate, deflateSync, inflateSync,
} from 'node:zlib';
import { encodePngAsync, decodePngAsync, encodePng, decodePng } from '../src/png.js';
import { Raster } from '../src/raster.js';

const deflateP = promisify(zdeflate);
const inflateP = promisify(zinflate);
// 模拟浏览器的异步压缩/解压接口（CompressionStream 风格）。
const asyncDeflate = async (b) => new Uint8Array(await deflateP(Buffer.from(b)));
const asyncInflate = async (b) => new Uint8Array(await inflateP(Buffer.from(b)));
const syncDeflate = (b) => new Uint8Array(deflateSync(b));
const syncInflate = (b) => new Uint8Array(inflateSync(b));

test('异步编码/解码往返保持像素（浏览器通道）', async () => {
  const raster = new Raster(29, 13, '#ffffff');
  raster.fillRect(3, 2, 12, 5, '#2a6f97');
  raster.line(0, 12, 28, 0, '#c8102e', 1);

  const bytes = await encodePngAsync(raster.data, 29, 13, { deflate: asyncDeflate, dpi: 200 });
  const decoded = await decodePngAsync(bytes, { inflate: asyncInflate });
  assert.equal(decoded.width, 29);
  assert.equal(decoded.height, 13);
  assert.ok(Math.abs(decoded.dpi - 200) < 1.5);
  for (let i = 0; i < raster.data.length; i += 1) {
    assert.equal(decoded.data[i], raster.data[i]);
  }
});

test('同步与异步通道解码出相同像素', async () => {
  const raster = new Raster(11, 7, '#f0f0f0');
  raster.fillRect(0, 0, 5, 3, '#112233');
  const syncBytes = encodePng(raster.data, 11, 7, { deflate: syncDeflate });
  const asyncBytes = await encodePngAsync(raster.data, 11, 7, { deflate: asyncDeflate });
  const a = await decodePngAsync(asyncBytes, { inflate: asyncInflate });
  const b = decodePng(syncBytes, { inflate: syncInflate });
  assert.deepEqual(a.data, b.data);
});
