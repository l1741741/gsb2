/**
 * Node 平台适配：zlib 注入 PNG 编解码、文件读写。
 */
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { deflateSync, inflateSync } from 'node:zlib';
import { dirname } from 'node:path';
import { encodePng, decodePng } from './png.js';

const deflate = (bytes) => new Uint8Array(deflateSync(bytes));
const inflate = (bytes) => new Uint8Array(inflateSync(bytes));

export async function readPng(path) {
  const bytes = new Uint8Array(await readFile(path));
  return decodePng(bytes, { inflate });
}

export async function writePng(path, raster, dpi) {
  await mkdir(dirname(path), { recursive: true });
  const bytes = encodePng(raster.data, raster.width, raster.height, { deflate, dpi });
  await writeFile(path, bytes);
}

export async function writeBytes(path, bytes) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, bytes);
}

export { encodePng, decodePng };
