// Minimal, dependency-free RIFF/WAVE codec.
//
// Browser- and Node-safe: it only uses Uint8Array / DataView, so the same
// parser serves the CLI and the audition demo.
//
// Supported input:
//   - PCM 8/16/24/32-bit integer and IEEE float 32/64-bit
//   - 1..N channels at any sample rate
//   - WAVE_FORMAT_PCM (1), WAVE_FORMAT_IEEE_FLOAT (3) and
//     WAVE_FORMAT_EXTENSIBLE (0xFFFE) wrapping either of those
//
// Samples are exposed as interleaved Float64 in [-1, 1] (8-bit PCM is unsigned
// and offset by 128; integer peaks map symmetrically to +/-1). The source
// format is preserved alongside the samples so the caller can decide the
// export format without guesswork.

const FORMAT_PCM = 1;
const FORMAT_FLOAT = 3;
const FORMAT_EXTENSIBLE = 0xfffe;

// KSDATAFORMAT_SUBTYPE_* GUID bytes 8..15, the part after the 4-byte format tag
// and the 0x0010 version word.
const GUID_TAIL = Uint8Array.from([0x80, 0x00, 0x00, 0xaa, 0x00, 0x38, 0x9b, 0x71]);

export class WavError extends Error {
  constructor(message) {
    super(message);
    this.name = 'WavError';
  }
}

function ascii(bytes, offset, length) {
  let text = '';
  for (let i = 0; i < length; i += 1) text += String.fromCharCode(bytes[offset + i]);
  return text;
}

function matchesTail(bytes, offset, expected) {
  if (offset + expected.length > bytes.length) return false;
  for (let i = 0; i < expected.length; i += 1) {
    if (bytes[offset + i] !== expected[i]) return false;
  }
  return true;
}

// Symmetric 1/2^(bits-1) scaling: full-scale integer peaks map to +/-1 and the
// same scale is used by the encoder, so a decode/encode round trip is unbiased.
const INT_SCALE = { 8: 128, 16: 32768, 24: 8388608, 32: 2147483648 };
const INT_MIN = { 8: -128, 16: -32768, 24: -8388608, 32: -2147483648 };
const INT_MAX = { 8: 127, 16: 32767, 24: 8388607, 32: 2147483647 };

function decodeSample(view, offset, bitDepth, encoding) {
  switch (bitDepth) {
    case 8:
      return (view.getUint8(offset) - 128) / 128;
    case 16:
      return view.getInt16(offset, true) / 32768;
    case 24: {
      const low = view.getUint8(offset);
      const mid = view.getUint8(offset + 1);
      const high = view.getInt8(offset + 2);
      return ((high << 16) | (mid << 8) | low) / 8388608;
    }
    case 32:
      return encoding === 'float'
        ? view.getFloat32(offset, true)
        : view.getInt32(offset, true) / 2147483648;
    case 64:
      return view.getFloat64(offset, true);
    default:
      throw new WavError(`unsupported bit depth ${bitDepth}`);
  }
}

function encodeSample(view, offset, value, bitDepth, encoding) {
  if (encoding === 'float') {
    if (bitDepth === 32) view.setFloat32(offset, value, true);
    else view.setFloat64(offset, value, true);
    return;
  }
  const scaled = Math.max(INT_MIN[bitDepth], Math.min(INT_MAX[bitDepth], Math.round(value * INT_SCALE[bitDepth])));
  switch (bitDepth) {
    case 8:
      view.setUint8(offset, scaled + 128);
      break;
    case 16:
      view.setInt16(offset, scaled, true);
      break;
    case 24:
      view.setUint8(offset, scaled & 0xff);
      view.setUint8(offset + 1, (scaled >>> 8) & 0xff);
      view.setInt8(offset + 2, scaled >> 16);
      break;
    default:
      view.setInt32(offset, scaled, true);
  }
}

