import { labelsFromMask } from './labels.js';

export const FORMAT = Object.freeze({
  PCM: 0x0001,
  IEEE_FLOAT: 0x0003,
  WAVE_FORMAT_EXTENSIBLE: 0xfffe,
});

// The fixed tail shared by PCM and IEEE-float WAVE_FORMAT_EXTENSIBLE GUIDs.
const EXTENSIBLE_TAIL = Buffer.from([0x00, 0x00, 0x10, 0x00, 0x80, 0x00, 0x00, 0xaa, 0x00, 0x38, 0x9b, 0x71]);

/**
 * Parse a RIFF/WAVE buffer into header metadata.  This never guesses a
 * layout: a format without a channel mask reports layout "unknown".
 */
export function parseWavHeader(buffer) {
  if (!Buffer.isBuffer(buffer)) throw new TypeError('parseWavHeader expects a Buffer');
  if (buffer.length < 12) throw new Error('file is too small to be a WAV');
  const magic = buffer.toString('latin1', 0, 4);
  if (magic === 'RIFX') throw new Error('big-endian RIFX WAV is not supported');
  if (magic === 'RF64') throw new Error('RF64 WAV is not supported; use a <=4 GiB RIFF file');
  if (magic !== 'RIFF') throw new Error('not a RIFF/WAVE file');
  const declaredRiffSize = buffer.readUInt32LE(4);
  if (buffer.toString('latin1', 8, 12) !== 'WAVE') throw new Error('RIFF file is not a WAVE file');

  const warnings = [];
  let offset = 12;
  let fmtChunk = null;
  let dataChunk = null;
  const chunks = [];
  let info = [];
  while (offset < buffer.length) {
    if (offset + 8 > buffer.length) {
      warnings.push('file ends with a partial chunk header');
      break;
    }
    const id = buffer.toString('latin1', offset, offset + 4);
    const size = buffer.readUInt32LE(offset + 4);
    const dataStart = offset + 8;
    const chunk = {
      id,
      size,
      offset,
      dataStart,
      declaredSize: size,
      truncated: false,
      nextOffset: dataStart + size + (size % 2),
    };
    if (dataStart + size > buffer.length) {
      if (id !== 'data') throw new Error(`chunk ${id} at ${offset} claims ${size} bytes beyond EOF`);
      chunk.truncated = true;
      chunk.size = buffer.length - dataStart;
      chunk.nextOffset = buffer.length;
      warnings.push(`data chunk is truncated: header declares ${size} bytes, file holds ${chunk.size}`);
    }
    if (chunk.nextOffset > buffer.length) {
      warnings.push(`chunk ${id} is missing its RIFF padding byte`);
      chunk.nextOffset = buffer.length;
    }
    if (id === 'fmt ') {
      if (fmtChunk) throw new Error('duplicate fmt chunk');
      fmtChunk = chunk;
    } else if (id === 'data') {
      if (dataChunk) throw new Error('duplicate data chunk');
      dataChunk = chunk;
    } else if (id === 'LIST') {
      try {
        info = parseInfoList(buffer.subarray(chunk.dataStart, chunk.dataStart + chunk.size));
      } catch (error) {
        warnings.push(`LIST chunk ignored: ${error.message}`);
      }
    }
    chunks.push(chunk);
    offset = chunk.nextOffset;
  }

  if (!fmtChunk) throw new Error('missing fmt chunk');
  if (!dataChunk) throw new Error('missing data chunk');

  const format = parseFormat(buffer.subarray(fmtChunk.dataStart, fmtChunk.dataStart + fmtChunk.size), warnings);
  const bytesPerSample = format.bitsPerSample / 8;
  if (format.blockAlign !== format.channels * bytesPerSample) {
    throw new Error(`blockAlign ${format.blockAlign} does not match ${format.channels} channels x ${format.bitsPerSample} bits`);
  }
  const frames = Math.floor(dataChunk.size / format.blockAlign);
  const trailingBytes = dataChunk.size % format.blockAlign;
  if (trailingBytes) warnings.push(`${trailingBytes} trailing byte(s) do not complete a frame`);
  if (declaredRiffSize + 8 !== buffer.length) {
    warnings.push(`RIFF size field ${declaredRiffSize} implies ${declaredRiffSize + 8} bytes, file has ${buffer.length}`);
  }

  return {
    format,
    data: {
      offset: dataChunk.dataStart,
      length: dataChunk.size,
      declaredLength: dataChunk.declaredSize,
      truncated: dataChunk.truncated,
    },
    frames,
    trailingBytes,
    chunks: chunks.map(({ id, size, offset: start }) => ({ id, size, offset: start })),
    info,
    warnings,
    byteLength: buffer.length,
  };
}

