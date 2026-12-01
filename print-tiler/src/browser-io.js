/**
 * 浏览器平台适配：用 CompressionStream/DecompressionStream 实现
 * PNG 的 deflate/inflate，全部本地完成，不上传任何数据。
 *
 * Web 的压缩流是异步的，因此浏览器走 png.js 提供的异步入口
 * encodePngAsync / decodePngAsync；Node 端仍用 zlib 的同步版本。
 */
import { encodePngAsync, decodePngAsync } from './png.js';

/** 读取用户选择的 PNG 文件为 RGBA。 */
export async function readPngFile(file) {
  const bytes = new Uint8Array(await file.arrayBuffer());
  return decodePngAsync(bytes, {
    inflate: async (chunk) => {
      const stream = new DecompressionStream('deflate');
      const writer = stream.writable.getWriter();
      writer.write(chunk);
      writer.close();
      return new Uint8Array(await new Response(stream.readable).arrayBuffer());
    },
  });
}

/** 栅格编码为可下载的 PNG Blob。 */
export async function rasterToBlob(raster, dpi) {
  const bytes = await encodePngAsync(raster.data, raster.width, raster.height, {
    deflate: async (raw) => {
      const stream = new CompressionStream('deflate');
      const writer = stream.writable.getWriter();
      writer.write(raw);
      writer.close();
      return new Uint8Array(await new Response(stream.readable).arrayBuffer());
    },
    dpi,
  });
  return new Blob([bytes], { type: 'image/png' });
}
