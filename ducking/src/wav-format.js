// Minimal, dependency-free RIFF/WAVE reader and writer.
// Browser- and Node-safe: uses only Uint8Array / DataView.
//
// Supported:
//   - PCM 8/16/24/32-bit integer and IEEE float 32/64-bit
//   - 1..N channels, any sample rate
//   - WAVE_FORMAT_PCM, WAVE_FORMAT_IEEE_FLOAT and WAVE_FORMAT_EXTENSIBLE
//
// Samples are exposed as interleaved Float64 in [-1, 1] plus the original
// format description, so decode/encode preserves bit depth and channel layout.

const FORMAT_PCM = 1;
const FORMAT_FLOAT = 3;
const FORMAT_EXTENSIBLE = 0xfffe;
// KSDATAFORMAT_SUBTYPE_* GUID bytes 8..15 (after the 4-byte little-endian tag).
const GUID_TAIL = Uint8Array.from([0x80, 0x00, 0x00, 0xaa, 0x00, 0x38, 0x9b, 0x71]);

export class WavError extends Error {
  constructor(message) {
    super(message);
    this.name = 'WavError';
  }
}

function ascii(bytes, offset, length) {
  let result = '';
  for (let i = 0; i < length; i += 1) result += String.fromCharCode(bytes[offset + i]);
  return result;
}

function tailEquals(bytes, offset, expected) {
  if (offset + expected.length > bytes.length) return false;
  for (let i = 0; i < expected.length; i += 1) {
    if (bytes[offset + i] !== expected[i]) return false;
  }
  return true;
}

export function decodeInt16(value) {
  // Symmetric 1/32768 scaling: full-scale integer peaks map to +/-1 and the
  // same scale is used on encode, so round trips are unbiased.
  return value / 32768;
}

function decodeSample(view, offset, format) {
  switch (format.bitDepth) {
    case 8:
      return (view.getUint8(offset) - 128) / 128;
    case 16:
      return decodeInt16(view.getInt16(offset, true));
    case 24: {
      const lo = view.getUint8(offset);
      const mid = view.getUint8(offset + 1);
      const hi = view.getInt8(offset + 2);
      const v = (hi << 16) | (mid << 8) | lo;
      return v / 8388608;
    }
    case 32: {
      if (format.encoding === 'float') return view.getFloat32(offset, true);
      return view.getInt32(offset, true) / 2147483648;
    }
    case 64:
      return view.getFloat64(offset, true);
    default:
      throw new WavError(`unsupported bit depth ${format.bitDepth}`);
  }
}

const INT_MIN = { 8: -128, 16: -32768, 24: -8388608, 32: -2147483648 };
const INT_MAX = { 8: 127, 16: 32767, 24: 8388607, 32: 2147483647 };
// Integer formats are scaled by 2^(bits-1) so a full-scale integer peak is +/-1.
const INT_SCALE = { 8: 128, 16: 32768, 24: 8388608, 32: 2147483648 };

function encodeSample(view, offset, value, format) {
  if (format.encoding === 'float') {
    if (format.bitDepth === 32) view.setFloat32(offset, value, true);
    else view.setFloat64(offset, value, true);
    return;
  }
  const min = INT_MIN[format.bitDepth];
  const max = INT_MAX[format.bitDepth];
  const v = Math.max(min, Math.min(max, Math.round(value * INT_SCALE[format.bitDepth])));
  switch (format.bitDepth) {
    case 8:
      view.setUint8(offset, v + 128);
      return;
    case 16:
      view.setInt16(offset, v, true);
      return;
    case 24:
      view.setUint8(offset, v & 0xff);
      view.setUint8(offset + 1, (v >>> 8) & 0xff);
      view.setInt8(offset + 2, v >> 16);
      return;
    default:
      view.setInt32(offset, v, true);
  }
}

/**
 * Parse a WAV from an ArrayBuffer, Uint8Array, or any typed array.
 * @returns {{sampleRate, channels, bitDepth, encoding, formatTag, frames,
 *            duration, data:Float64Array, dataOffset, dataLength, blockAlign, name}}
 */