function parseFormat(buffer, warnings) {
  if (buffer.length < 16) throw new Error('fmt chunk is shorter than 16 bytes');
  const tag = buffer.readUInt16LE(0);
  const channels = buffer.readUInt16LE(2);
  const sampleRate = buffer.readUInt32LE(4);
  const byteRate = buffer.readUInt32LE(8);
  const blockAlign = buffer.readUInt16LE(12);
  const bitsPerSample = buffer.readUInt16LE(14);
  if (channels === 0) throw new Error('fmt chunk declares zero channels');
  if (sampleRate === 0) throw new Error('fmt chunk declares zero sample rate');

  let encoding = tag;
  let channelMask = null;
  let maskLabels = null;
  let validBits = bitsPerSample;

  if (tag === FORMAT.WAVE_FORMAT_EXTENSIBLE) {
    if (buffer.length < 40) throw new Error('WAVE_FORMAT_EXTENSIBLE fmt chunk is shorter than 40 bytes');
    const cbSize = buffer.readUInt16LE(16);
    if (cbSize < 22) throw new Error(`WAVE_FORMAT_EXTENSIBLE cbSize ${cbSize} is smaller than 22`);
    validBits = buffer.readUInt16LE(18);
    channelMask = buffer.readUInt32LE(20);
    const subFormat = readSubFormatGuid(buffer, 24);
    encoding = subFormat;
    if (validBits !== bitsPerSample && validBits !== 0) {
      warnings.push(`valid bits ${validBits} differ from container bits ${bitsPerSample}`);
    }
    if (channelMask !== 0) {
      const labels = labelsFromMask(channelMask);
      if (!labels) throw new Error(`channel mask 0x${channelMask.toString(16)} does not name any channels`);
      if (labels.length !== channels) {
        throw new Error(`channel mask 0x${channelMask.toString(16)} names ${labels.length} channels (${labels.join(',')}) but fmt declares ${channels}`);
      }
      maskLabels = labels;
    }
  } else if (tag !== FORMAT.PCM && tag !== FORMAT.IEEE_FLOAT) {
    throw new Error(`unsupported WAV format tag 0x${tag.toString(16)}; only PCM and IEEE float are supported`);
  } else if (buffer.length >= 18) {
    const cbSize = buffer.readUInt16LE(16);
    if (cbSize > 0) warnings.push('non-extensible fmt chunk carries extra bytes; ignored');
  }

  if (encoding === FORMAT.PCM && ![8, 16, 24, 32].includes(bitsPerSample)) {
    throw new Error(`unsupported PCM bit depth ${bitsPerSample}; supported: 8, 16, 24, 32`);
  }
  if (encoding === FORMAT.IEEE_FLOAT && ![32, 64].includes(bitsPerSample)) {
    throw new Error(`unsupported float bit depth ${bitsPerSample}; supported: 32, 64`);
  }
  if (validBits === 0) validBits = bitsPerSample;
  if (validBits > bitsPerSample) throw new Error(`valid bits ${validBits} exceed container bits ${bitsPerSample}`);
  if (byteRate !== sampleRate * blockAlign) {
    warnings.push(`byteRate ${byteRate} does not match sampleRate x blockAlign (${sampleRate * blockAlign})`);
  }

  return {
    tag,
    encoding,
    encodingName: encoding === FORMAT.PCM ? 'PCM' : 'IEEE float',
    extensible: tag === FORMAT.WAVE_FORMAT_EXTENSIBLE,
    channels,
    sampleRate,
    byteRate,
    blockAlign,
    bitsPerSample,
    validBits,
    channelMask,
    layout: maskLabels ? maskLabels.slice() : null,
    layoutSource: maskLabels ? 'wav-channel-mask' : 'unknown',
  };
}

function readSubFormatGuid(buffer, offset) {
  const base = buffer.readUInt32LE(offset);
  const tail = buffer.subarray(offset + 4, offset + 16);
  if (!tail.equals(EXTENSIBLE_TAIL)) {
    throw new Error('WAVE_FORMAT_EXTENSIBLE sub-format is not PCM or IEEE float');
  }
  if (base !== FORMAT.PCM && base !== FORMAT.IEEE_FLOAT) {
    throw new Error(`unsupported WAVE_FORMAT_EXTENSIBLE sub-format 0x${base.toString(16)}`);
  }
  return base;
}

function parseInfoList(buffer) {
  const entries = [];
  if (buffer.length < 4) return entries;
  if (buffer.toString('latin1', 0, 4) !== 'INFO') return entries;
  let offset = 4;
  while (offset + 8 <= buffer.length) {
    const id = buffer.toString('latin1', offset, offset + 4);
    const size = buffer.readUInt32LE(offset + 4);
    const start = offset + 8;
    if (start + size > buffer.length) break;
    entries.push({ id, value: buffer.toString('utf8', start, start + size).replace(/\0$/, '') });
    offset = start + size + (size % 2);
  }
  return entries;
}