/**
 * Parse a WAV file.
 *
 * @param {ArrayBuffer|Uint8Array|DataView} buffer
 * @param {string} [name] used in error messages
 * @returns {{
 *   sampleRate:number, channels:number, bitDepth:number, encoding:'int'|'float',
 *   formatTag:number, frames:number, duration:number, data:Float64Array,
 *   dataOffset:number, dataLength:number, blockAlign:number, name:string
 * }}
 */
export function parseWav(buffer, name = '<buffer>') {
  const bytes = buffer instanceof Uint8Array
    ? buffer
    : buffer instanceof DataView
      ? new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength)
      : new Uint8Array(buffer);
  if (bytes.length < 12) throw new WavError(`${name}: file is too short to be a WAV`);
  if (ascii(bytes, 0, 4) !== 'RIFF' || ascii(bytes, 8, 4) !== 'WAVE') {
    throw new WavError(`${name}: missing RIFF/WAVE header (RIFX and RF64 are not supported)`);
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

  let pos = 12;
  let format = null;
  let dataOffset = -1;
  let dataLength = 0;

  while (pos + 8 <= bytes.length) {
    const chunkId = ascii(bytes, pos, 4);
    const chunkSize = view.getUint32(pos + 4, true);
    const body = pos + 8;
    if (body + chunkSize > bytes.length) {
      throw new WavError(`${name}: chunk "${chunkId}" claims ${chunkSize} bytes but the file ends first`);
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
        if (chunkSize < 40) throw new WavError(`${name}: extensible fmt chunk is shorter than 40 bytes`);
        if (view.getUint16(body + 16, true) < 22) throw new WavError(`${name}: extensible cbSize is invalid`);
        const guid = body + 24;
        if (view.getUint16(guid + 2, true) !== 0 || view.getUint16(guid + 4, true) !== 0x0010 ||
            !matchesTail(bytes, guid + 8, GUID_TAIL)) {
          throw new WavError(`${name}: unrecognised WAVE_FORMAT_EXTENSIBLE sub-format`);
        }
        effectiveTag = view.getUint16(guid, true);
      }
      if (effectiveTag !== FORMAT_PCM && effectiveTag !== FORMAT_FLOAT) {
        throw new WavError(`${name}: unsupported format tag ${effectiveTag} (PCM and IEEE float only)`);
      }
      const encoding = effectiveTag === FORMAT_FLOAT ? 'float' : 'int';
      if (channels === 0) throw new WavError(`${name}: channel count is zero`);
      if (sampleRate === 0) throw new WavError(`${name}: sample rate is zero`);
      if (encoding === 'float' && bitDepth !== 32 && bitDepth !== 64) {
        throw new WavError(`${name}: float format requires 32 or 64 bits, got ${bitDepth}`);
      }
      if (encoding === 'int' && !(bitDepth in INT_SCALE)) {
        throw new WavError(`${name}: unsupported integer bit depth ${bitDepth}`);
      }
      if (blockAlign !== channels * (bitDepth / 8)) {
        throw new WavError(`${name}: blockAlign ${blockAlign} does not equal ${channels}ch x ${bitDepth}bit`);
      }
      format = { sampleRate, channels, bitDepth, blockAlign, encoding, formatTag: effectiveTag };
    } else if (chunkId === 'data') {
      if (dataOffset >= 0) throw new WavError(`${name}: more than one data chunk`);
      dataOffset = body;
      dataLength = chunkSize;
    }
    pos = body + chunkSize + (chunkSize % 2); // chunks are word-aligned
  }

  if (!format) throw new WavError(`${name}: no fmt chunk`);
  if (dataOffset < 0) throw new WavError(`${name}: no data chunk`);
  if (dataLength % format.blockAlign !== 0) {
    throw new WavError(`${name}: data chunk (${dataLength} bytes) is not a whole number of frames`);
  }

  const frames = dataLength / format.blockAlign;
  const data = new Float64Array(frames * format.channels);
  const sampleBytes = format.bitDepth / 8;
  let cursor = 0;
  for (let frame = 0; frame < frames; frame += 1) {
    const base = dataOffset + frame * format.blockAlign;
    for (let channel = 0; channel < format.channels; channel += 1) {
      data[cursor] = decodeSample(view, base + channel * sampleBytes, format.bitDepth, format.encoding);
      cursor += 1;
    }
  }

  return {
    sampleRate: format.sampleRate,
    channels: format.channels,
    bitDepth: format.bitDepth,
    encoding: format.encoding,
    formatTag: format.formatTag,
    frames,
    duration: frames / format.sampleRate,
    data,
    dataOffset,
    dataLength,
    blockAlign: format.blockAlign,
    name,
  };
}

