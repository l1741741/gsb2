import { FORMAT } from './wav.js';
import { labelsFromMask, maskFromLabels } from './labels.js';

const GUID_TAIL = Buffer.from([0x00, 0x00, 0x10, 0x00, 0x80, 0x00, 0x00, 0xaa, 0x00, 0x38, 0x9b, 0x71]);

function padToEven(buffer) {
  if (buffer.length % 2 === 1) return Buffer.concat([buffer, Buffer.from([0])]);
  return buffer;
}

function chunk(id, body) {
  const head = Buffer.alloc(8);
  head.write(id, 0, 'latin1');
  head.writeUInt32LE(body.length, 4);
  return Buffer.concat([head, padToEven(body)]);
}

function subFormatGuid(encoding) {
  const guid = Buffer.alloc(16);
  guid.writeUInt32LE(encoding === 'IEEE float' ? FORMAT.IEEE_FLOAT : FORMAT.PCM, 0, true);
  GUID_TAIL.copy(guid, 4);
  return guid;
}

/**
 * Encode samples into an interleaved RIFF/WAVE buffer.
 * `samples` is one Float32Array/array per channel, all the same length.
 * Values are normalised to [-1, 1).  Bit depth and sample rate come from
 * `format.bitsPerSample` / `format.sampleRate`, so the sample format is
 * preserved exactly by the caller.  When `layout` is given the file is
 * written as WAVE_FORMAT_EXTENSIBLE with the matching channel mask.
 */
export function encodeWav({ format, samples, layout, encoding, channelMask, comment }) {
  const channels = samples.length;
  if (!channels) throw new Error('cannot encode a WAV with no channels');
  const frames = samples[0].length;
  for (const [index, channel] of samples.entries()) {
    if (channel.length !== frames) throw new Error(`channel ${index} has ${channel.length} frames, expected ${frames}`);
  }
  const bytesPerSample = format.bitsPerSample / 8;
  const data = Buffer.alloc(frames * channels * bytesPerSample);
  let offset = 0;
  for (let frame = 0; frame < frames; frame += 1) {
    for (let channel = 0; channel < channels; channel += 1) {
      offset = writeSample(data, offset, samples[channel][frame], encoding, format.bitsPerSample);
    }
  }
  return encodeWavFromData({
    format: { ...format, channels, blockAlign: channels * bytesPerSample },
    data,
    layout,
    encoding,
    channelMask,
    comment,
  });
}

/**
 * Assemble a RIFF/WAVE buffer from already-encoded interleaved data.  This
 * is the bit-exact path used by the reorder/export command: samples are
 * copied as bytes, never decoded and re-quantised.
 */
export function encodeWavFromData({ format, data, layout, encoding, channelMask, comment, frames }) {
  const channels = format.channels;
  if (!Number.isInteger(channels) || channels <= 0) throw new Error('format.channels must be a positive integer');
  const bytesPerSample = format.bitsPerSample / 8;
  const blockAlign = channels * bytesPerSample;
  if (format.blockAlign !== undefined && format.blockAlign !== blockAlign) {
    throw new Error(`blockAlign ${format.blockAlign} does not match ${channels} channels x ${format.bitsPerSample} bits`);
  }
  if (!Buffer.isBuffer(data)) throw new TypeError('data must be a Buffer');
  if (data.length % blockAlign !== 0) throw new Error('data length does not contain whole frames');
  const frameCount = frames ?? data.length / blockAlign;
  if (frameCount * blockAlign !== data.length) throw new Error('data length does not match the frame count');

  const sampleRate = format.sampleRate;
  const bitsPerSample = format.bitsPerSample;

  const useExtensible = Boolean(layout && channelMask !== undefined && channelMask !== null);
  if (useExtensible) {
    const mask = channelMask ?? maskFromLabels(layout);
    const labels = labelsFromMask(mask);
    if (!labels || labels.length !== channels) {
      throw new Error(`channel mask 0x${mask.toString(16)} does not name ${channels} channels`);
    }
    if (labels.join(',') !== layout.join(',')) {
      throw new Error(`mask labels ${labels.join(',')} do not match declared layout ${layout.join(',')}`);
    }
  }

  const fmt = Buffer.alloc(useExtensible ? 40 : 16);
  const tag = useExtensible ? FORMAT.WAVE_FORMAT_EXTENSIBLE : (encoding === 'IEEE float' ? FORMAT.IEEE_FLOAT : FORMAT.PCM);
  fmt.writeUInt16LE(tag, 0);
  fmt.writeUInt16LE(channels, 2);
  fmt.writeUInt32LE(sampleRate, 4);
  fmt.writeUInt32LE(sampleRate * blockAlign, 8);
  fmt.writeUInt16LE(blockAlign, 12);
  fmt.writeUInt16LE(bitsPerSample, 14);
  if (useExtensible) {
    fmt.writeUInt16LE(22, 16);
    fmt.writeUInt16LE(format.validBits ?? bitsPerSample, 18);
    fmt.writeUInt32LE((channelMask ?? maskFromLabels(layout)) >>> 0, 20);
    subFormatGuid(encoding).copy(fmt, 24);
  }

  const parts = [chunk('fmt ', fmt)];
  if (useExtensible && comment) {
    const info = Buffer.concat([
      Buffer.from('INFO', 'latin1'),
      chunk('ICMT', Buffer.from(comment, 'utf8')),
    ]);
    parts.push(chunk('LIST', info));
  }
  parts.push(chunk('data', data));
  const body = Buffer.concat([Buffer.from('WAVE', 'latin1'), ...parts]);
  const header = Buffer.alloc(8);
  header.write('RIFF', 0, 'latin1');
  header.writeUInt32LE(body.length, 4);
  return Buffer.concat([header, body]);
}

