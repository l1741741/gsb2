/**
 * WAV container reading and writing.
 *
 * Only uncompressed integer PCM is accepted as input. That is deliberate: the
 * redaction is specified in samples, so decoding must be exact and must not
 * pass through a lossy or float codec. The writer emits the same PCM depth as
 * the source for the archive copy.
 */

const PCM_FORMAT = 1;
const EXTENSIBLE_FORMAT = 0xfffe;
const DEFAULT_SAMPLE_RATE = 48000;

const VALID_BITS = new Map([
  [8, Uint8Array],
  [16, Int16Array],
  [24, Uint8Array],
  [32, Int32Array],
]);

function readAscii(view, offset, length) {
  let text = '';
  for (let i = 0; i < length; i += 1) text += String.fromCharCode(view.getUint8(offset + i));
  return text;
}

function parseChunks(buffer) {
  const view = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  if (buffer.byteLength < 12) throw new Error('WAV file is shorter than a RIFF header');
  if (readAscii(view, 0, 4) !== 'RIFF') throw new Error('not a RIFF file');
  if (readAscii(view, 8, 4) !== 'WAVE') throw new Error('RIFF file is not a WAVE container');

  const chunks = [];
  let offset = 12;
  while (offset + 8 <= buffer.byteLength) {
    const id = readAscii(view, offset, 4);
    const size = view.getUint32(offset + 4, true);
    const bodyStart = offset + 8;
    if (bodyStart + size > buffer.byteLength) {
      throw new Error(`truncated WAV chunk "${id}" (declared ${size} bytes, ${buffer.byteLength - bodyStart} available)`);
    }
    chunks.push({ id, size, bodyStart });
    // Chunks are word aligned: odd sizes carry a pad byte that is not counted.
    offset = bodyStart + size + (size % 2);
  }
  return { view, chunks };
}

function supportedBits(bits, label) {
  if (!VALID_BITS.has(bits)) {
    throw new Error(`${label} has unsupported PCM depth ${bits} bits (expected 8, 16, 24 or 32)`);
  }
  return bits;
}

function decodePcm(view, chunk, bits, channels, sampleCount, channel) {
  const array = new Float64Array(sampleCount);
  const base = chunk.bodyStart;
  const blockAlign = (bits / 8) * channels;
  switch (bits) {
    case 8:
      for (let i = 0; i < sampleCount; i += 1) {
        array[i] = (view.getUint8(base + i * blockAlign + channel) - 128) / 128;
      }
      break;
    case 16:
      for (let i = 0; i < sampleCount; i += 1) {
        array[i] = view.getInt16(base + i * blockAlign + channel * 2, true) / 32768;
      }
      break;
    case 24:
      for (let i = 0; i < sampleCount; i += 1) {
        const at = base + i * blockAlign + channel * 3;
        let value = view.getUint8(at) | (view.getUint8(at + 1) << 8) | (view.getUint8(at + 2) << 16);
        if (value & 0x800000) value -= 0x1000000;
        array[i] = value / 8388608;
      }
      break;
    default:
      for (let i = 0; i < sampleCount; i += 1) {
        array[i] = view.getInt32(base + i * blockAlign + channel * 4, true) / 2147483648;
      }
  }
  return array;
}

// Scales are powers of two on both sides, so decode/encode round-trips exactly
// for every integer PCM value and untouched samples can stay bit-identical.
const SCALE = new Map([
  [8, 128],
  [16, 32768],
  [24, 8388608],
  [32, 2147483648],
]);

function encodePcm(samples, bits) {
  const bytes = new Uint8Array(samples.length * (bits / 8));
  const view = new DataView(bytes.buffer);
  const scale = SCALE.get(bits);
  const max = scale - 1;
  for (let i = 0; i < samples.length; i += 1) {
    const value = Math.max(-scale, Math.min(max, Math.round(samples[i] * scale)));
    if (bits === 8) {
      view.setUint8(i, value + 128);
    } else if (bits === 16) {
      view.setInt16(i * 2, value, true);
    } else if (bits === 24) {
      const unsigned = value < 0 ? value + 0x1000000 : value;
      view.setUint8(i * 3, unsigned & 0xff);
      view.setUint8(i * 3 + 1, (unsigned >>> 8) & 0xff);
      view.setUint8(i * 3 + 2, (unsigned >>> 16) & 0xff);
    } else {
      view.setInt32(i * 4, value, true);
    }
  }
  return bytes;
}

/**
 * Decode integer PCM WAV into per-channel Float64 arrays in [-1, 1).
 *
 * The two scale factors are powers of two (2^(bits-1) on read, the same on
 * write), so integer samples round-trip exactly. Multiplying a sample by the
 * scale therefore produces an integer again; tests rely on that.
 *
 * @returns {{
 *   sampleRate: number, channels: number, bitsPerSample: number,
 *   sampleCount: number, durationMs: number, data: Float64Array[], missingData: boolean
 * }}
 */
