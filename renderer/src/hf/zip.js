// Minimal ZIP writer using the STORE (no compression) method.
// Exported PNG/JSON/HTML files are already compressed or small, so storing
// them is simple, deterministic, and readable by every unzip tool.

import { crc32 } from './crc32.js';

class ByteWriter {
  constructor() {
    this.parts = [];
    this.length = 0;
  }

  u8(value) {
    this.parts.push(new Uint8Array([value & 0xff]));
    this.length += 1;
  }

  u16(value) {
    const bytes = new Uint8Array(2);
    bytes[0] = value & 0xff;
    bytes[1] = (value >>> 8) & 0xff;
    this.parts.push(bytes);
    this.length += 2;
  }

  u32(value) {
    const bytes = new Uint8Array(4);
    bytes[0] = value & 0xff;
    bytes[1] = (value >>> 8) & 0xff;
    bytes[2] = (value >>> 16) & 0xff;
    bytes[3] = (value >>> 24) & 0xff;
    this.parts.push(bytes);
    this.length += 4;
  }

  bytes(data) {
    const view = data instanceof Uint8Array ? data : new Uint8Array(data);
    this.parts.push(view);
    this.length += view.length;
  }

  toUint8Array() {
    const out = new Uint8Array(this.length);
    let offset = 0;
    for (const part of this.parts) {
      out.set(part, offset);
      offset += part.length;
    }
    return out;
  }
}

// Fixed DOS timestamp keeps archives reproducible across runs.
const DOS_TIME = 0;
const DOS_DATE = ((2026 - 1980) << 9) | (1 << 5) | 1; // 2026-01-01

/**
 * @param {Array<{name: string, data: Uint8Array}>} files
 * @returns {Uint8Array} complete ZIP file bytes
 */
export function zipStore(files) {
  const encoder = new TextEncoder();
  const localEntries = [];
  const central = new ByteWriter();
  const output = new ByteWriter();

  let offset = 0;
  for (const file of files) {
    const nameBytes = encoder.encode(file.name);
    const data = file.data instanceof Uint8Array ? file.data : new Uint8Array(file.data);
    const crc = crc32(data);
    const size = data.length;

    const local = new ByteWriter();
    local.u32(0x04034b50); // local file header signature
    local.u16(20); // version needed
    local.u16(0x0800); // general purpose bit 11: UTF-8 names
    local.u16(0); // method 0 = store
    local.u16(DOS_TIME);
    local.u16(DOS_DATE);
    local.u32(crc);
    local.u32(size); // compressed size
    local.u32(size); // uncompressed size
    local.u16(nameBytes.length);
    local.u16(0); // extra length
    local.bytes(nameBytes);
    local.bytes(data);
    const localBytes = local.toUint8Array();

    output.bytes(localBytes);

    central.u32(0x02014b50); // central directory signature
    central.u16(20); // version made by
    central.u16(20); // version needed
    central.u16(0x0800);
    central.u16(0);
    central.u16(DOS_TIME);
    central.u16(DOS_DATE);
    central.u32(crc);
    central.u32(size);
    central.u32(size);
    central.u16(nameBytes.length);
    central.u16(0); // extra
    central.u16(0); // comment
    central.u16(0); // disk number start
    central.u16(0); // internal attributes
    central.u32(0); // external attributes
    central.u32(offset); // local header offset
    central.bytes(nameBytes);

    localEntries.push({ nameBytes, crc, size, offset });
    offset += localBytes.length;
  }

  const centralBytes = central.toUint8Array();
  output.bytes(centralBytes);
  const centralOffset = offset;

  const eocd = new ByteWriter();
  eocd.u32(0x06054b50); // end of central directory
  eocd.u16(0); // disk
  eocd.u16(0); // disk with central directory
  eocd.u16(files.length);
  eocd.u16(files.length);
  eocd.u32(centralBytes.length);
  eocd.u32(centralOffset);
  eocd.u16(0); // comment length
  output.bytes(eocd.toUint8Array());

  return output.toUint8Array();
}