export function parseWav(buffer, name = '<buffer>') {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  if (bytes.length < 12) throw new WavError(`${name}: file is too short to be a WAV`);
  if (ascii(bytes, 0, 4) !== 'RIFF' || ascii(bytes, 8, 4) !== 'WAVE') {
    throw new WavError(`${name}: missing RIFF/WAVE header (RIFX/RF64 are not supported)`);
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

  let pos = 12;
  let fmt = null;
  let dataOffset = -1;
  let dataLength = 0;

  while (pos + 8 <= bytes.length) {
    const chunkId = ascii(bytes, pos, 4);
    const chunkSize = view.getUint32(pos + 4, true);
    const body = pos + 8;
    if (body + chunkSize > bytes.length) {
      throw new WavError(`${name}: chunk ${chunkId} extends past the end of the file`);
    }
    if (chunkId === 'fmt ') {
      if (chunkSize < 16) throw new WavError(`${name}: fmt chunk is too small`);
      const formatTag = view.getUint16(body, true);
      const channels = view.getUint16(body + 2, true);
      const sampleRate = view.getUint32(body + 4, true);
      const blockAlign = view.getUint16(body + 12, true);
      const bitDepth = view.getUint16(body + 14, true);
      let effectiveTag = formatTag;
      if (formatTag === FORMAT_EXTENSIBLE) {
        if (chunkSize < 40) throw new WavError(`${name}: extensible fmt chunk is too short`);
        if (view.getUint16(body + 16, true) < 22) throw new WavError(`${name}: extensible fmt cbSize is invalid`);
        const guid = body + 24;
        if (view.getUint16(guid + 2, true) !== 0 || view.getUint16(guid + 4, true) !== 0x0010 ||
            !tailEquals(bytes, guid + 8, GUID_TAIL)) {
          throw new WavError(`${name}: unrecognised extensible sub-format GUID`);
        }
        effectiveTag = view.getUint16(guid, true);
      }
      if (effectiveTag !== FORMAT_PCM && effectiveTag !== FORMAT_FLOAT) {
        throw new WavError(`${name}: unsupported format tag ${effectiveTag} (only PCM and IEEE float)`);
      }
      const encoding = effectiveTag === FORMAT_FLOAT ? 'float' : 'int';
      if (encoding === 'float' && bitDepth !== 32 && bitDepth !== 64) {
        throw new WavError(`${name}: float format requires 32 or 64 bits, got ${bitDepth}`);
      }
      if (encoding === 'int' && !(bitDepth in INT_SCALE)) {
        throw new WavError(`${name}: unsupported integer bit depth ${bitDepth}`);
      }
      if (channels === 0) throw new WavError(`${name}: channel count is zero`);
      if (sampleRate === 0) throw new WavError(`${name}: sample rate is zero`);
      if (blockAlign !== channels * (bitDepth / 8)) {
        throw new WavError(`${name}: blockAlign ${blockAlign} does not match ${channels}ch x ${bitDepth}bit`);
      }
      fmt = { sampleRate, channels, bitDepth, blockAlign, encoding, formatTag: effectiveTag };
    } else if (chunkId === 'data') {
      if (dataOffset >= 0) throw new WavError(`${name}: more than one data chunk`);
      dataOffset = body;
      dataLength = chunkSize;
    }
    pos = body + chunkSize + (chunkSize % 2);
  }

  if (!fmt) throw new WavError(`${name}: no fmt chunk`);
  if (dataOffset < 0) throw new WavError(`${name}: no data chunk`);
  if (dataLength % fmt.blockAlign !== 0) {
    throw new WavError(`${name}: data chunk (${dataLength} bytes) is not a whole number of frames`);
  }

  const frames = dataLength / fmt.blockAlign;
  const data = new Float64Array(frames * fmt.channels);
  const sampleBytes = fmt.bitDepth / 8;
  let p = 0;
  for (let frame = 0; frame < frames; frame += 1) {
    const base = dataOffset + frame * fmt.blockAlign;
    for (let ch = 0; ch < fmt.channels; ch += 1) {
      data[p] = decodeSample(view, base + ch * sampleBytes, fmt);
      p += 1;
    }
  }

  return {
    sampleRate: fmt.sampleRate,
    channels: fmt.channels,
    bitDepth: fmt.bitDepth,
    encoding: fmt.encoding,
    formatTag: fmt.formatTag,
    frames,
    duration: frames / fmt.sampleRate,
    data,
    dataOffset,
    dataLength,
    blockAlign: fmt.blockAlign,
    name,
  };
}

/**
 * Serialise a WAV. Integer output clips values to the representable range;
 * callers that need to *report* over-range gains must measure before encoding.
 */
export function encodeWav({ sampleRate, channels, bitDepth, encoding, data }) {
  if (!Number.isInteger(channels) || channels < 1) throw new WavError('channels must be a positive integer');
  if (!Number.isInteger(sampleRate) || sampleRate < 1) throw new WavError('sampleRate must be a positive integer');
  if (encoding !== 'int' && encoding !== 'float') throw new WavError('encoding must be "int" or "float"');
  if (encoding === 'float' && bitDepth !== 32 && bitDepth !== 64) throw new WavError('float WAV needs 32 or 64 bits');
  if (encoding === 'int' && !(bitDepth in INT_SCALE)) throw new WavError(`unsupported bit depth ${bitDepth}`);
  if (!data || data.length % channels !== 0) throw new WavError('sample data is not a whole number of frames');

  const sampleBytes = bitDepth / 8;
  const blockAlign = channels * sampleBytes;
  const dataBytes = (data.length / channels) * blockAlign;
  const total = 44 + dataBytes;
  const bytes = new Uint8Array(total);
  const view = new DataView(bytes.buffer, 0, total);
  let cursor = 0;
  const writeFourCc = (text) => {
    for (let i = 0; i < 4; i += 1) bytes[cursor + i] = text.charCodeAt(i);
    cursor += 4;
  };
  writeFourCc('RIFF');
  view.setUint32(cursor, total - 8, true); cursor += 4;
  writeFourCc('WAVE');
  writeFourCc('fmt ');
  view.setUint32(cursor, 16, true); cursor += 4;
  view.setUint16(cursor, encoding === 'float' ? FORMAT_FLOAT : FORMAT_PCM, true); cursor += 2;
  view.setUint16(cursor, channels, true); cursor += 2;
  view.setUint32(cursor, sampleRate, true); cursor += 4;
  view.setUint32(cursor, sampleRate * blockAlign, true); cursor += 4;
  view.setUint16(cursor, blockAlign, true); cursor += 2;
  view.setUint16(cursor, bitDepth, true); cursor += 2;
  writeFourCc('data');
  view.setUint32(cursor, dataBytes, true); cursor += 4;

  const format = { bitDepth, encoding };
  for (let i = 0; i < data.length; i += 1) {
    if (!Number.isFinite(data[i])) throw new WavError(`sample ${i} is not finite`);
    encodeSample(view, cursor, data[i], format);
    cursor += sampleBytes;
  }
  return bytes;
}