/**
 * Encode a WAV.
 *
 * Integer formats clip to the representable range. The returned `clipped` count
 * and `peak` let the CLI report over-range gain honestly instead of silently
 * hiding it; callers should measure before encoding when they need per-second
 * detail.
 *
 * @param {{sampleRate:number, channels:number, bitDepth:number,
 *          encoding:'int'|'float', data:Float64Array|number[]}} spec
 * @returns {Uint8Array & {clipped:number, peak:number}} bytes with two extra
 *          properties, or a plain Uint8Array if you only read `.length`
 */
export function encodeWav({ sampleRate, channels, bitDepth, encoding, data }) {
  if (!Number.isInteger(channels) || channels < 1) throw new WavError('channels must be a positive integer');
  if (!Number.isInteger(sampleRate) || sampleRate < 1) throw new WavError('sampleRate must be a positive integer');
  if (encoding !== 'int' && encoding !== 'float') throw new WavError('encoding must be "int" or "float"');
  if (encoding === 'float' && bitDepth !== 32 && bitDepth !== 64) throw new WavError('float WAV requires 32 or 64 bits');
  if (encoding === 'int' && !(bitDepth in INT_SCALE)) throw new WavError(`unsupported bit depth ${bitDepth}`);
  if (!data || data.length % channels !== 0) throw new WavError('sample data is not a whole number of frames');

  const bytesPerSample = bitDepth / 8;
  const blockAlign = channels * bytesPerSample;
  const frames = data.length / channels;
  const dataBytes = frames * blockAlign;
  // RIFF chunks are word-aligned: 8-bit mono data can be an odd number of bytes,
  // in which case one zero pad byte follows the data chunk.
  const padBytes = dataBytes % 2;
  const total = 44 + dataBytes + padBytes;
  const bytes = new Uint8Array(total);
  const view = new DataView(bytes.buffer);
  const writeAscii = (text, at) => {
    for (let i = 0; i < 4; i += 1) bytes[at + i] = text.charCodeAt(i);
  };

  writeAscii('RIFF', 0);
  view.setUint32(4, total - 8, true);
  writeAscii('WAVE', 8);
  writeAscii('fmt ', 12);
  view.setUint32(16, 16, true);
  view.setUint16(20, encoding === 'float' ? FORMAT_FLOAT : FORMAT_PCM, true);
  view.setUint16(22, channels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * blockAlign, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, bitDepth, true);
  writeAscii('data', 36);
  view.setUint32(40, dataBytes, true);

  let clipped = 0;
  let peak = 0;
  let cursor = 44;
  for (let i = 0; i < data.length; i += 1) {
    const value = data[i];
    if (!Number.isFinite(value)) throw new WavError(`sample ${i} is not finite`);
    const magnitude = Math.abs(value);
    if (magnitude > peak) peak = magnitude;
    if (encoding === 'int') {
      // "Clipped" means the sample is beyond full scale (> 1.0), where the
      // integer range truly runs out. Ordinary quantisation — including 1.0
      // rounding to the positive maximum — is not clipping.
      if (Math.abs(value) > 1) clipped += 1;
    }
    encodeSample(view, cursor, value, bitDepth, encoding);
    cursor += bytesPerSample;
  }

  Object.defineProperties(bytes, {
    clipped: { value: clipped, enumerable: false },
    peak: { value: peak, enumerable: false },
  });
  return bytes;
}
