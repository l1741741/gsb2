// Node 端的 zlib 适配：把 node:zlib 的回调/Buffer 接口包成编解码器需要的
// Uint8Array 异步函数。浏览器端不使用本模块（demo 用 CompressionStream）。
import { deflate as zlibDeflate, inflate as zlibInflate } from 'node:zlib';
import { promisify } from 'node:util';

const deflateAsync = promisify(zlibDeflate);
const inflateAsync = promisify(zlibInflate);

// 始终返回 byteOffset=0 的独立 Uint8Array，避免上层按相对索引写数据时错位。
export async function deflate(bytes) {
  const result = await deflateAsync(Buffer.from(bytes));
  return new Uint8Array(result);
}

export async function inflate(bytes) {
  const result = await inflateAsync(Buffer.from(bytes));
  return new Uint8Array(result);
}