/** Write one normalised sample at `offset`; return the next offset. */
export function writeSample(buffer, offset, value, encoding, bitsPerSample) {
  if (!Number.isFinite(value)) throw new TypeError(`sample is not finite: ${value}`);
  if (encoding === 'IEEE float') {
    if (bitsPerSample === 32) {
      buffer.writeFloatLE(value, offset);
      return offset + 4;
    }
    if (bitsPerSample === 64) {
      buffer.writeDoubleLE(value, offset);
      return offset + 8;
    }
    throw new Error(`unsupported float depth ${bitsPerSample}`);
  }
  if (bitsPerSample === 8) {
    // WAV 8-bit PCM is unsigned with a 128 midpoint.
    const v = Math.max(0, Math.min(255, Math.round(value * 128) + 128));
    buffer.writeUInt8(v, offset);
    return offset + 1;
  }
  if (bitsPerSample === 16) {
    const v = Math.max(-32768, Math.min(32767, Math.round(value * 32768)));
    buffer.writeInt16LE(v, offset);
    return offset + 2;
  }
  if (bitsPerSample === 24) {
    const v = Math.max(-8388608, Math.min(8388607, Math.round(value * 8388608)));
    buffer.writeIntLE(v, offset, 3);
    return offset + 3;
  }
  if (bitsPerSample === 32) {
    const v = Math.max(-2147483648, Math.min(2147483647, Math.round(value * 2147483648)));
    buffer.writeInt32LE(v, offset);
    return offset + 4;
  }
  throw new Error(`unsupported PCM depth ${bitsPerSample}`);
}

/** Read one normalised sample at `offset`. */
export function readSample(buffer, offset, encoding, bitsPerSample) {
  if (encoding === 'IEEE float') {
    if (bitsPerSample === 32) return buffer.readFloatLE(offset);
    if (bitsPerSample === 64) return buffer.readDoubleLE(offset);
    throw new Error(`unsupported float depth ${bitsPerSample}`);
  }
  if (bitsPerSample === 8) return (buffer.readUInt8(offset) - 128) / 128;
  if (bitsPerSample === 16) return buffer.readInt16LE(offset) / 32768;
  if (bitsPerSample === 24) return buffer.readIntLE(offset, 3) / 8388608;
  if (bitsPerSample === 32) return buffer.readInt32LE(offset) / 2147483648;
  throw new Error(`unsupported PCM depth ${bitsPerSample}`);
}

/**
 * Decode the data chunk into one Float32Array per channel.  The optional
 * [start, end) frame range clamps to the file's frame count.
 */
export function decodeChannels(buffer, header, { start = 0, end = header.frames } = {}) {
  const { format, data } = header;
  const clampedStart = Math.max(0, Math.min(start, header.frames));
  const clampedEnd = Math.max(clampedStart, Math.min(end, header.frames));
  const frames = clampedEnd - clampedStart;
  const encodingName = format.encoding === FORMAT.IEEE_FLOAT ? 'IEEE float' : 'PCM';
  const channels = Array.from({ length: format.channels }, () => new Float32Array(frames));
  let offset = data.offset + clampedStart * format.blockAlign;
  for (let frame = 0; frame < frames; frame += 1) {
    for (let channel = 0; channel < format.channels; channel += 1) {
      channels[channel][frame] = readSample(buffer, offset, encodingName, format.bitsPerSample);
      offset += format.bitsPerSample / 8;
    }
  }
  return { channels, frames, start: clampedStart, end: clampedEnd };
}
