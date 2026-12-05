/*!
 * AlphaCodec —— 零依赖 PNG 编码与 ZIP(STORE) 打包/读回。
 *
 * PNG 用“zlib stored deflate 块”手写合法流（不依赖 CompressionStream/zlib），
 * 浏览器与 Node 均可同步运行；编码出的 PNG 能被 Chrome 与 Node zlib 正常解码。
 * ZIP 仅写 method=0(STORE)，本工具的导出物也只由本读取器解析（含 CRC 校验）。
 * 浏览器全局 AlphaCodec；Node require('../js/codec.js')。
 */
(function (root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (root) root.AlphaCodec = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  // ---------- CRC32 ----------
  const CRC_TABLE = (() => {
    const t = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      t[n] = c >>> 0;
    }
    return t;
  })();

  function crc32(bytes) {
    let c = 0xffffffff;
    for (let i = 0; i < bytes.length; i++) {
      c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
    }
    return (c ^ 0xffffffff) >>> 0;
  }

  function concatBytes(parts) {
    let len = 0;
    for (const p of parts) len += p.length;
    const out = new Uint8Array(len);
    let off = 0;
    for (const p of parts) {
      out.set(p, off);
      off += p.length;
    }
    return out;
  }

  function u16be(n) {
    const b = new Uint8Array(2);
    new DataView(b.buffer).setUint16(0, n >>> 0);
    return b;
  }
  function u32be(n) {
    const b = new Uint8Array(4);
    new DataView(b.buffer).setUint32(0, n >>> 0);
    return b;
  }
  function u16le(n) {
    const b = new Uint8Array(2);
    new DataView(b.buffer).setUint16(0, n >>> 0, true);
    return b;
  }
  function u32le(n) {
    const b = new Uint8Array(4);
    new DataView(b.buffer).setUint32(0, n >>> 0, true);
    return b;
  }

  const textEncoder = new TextEncoder();
  const textDecoder = new TextDecoder();

  // ---------- PNG ----------
  const PNG_SIG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

  function pngChunk(type, data) {
    const typeBytes = textEncoder.encode(type);
    const crc = crc32(concatBytes([typeBytes, data]));
    return concatBytes([u32be(data.length), typeBytes, data, u32be(crc)]);
  }

  /** 用 zlib stored 块封装原始扫描线数据（无压缩，合法 zlib 流）。 */
  function zlibStored(raw) {
    const parts = [new Uint8Array([0x78, 0x01])]; // zlib 头：默认压缩级、无字典
    let offset = 0;
    while (offset < raw.length) {
      const len = Math.min(65535, raw.length - offset);
      const final = offset + len >= raw.length;
      const header = new Uint8Array(5);
      header[0] = final ? 0x01 : 0x00; // BFINAL + BTYPE=00(stored)
      header[1] = len & 0xff;
      header[2] = (len >>> 8) & 0xff;
      const nlen = (~len) & 0xffff;
      header[3] = nlen & 0xff;
      header[4] = (nlen >>> 8) & 0xff;
      parts.push(header, raw.subarray(offset, offset + len));
      offset += len;
    }
    // Adler-32
    let a = 1;
    let b = 0;
    const MOD = 65521;
    for (let i = 0; i < raw.length; i++) {
      a = (a + raw[i]) % MOD;
      b = (b + a) % MOD;
    }
    parts.push(new Uint8Array([(b >>> 8) & 0xff, b & 0xff, (a >>> 8) & 0xff, a & 0xff]));
    return concatBytes(parts);
  }

  /** 把 {width,height,data(RGBA)} 编码为 8bit RGBA PNG（Uint8Array）。 */
  function encodePNG(img) {
    const w = img.width;
    const h = img.height;
    const src = img.data;
    const stride = w * 4;
    const raw = new Uint8Array(h * (stride + 1));
    for (let y = 0; y < h; y++) {
      const rowStart = y * (stride + 1);
      raw[rowStart] = 0; // filter type 0 (None)
      raw.set(src.subarray(y * stride, y * stride + stride), rowStart + 1);
    }
    const ihdr = new Uint8Array(13);
    const dv = new DataView(ihdr.buffer);
    dv.setUint32(0, w >>> 0);
    dv.setUint32(4, h >>> 0);
    ihdr[8] = 8; // bit depth
    ihdr[9] = 6; // color type RGBA
    ihdr[10] = 0; // compression
    ihdr[11] = 0; // filter
    ihdr[12] = 0; // interlace
    return concatBytes([
      PNG_SIG,
      pngChunk('IHDR', ihdr),
      pngChunk('IDAT', zlibStored(raw)),
      pngChunk('IEND', new Uint8Array(0))
    ]);
  }

  // ---------- ZIP (STORE) ----------
  function dosDateTime(date) {
    const d = date instanceof Date ? date : new Date();
    const dosDate = ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
    const dosTime = (d.getHours() << 11) | (d.getMinutes() << 5) | (Math.floor(d.getSeconds() / 2));
    return { dosTime: dosTime & 0xffff, dosDate: dosDate & 0xffff };
  }

  /**
   * 打包 ZIP。files: [{name:string, bytes:Uint8Array}]。
   * opts.date 可注入固定时间（测试用）。
   */
  function createZip(files, opts) {
    opts = opts || {};
    const dt = dosDateTime(opts.date || new Date());
    const localParts = [];
    const centralParts = [];
    let offset = 0;

    for (const file of files) {
      const nameBytes = textEncoder.encode(file.name);
      const bytes = file.bytes instanceof Uint8Array ? file.bytes : new Uint8Array(file.bytes);
      const crc = crc32(bytes);
      const size = bytes.length;

      const local = new Uint8Array(30);
      const lv = new DataView(local.buffer);
      lv.setUint32(0, 0x04034b50, true); // local file header signature
      lv.setUint16(4, 20, true); // version needed
      lv.setUint16(6, 0, true); // flags
      lv.setUint16(8, 0, true); // method = store
      lv.setUint16(10, dt.dosTime, true);
      lv.setUint16(12, dt.dosDate, true);
      lv.setUint32(14, crc, true);
      lv.setUint32(18, size, true); // compressed size
      lv.setUint32(22, size, true); // uncompressed size
      lv.setUint16(26, nameBytes.length, true);
      lv.setUint16(28, 0, true); // extra len
      localParts.push(local, nameBytes, bytes);

      const central = new Uint8Array(46);
      const cv = new DataView(central.buffer);
      cv.setUint32(0, 0x02014b50, true); // central directory signature
      cv.setUint16(4, 20, true); // version made by
      cv.setUint16(6, 20, true); // version needed
      cv.setUint16(8, 0, true); // flags
      cv.setUint16(10, 0, true); // method store
      cv.setUint16(12, dt.dosTime, true);
      cv.setUint16(14, dt.dosDate, true);
      cv.setUint32(16, crc, true);
      cv.setUint32(20, size, true);
      cv.setUint32(24, size, true);
      cv.setUint16(28, nameBytes.length, true);
      cv.setUint16(30, 0, true); // extra
      cv.setUint16(32, 0, true); // comment
      cv.setUint16(34, 0, true); // disk number
      cv.setUint16(36, 0, true); // internal attrs
      cv.setUint32(38, 0, true); // external attrs
      cv.setUint32(42, offset, true); // local header offset
      centralParts.push(central, nameBytes);

      offset += 30 + nameBytes.length + size;
    }

    const centralDir = concatBytes(centralParts);
    const eocd = new Uint8Array(22);
    const ev = new DataView(eocd.buffer);
    ev.setUint32(0, 0x06054b50, true); // EOCD signature
    ev.setUint16(4, 0, true);
    ev.setUint16(6, 0, true);
    ev.setUint16(8, files.length, true);
    ev.setUint16(10, files.length, true);
    ev.setUint32(12, centralDir.length, true);
    ev.setUint32(16, offset, true);
    ev.setUint16(20, 0, true); // comment length

    return concatBytes(localParts.concat([centralDir, eocd]));
  }

  /** 读回本工具写出的 STORE ZIP；返回 [{name, data:Uint8Array, crcOk}]。 */
  function readZip(bytes) {
    const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);

    // 从尾部找 EOCD（容忍尾部注释）
    let eocd = -1;
    const minStart = Math.max(0, u8.length - 22 - 65535);
    for (let i = u8.length - 22; i >= minStart; i--) {
      if (dv.getUint32(i, true) === 0x06054b50) {
        eocd = i;
        break;
      }
    }
    if (eocd < 0) throw new Error('不是有效的 ZIP（找不到 EOCD）');

    const count = dv.getUint16(eocd + 10, true);
    let cdOffset = dv.getUint32(eocd + 16, true);
    const entries = [];

    for (let n = 0; n < count; n++) {
      if (dv.getUint32(cdOffset, true) !== 0x02014b50) throw new Error('ZIP 中央目录损坏');
      const method = dv.getUint16(cdOffset + 10, true);
      const crc = dv.getUint32(cdOffset + 16, true);
      const compSize = dv.getUint32(cdOffset + 20, true);
      const nameLen = dv.getUint16(cdOffset + 28, true);
      const extraLen = dv.getUint16(cdOffset + 30, true);
      const commentLen = dv.getUint16(cdOffset + 32, true);
      const localOffset = dv.getUint32(cdOffset + 42, true);
      const name = textDecoder.decode(u8.subarray(cdOffset + 46, cdOffset + 46 + nameLen));

      if (dv.getUint32(localOffset, true) !== 0x04034b50) throw new Error('ZIP 本地头损坏：' + name);
      const localNameLen = dv.getUint16(localOffset + 26, true);
      const localExtraLen = dv.getUint16(localOffset + 28, true);
      const dataStart = localOffset + 30 + localNameLen + localExtraLen;
      const data = u8.subarray(dataStart, dataStart + compSize);

      if (method !== 0) {
        throw new Error('ZIP 条目 ' + name + ' 使用 DEFLATE 压缩；校样页只读取本工具导出的 STORE 包');
      }
      entries.push({ name, data, crcOk: crc32(data) === crc });
      cdOffset += 46 + nameLen + extraLen + commentLen;
    }
    return entries;
  }

  return { crc32, encodePNG, createZip, readZip };
});
