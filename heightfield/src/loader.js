// File loading and saving for height fields. Everything is offline: inputs
// come from ArrayBuffers (browser uploads or fs reads) and outputs are plain
// Uint8Array buffers the caller writes to disk or triggers as downloads.
//
// Supported input formats:
//
//   1. 16-bit (or 8-bit) PNG height maps, grayscale/RGB/RGBA. Color images
//      are treated as height maps via the first channel; the alpha channel,
//      when present, doubles as a no-data mask (alpha 0 = missing).
//   2. Raw packed uint16 little/big-endian grids plus a sidecar JSON header.
//
// The sidecar JSON (same base name as the image, .json suffix) carries the
// physical dimensions. Missing sidecars fall back to caller-provided options.

import { decodePng, encodeGrayPng, sampleUint16 } from './png.js';
import { createHeightField, denormalizeToUint16, normalizeUint16 } from './heightfield.js';

function requirePositive(value, name) {
  if (!Number.isFinite(value) || value <= 0) {
    throw new RangeError(`${name} must be a positive finite number of millimetres`);
  }
  return value;
}

function resolveDimensions(options = {}) {
  const physicalWidthMm = options.physicalWidthMm ?? options.defaultPhysicalWidthMm;
  const physicalHeightMm = options.physicalHeightMm ?? options.defaultPhysicalHeightMm;
  const amplitudeMm = options.amplitudeMm ?? options.defaultAmplitudeMm;
  return {
    physicalWidthMm: requirePositive(physicalWidthMm, 'physicalWidthMm'),
    physicalHeightMm: requirePositive(physicalHeightMm, 'physicalHeightMm'),
    amplitudeMm: requirePositive(amplitudeMm, 'amplitudeMm'),
  };
}

// Builds a mask from options: alpha=0 cells, explicit uint16 no-data
// sentinels, or a fully valid grid.
function buildMask({ width, height, sentinel, samples, alpha }) {
  const mask = new Uint8Array(width * height);
  for (let i = 0; i < mask.length; i += 1) {
    let valid = true;
    if (sentinel !== undefined && samples[i] === sentinel) valid = false;
    if (alpha && alpha[i] === 0) valid = false;
    mask[i] = valid ? 1 : 0;
  }
  return mask;
}

// Decodes a PNG ArrayBuffer/Uint8Array into a HeightField.
export async function loadHeightFieldFromPng(bytes, options = {}) {
  const png = await decodePng(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes));
  const { width, height, channels } = png;
  const signed = options.signed === true;
  const samples = new Uint16Array(width * height);
  let alpha = null;
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const i = y * width + x;
      samples[i] = sampleUint16(png, x, y, 0);
      if (channels === 2 || channels === 4) {
        if (!alpha) alpha = new Uint8Array(width * height);
        const pixelBytes = channels * png.bytesPerSample;
        const alphaIndex = i * pixelBytes + (channels - 1) * png.bytesPerSample;
        alpha[i] = png.bytesPerSample === 2
          ? png.data[alphaIndex] // high byte of 16-bit alpha is enough for masking
          : png.data[alphaIndex];
      }
    }
  }
  const mask = buildMask({
    width,
    height,
    sentinel: options.noDataValue,
    samples,
    alpha,
  });
  const values = new Float32Array(width * height);
  for (let i = 0; i < values.length; i += 1) {
    values[i] = normalizeUint16(samples[i], signed);
  }
  const dimensions = resolveDimensions(options);
  return createHeightField({
    width,
    height,
    values,
    mask,
    signed,
    ...dimensions,
    source: options.source ?? 'png',
    metadata: { bitDepth: png.bitDepth, colorType: png.colorType, ...(options.metadata ?? {}) },
  });
}

// Raw header schema (.json sidecar for a .raw / .u16 pixel buffer):
// {
//   "width": 256, "height": 256,
//   "signed": false,
//   "endianness": "little" | "big",
//   "noDataValue": 65535,                 // optional uint16 sentinel
//   "physicalWidthMm": 120, "physicalHeightMm": 80, "amplitudeMm": 6
// }
export async function loadHeightFieldFromRaw(bytes, header) {
  const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const { width, height } = header;
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 2 || height < 2) {
    throw new RangeError('raw header width/height must be integers >= 2');
  }
  const littleEndian = header.endianness !== 'big';
  const expected = width * height * 2;
  if (data.length !== expected) {
    throw new Error(`raw payload is ${data.length} bytes but header expects ${expected} (${width}x${height} uint16)`);
  }
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const samples = new Uint16Array(width * height);
  for (let i = 0; i < samples.length; i += 1) {
    samples[i] = view.getUint16(i * 2, littleEndian);
  }
  const signed = header.signed === true;
  const mask = buildMask({ width, height, sentinel: header.noDataValue, samples });
  const values = new Float32Array(width * height);
  for (let i = 0; i < values.length; i += 1) {
    values[i] = normalizeUint16(samples[i], signed);
  }
  return createHeightField({
    width,
    height,
    values,
    mask,
    signed,
    ...resolveDimensions(header),
    source: header.source ?? 'raw',
    metadata: { endianness: littleEndian ? 'little' : 'big' },
  });
}

// Serializes a height field back to a packed uint16 raw buffer plus its
// header, so generated datasets round-trip through the same loader path the
// reviewers use for real scans.
export function exportHeightFieldRaw(field, { endianness = 'little' } = {}) {
  const littleEndian = endianness !== 'big';
  const bytes = new Uint8Array(field.width * field.height * 2);
  const view = new DataView(bytes.buffer);
  for (let i = 0; i < field.values.length; i += 1) {
    const value = field.mask[i] === 1
      ? denormalizeToUint16(field.values[i], field.signed)
      : (field.signed ? 0 : 65535);
    view.setUint16(i * 2, value, littleEndian);
  }
  const header = {
    width: field.width,
    height: field.height,
    signed: field.signed,
    endianness: littleEndian ? 'little' : 'big',
    noDataValue: field.signed ? 0 : 65535,
    physicalWidthMm: field.physicalWidthMm,
    physicalHeightMm: field.physicalHeightMm,
    amplitudeMm: field.amplitudeMm,
  };
  return { bytes, header };
}

// 8-bit grayscale preview of the normalized heights, with no-data rendered
// as a fixed gray so it is visually distinct from black relief or shadows.
export async function exportHeightFieldPreviewPng(field) {
  const gray = new Uint8Array(field.width * field.height);
  for (let i = 0; i < field.values.length; i += 1) {
    if (field.mask[i] !== 1) {
      gray[i] = 128;
      continue;
    }
    const normalized = field.signed
      ? (field.values[i] + 1) / 2
      : field.values[i];
    gray[i] = Math.round(normalized * 255);
  }
  return encodeGrayPng(field.width, field.height, gray);
}
