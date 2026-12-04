#!/usr/bin/env node
/*!
 * 无头视觉预览生成器：用 lib/core.js 的真实管线把内置样例渲染成 PNG，
 * 供无浏览器环境检查 warp / 权重 / 合成 / 未覆盖标记。
 *
 * 用法：node scripts/render-preview.cjs [输出目录]
 * 默认输出到 ./preview-out
 */
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const C = require('../lib/core.js');

// ---- 极简 PNG 编码（RGBA 8bit）----
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}
function encodePng(width, height, rgba) {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;   // bit depth
  ihdr[9] = 6;   // color type RGBA
  ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  const src = Buffer.from(rgba);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0; // filter none
    src.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }
  const idat = zlib.deflateSync(raw, { level: 6 });
  return Buffer.concat([
    sig,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}
function writePng(file, buf) {
  fs.writeFileSync(file, encodePng(buf.width, buf.height, buf.data));
  console.log('wrote', path.relative(process.cwd(), file), `${buf.width}x${buf.height}`);
}

// ---- 渲染 ----
const outDir = process.argv[2] || path.join(__dirname, '..', 'preview-out');
fs.mkdirSync(outDir, { recursive: true });

const calib = C.cloneCalibration(C.SAMPLE_CALIBRATION);
const mural = C.createSampleMural();
const images = calib.projectors.map((p) => ({
  pid: p.id,
  image: C.renderProjectorImage(mural, calib, p.id), // 原生分辨率 = 导出源
}));

const r = calib.artwork.rectMm;
const W = 1600;
const H = Math.round((W * r.h) / r.w);

writePng(path.join(outDir, 'wall-dual-marked.png'),
  C.compositeWall(calib, r, W, H, images, { markUncovered: true }));
writePng(path.join(outDir, 'wall-dual-clean.png'),
  C.compositeWall(calib, r, W, H, images, { markUncovered: false }));
writePng(path.join(outDir, 'wall-A-only.png'),
  C.compositeWall(calib, r, W, H, images, { activeIds: ['A'], markUncovered: true }));
writePng(path.join(outDir, 'wall-B-only.png'),
  C.compositeWall(calib, r, W, H, images, { activeIds: ['B'], markUncovered: true }));

// 权重 Alpha 灰度图（投影机原生像素域）
for (const e of images) {
  const g = C.createBuffer(e.image.width, e.image.height);
  for (let i = 0; i < e.image.data.length; i += 4) {
    const v = e.image.data[i + 3];
    g.data[i] = v; g.data[i + 1] = v; g.data[i + 2] = v; g.data[i + 3] = 255;
  }
  writePng(path.join(outDir, `weight-${e.pid}.png`), g);

  // 该机实际贡献（RGB×α 压到深墙底上），即它在合成中的分项
  const contrib = C.createBuffer(e.image.width, e.image.height);
  for (let i = 0; i < e.image.data.length; i += 4) {
    const w = e.image.data[i + 3] / 255;
    contrib.data[i] = Math.round(e.image.data[i] * w + 20 * (1 - w));
    contrib.data[i + 1] = Math.round(e.image.data[i + 1] * w + 24 * (1 - w));
    contrib.data[i + 2] = Math.round(e.image.data[i + 2] * w + 32 * (1 - w));
    contrib.data[i + 3] = 255;
  }
  writePng(path.join(outDir, `contribution-${e.pid}.png`), contrib);
}

// 平灰 128 的双机合成（验证无增亮）
const flat = C.createFlatGrayMural(128);
const flatImgs = calib.projectors.map((p) => ({ pid: p.id, image: C.renderProjectorImage(flat, calib, p.id) }));
writePng(path.join(outDir, 'wall-flat128-dual.png'),
  C.compositeWall(calib, r, W, H, flatImgs, { markUncovered: false }));

console.log('done →', outDir);