export function decodeWav(bytes) {
  const buffer = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const { view, chunks } = parseChunks(buffer);
  const fmt = chunks.find((chunk) => chunk.id === 'fmt ');
  if (!fmt) throw new Error('WAV file has no "fmt " chunk');

  let formatTag = view.getUint16(fmt.bodyStart, true);
  const channels = view.getUint16(fmt.bodyStart + 2, true);
  const sampleRate = view.getUint32(fmt.bodyStart + 4, true);
  const blockAlign = view.getUint16(fmt.bodyStart + 12, true);
  const containerBits = view.getUint16(fmt.bodyStart + 14, true);
  let validBits = containerBits;

  if (formatTag === EXTENSIBLE_FORMAT) {
    if (fmt.size < 40) throw new Error('WAVE_FORMAT_EXTENSIBLE header is too short');
    const declaredValid = view.getUint16(fmt.bodyStart + 18, true);
    if (declaredValid > 0 && declaredValid <= containerBits) validBits = declaredValid;
    // SubFormat GUID starts at byte 24; the first two bytes repeat the format tag.
    const subFormat = view.getUint16(fmt.bodyStart + 24, true);
    formatTag = subFormat;
  }

  if (formatTag !== PCM_FORMAT) {
    const hint = formatTag === 3 ? ' (IEEE float input would break sample-exact output)' : '';
    throw new Error(`unsupported WAV format tag ${formatTag}; integer PCM is required${hint}`);
  }
  if (channels < 1) throw new Error('WAV file declares no channels');
  if (sampleRate < 1) throw new Error('WAV file declares no sample rate');
  // Samples are stored left-justified in the container width, so decoding and
  // re-encoding both follow the container width. A narrower valid-bits field is
  // carried in the report but does not change the byte layout.
  supportedBits(containerBits, 'WAV audio');
  if (blockAlign !== channels * (containerBits / 8)) {
    throw new Error(`inconsistent WAV block alignment: ${blockAlign} bytes for ${channels} channel(s) at ${containerBits} bits`);
  }

  const decodedBits = containerBits;
  const dataChunks = chunks.filter((chunk) => chunk.id === 'data');
  if (dataChunks.length === 0) {
    return {
      sampleRate, channels, bitsPerSample: decodedBits, validBits,
      sampleCount: 0, durationMs: 0, data: [], missingData: true,
    };
  }
  if (dataChunks.length > 1) throw new Error('WAV file has multiple "data" chunks, which is ambiguous');

  const dataChunk = dataChunks[0];
  const frameCount = Math.floor(dataChunk.size / blockAlign);
  const decoded = [];
  for (let channel = 0; channel < channels; channel += 1) {
    decoded.push(decodePcm(view, dataChunk, decodedBits, channels, frameCount, channel));
  }

  return {
    sampleRate,
    channels,
    bitsPerSample: decodedBits,
    validBits,
    sampleCount: frameCount,
    durationMs: (frameCount / sampleRate) * 1000,
    data: decoded,
    missingData: false,
  };
}

function riffChunk(id, body) {
  const padded = body.length + (body.length % 2);
  const out = new Uint8Array(8 + padded);
  const view = new DataView(out.buffer);
  for (let i = 0; i < 4; i += 1) out[i] = id.charCodeAt(i);
  view.setUint32(4, body.length, true);
  out.set(body, 8);
  return out;
}

/**
 * Write interleaved integer PCM as a canonical 44-byte-header WAV file.
 * `channels` is an array of Float32Array-like sample arrays.
 */
export function encodeWav(channels, sampleRate, bitsPerSample) {
  if (!VALID_BITS.has(bitsPerSample)) throw new Error(`cannot encode ${bitsPerSample}-bit PCM`);
  const channelCount = channels.length;
  if (channelCount < 1) throw new Error('cannot encode a WAV with no channels');
  const frames = channels[0].length;
  for (const channel of channels) {
    if (channel.length !== frames) throw new Error('channel lengths differ');
  }

  const blockAlign = channelCount * (bitsPerSample / 8);
  const dataSize = frames * blockAlign;
  const header = new Uint8Array(44);
  const head = new DataView(header.buffer);
  const writeAscii = (offset, text) => {
    for (let i = 0; i < text.length; i += 1) header[offset + i] = text.charCodeAt(i);
  };
  writeAscii(0, 'RIFF');
  head.setUint32(4, 36 + dataSize, true);
  writeAscii(8, 'WAVE');
  writeAscii(12, 'fmt ');
  head.setUint32(16, 16, true);
  head.setUint16(20, PCM_FORMAT, true);
  head.setUint16(22, channelCount, true);
  head.setUint32(24, sampleRate, true);
  head.setUint32(28, sampleRate * blockAlign, true);
  head.setUint16(32, blockAlign, true);
  head.setUint16(34, bitsPerSample, true);
  writeAscii(36, 'data');
  head.setUint32(40, dataSize, true);

  const body = new Uint8Array(frames * blockAlign);
  const bytesPerSample = bitsPerSample / 8;
  for (let channel = 0; channel < channelCount; channel += 1) {
    const encoded = encodePcm(channels[channel], bitsPerSample);
    for (let frame = 0; frame < frames; frame += 1) {
      const source = frame * bytesPerSample;
      const target = frame * blockAlign + channel * bytesPerSample;
      for (let b = 0; b < bytesPerSample; b += 1) body[target + b] = encoded[source + b];
    }
  }

  const output = new Uint8Array(header.length + body.length);
  output.set(header, 0);
  output.set(body, header.length);
  return output;
}

export { DEFAULT_SAMPLE_RATE };
