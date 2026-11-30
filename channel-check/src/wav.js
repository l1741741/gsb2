// WAV 读写层：只依赖 Node 内置模块。
// 支持 PCM 8/16/24/32-bit 整数与 IEEE float 32-bit；解析 fmt 扩展（WAVE_FORMAT_EXTENSIBLE）中的声道掩码。
// 设计原则：分析用浮点解码，重排/导出在原始字节层面搬运，保证采样逐字节不变。

import { readFile, writeFile } from 'node:fs/promises';
import { Buffer } from 'node:buffer';

export const WAVE_FORMAT_PCM = 0x0001;
export const WAVE_FORMAT_IEEE_FLOAT = 0x0003;
export const WAVE_FORMAT_EXTENSIBLE = 0xfffe;
export const WAVE_FORMAT_EXTENSIBLE_LENGTH = 40;
// KSDATAFORMAT_SUBTYPE_PCM = {00000001-0000-0010-8000-00aa00389b71} 的小端二进制表示。
// 前两字节是格式码（PCM=1 / FLOAT=3），比较时跳过这两字节，只核对 GUID 固定部分。
const KSDATAFORMAT_SUBTYPE_TAIL = Buffer.from(
  '000000001000800000aa00389b71',
  'hex',
);
const KSDATAFORMAT_SUBTYPE_TAIL_OFFSET = 2;

export const FORMAT_INFO = {
  u8: { code: WAVE_FORMAT_PCM, bitsPerSample: 8, label: 'PCM 8-bit unsigned' },
  s16: { code: WAVE_FORMAT_PCM, bitsPerSample: 16, label: 'PCM 16-bit signed' },
  s24: { code: WAVE_FORMAT_PCM, bitsPerSample: 24, label: 'PCM 24-bit signed' },
  s32: { code: WAVE_FORMAT_PCM, bitsPerSample: 32, label: 'PCM 32-bit signed' },
  f32: { code: WAVE_FORMAT_IEEE_FLOAT, bitsPerSample: 32, label: 'IEEE float 32-bit' },
};

export class WavError extends Error {}

// 从某个偏移开始按 RIFF chunk 表遍历，返回 [{id, offset(数据起点), size, headerOffset}]。
function listChunks(buffer, start, end) {
  const chunks = [];
  let offset = start;
  while (offset + 8 <= end) {
    const id = buffer.toString('latin1', offset, offset + 4);
    const size = buffer.readUInt32LE(offset + 4);
    const dataOffset = offset + 8;
    if (dataOffset + size > end) {
      throw new WavError(`chunk ${id} 声明大小越界（offset=${offset}, size=${size}）`);
    }
    chunks.push({ id, size, offset, dataOffset });
    // chunk 按偶数字节对齐，size 为奇数时补一个 0 字节。
    offset = dataOffset + size + (size % 2);
  }
  return chunks;
}

// 读取整个 WAV 并解析头信息。data 以 Buffer 形式原样保留，不做任何重采样或解码。
export async function readWav(path) {
  const buffer = await readFile(path);
  if (buffer.length < 12) throw new WavError('文件过小，不是 RIFF/WAVE 文件');
  const riffId = buffer.toString('latin1', 0, 4);
  if (riffId === 'RF64') {
    throw new WavError('RF64/BW64（>4GB 流）不在本工具支持范围内，请先转成普通 WAV');
  }
  if (riffId !== 'RIFF') throw new WavError('缺少 RIFF 头，不是 WAV 文件');
  const waveId = buffer.toString('latin1', 8, 12);
  if (waveId !== 'WAVE') throw new WavError('RIFF 表单类型不是 WAVE');

  const riffSize = buffer.readUInt32LE(4);
  const end = Math.min(buffer.length, 8 + riffSize);
  const chunks = listChunks(buffer, 12, end);

  const fmtChunk = chunks.find((c) => c.id === 'fmt ');
  if (!fmtChunk) throw new WavError('缺少 fmt chunk');
  if (fmtChunk.size < 16) throw new WavError('fmt chunk 短于 16 字节，无法解析');

  const f = fmtChunk.dataOffset;
  const audioFormat = buffer.readUInt16LE(f);
  const numChannels = buffer.readUInt16LE(f + 2);
  const sampleRate = buffer.readUInt32LE(f + 4);
  const byteRate = buffer.readUInt32LE(f + 8);
  const blockAlign = buffer.readUInt16LE(f + 12);
  const bitsPerSample = buffer.readUInt16LE(f + 14);

  if (numChannels < 1 || numChannels > 32) {
    throw new WavError(`声道数 ${numChannels} 超出支持范围（1–32）`);
  }
  if (![8, 16, 24, 32].includes(bitsPerSample)) {
    throw new WavError(`位深 ${bitsPerSample} 不受支持（仅支持 8/16/24/32-bit）`);
  }
  if (blockAlign !== numChannels * (bitsPerSample / 8)) {
    throw new WavError(
      `blockAlign=${blockAlign} 与声道数/位深不符（期望 ${numChannels * (bitsPerSample / 8)}）`,
    );
  }
  if (byteRate !== sampleRate * blockAlign) {
    throw new WavError(`byteRate=${byteRate} 与采样率/blockAlign 不符`);
  }

  let formatTag = audioFormat;
  let channelMask = null;
  let subFormatCode = null;
  let validBitsPerSample = null;

  if (audioFormat === WAVE_FORMAT_EXTENSIBLE) {
    if (fmtChunk.size < WAVE_FORMAT_EXTENSIBLE_LENGTH) {
      throw new WavError('extensible fmt chunk 短于 40 字节');
    }
    validBitsPerSample = buffer.readUInt16LE(f + 16);
    channelMask = buffer.readUInt32LE(f + 20);
    const guid = buffer.subarray(f + 24, f + 40);
    // GUID 前两个字节就是子格式码（PCM=1 / FLOAT=3），其余 14 字节必须等于固定尾部。
    subFormatCode = guid.readUInt16LE(0);
    if (
      !guid.subarray(KSDATAFORMAT_SUBTYPE_TAIL_OFFSET).equals(KSDATAFORMAT_SUBTYPE_TAIL)
    ) {
      throw new WavError('extensible 子格式不是 PCM/IEEE-float 家族，无法处理');
    }
    formatTag = subFormatCode;
  }

  // PCM 整数（8/16/24/32-bit）按位深分派解码；浮点只支持 32-bit IEEE。
  if (formatTag !== WAVE_FORMAT_PCM) {
    if (formatTag !== WAVE_FORMAT_IEEE_FLOAT || bitsPerSample !== 32) {
      throw new WavError(
        `音频格式 ${audioFormat}（子格式 ${subFormatCode ?? 'n/a'}）/ ${bitsPerSample}-bit 不受支持`,
      );
    }
  }

  const dataChunk = chunks.find((c) => c.id === 'data');
  if (!dataChunk) throw new WavError('缺少 data chunk');
  const bytesPerSample = bitsPerSample / 8;
  const frameSize = numChannels * bytesPerSample;
  if (dataChunk.size % frameSize !== 0) {
    throw new WavError(
      `data 长度 ${dataChunk.size} 不是帧大小 ${frameSize} 的整数倍，文件可能被截断`,
    );
  }
  const numFrames = dataChunk.size / frameSize;
  const data = Buffer.from(
    buffer.buffer,
    buffer.byteOffset + dataChunk.dataOffset,
    dataChunk.size,
  );

  return {
    path,
    numChannels,
    sampleRate,
    bitsPerSample,
    bytesPerSample,
    frameSize,
    numFrames,
    audioFormat,
    formatTag,
    channelMask,
    validBitsPerSample,
    data,
    durationSec: numFrames / sampleRate,
  };
}

// ---- 单采样解码（分析用），全部归一化到 [-1, 1]（float 原值可能超出，按原样返回）----

export function decodeSample(buf, offset, bitsPerSample, formatTag) {
  if (formatTag === WAVE_FORMAT_IEEE_FLOAT && bitsPerSample === 32) {
    return buf.readFloatLE(offset);
  }
  switch (bitsPerSample) {
    case 8:
      // WAV 8-bit PCM 是无符号，中心 128。
      return (buf.readUInt8(offset) - 128) / 128;
    case 16:
      return buf.readInt16LE(offset) / 32768;
    case 24: {
      const raw = buf.readIntLE(offset, 3);
      return raw / 8388608;
    }
    case 32:
      return buf.readInt32LE(offset) / 2147483648;
    default:
      throw new WavError(`不支持的位深 ${bitsPerSample}`);
  }
}

// ---- 合成测试音时用的编码（仅支持整数 PCM 与 float32）----

export function encodeSample(value, format) {
  const info = FORMAT_INFO[format];
  if (!info) throw new WavError(`未知采样格式 ${format}`);
  const buf = Buffer.alloc(info.bitsPerSample / 8);
  if (info.code === WAVE_FORMAT_IEEE_FLOAT) {
    buf.writeFloatLE(value, 0);
    return buf;
  }
  switch (info.bitsPerSample) {
    case 8: {
      const v = Math.max(-1, Math.min(1, value));
      buf.writeUInt8(Math.round(v * 127 + 128), 0);
      break;
    }
    case 16: {
      const v = Math.max(-1, Math.min(1, value));
      buf.writeInt16LE(Math.round(v * 32767), 0);
      break;
    }
    case 24: {
      const v = Math.max(-1, Math.min(1, value));
      buf.writeIntLE(Math.round(v * 8388607), 0, 3);
      break;
    }
    case 32: {
      const v = Math.max(-1, Math.min(1, value));
      buf.writeInt32LE(Math.round(v * 2147483647), 0);
      break;
    }
    default:
      throw new WavError(`不支持的位深 ${info.bitsPerSample}`);
  }
  return buf;
}

// ---- 写出 WAV。给定声道掩码时写 extensible 头，否则按 PCM/float 写基础 fmt ----

function buildFmtChunk({ numChannels, sampleRate, bitsPerSample, formatTag, channelMask }) {
  const blockAlign = numChannels * (bitsPerSample / 8);
  const byteRate = sampleRate * blockAlign;
  const useExtensible = channelMask !== null;
  const fmtSize = useExtensible ? WAVE_FORMAT_EXTENSIBLE_LENGTH : 16;
  const chunk = Buffer.alloc(8 + fmtSize);
  chunk.write('fmt ', 0, 'latin1');
  chunk.writeUInt32LE(fmtSize, 4);
  const f = 8;
  chunk.writeUInt16LE(useExtensible ? WAVE_FORMAT_EXTENSIBLE : formatTag, f);
  chunk.writeUInt16LE(numChannels, f + 2);
  chunk.writeUInt32LE(sampleRate, f + 4);
  chunk.writeUInt32LE(byteRate, f + 8);
  chunk.writeUInt16LE(blockAlign, f + 12);
  chunk.writeUInt16LE(bitsPerSample, f + 14);
  if (useExtensible) {
    chunk.writeUInt16LE(bitsPerSample, f + 16); // wValidBitsPerSample
    chunk.writeUInt32LE(channelMask >>> 0, f + 20);
    // 子格式 GUID：前 2 字节为格式码，后 14 字节为固定尾部。
    chunk.writeUInt16LE(formatTag, f + 24);
    KSDATAFORMAT_SUBTYPE_TAIL.copy(chunk, f + 24 + KSDATAFORMAT_SUBTYPE_TAIL_OFFSET);
  }
  return chunk;
}

export async function writeWav(path, { data, numChannels, sampleRate, bitsPerSample, formatTag, channelMask }) {
  const fmt = buildFmtChunk({ numChannels, sampleRate, bitsPerSample, formatTag, channelMask });
  const dataHeader = Buffer.alloc(8);
  dataHeader.write('data', 0, 'latin1');
  dataHeader.writeUInt32LE(data.length, 4);
  const pad = data.length % 2 ? Buffer.from([0]) : Buffer.alloc(0);
  const riffSize = 4 + fmt.length + dataHeader.length + data.length + pad.length;
  const head = Buffer.alloc(12);
  head.write('RIFF', 0, 'latin1');
  head.writeUInt32LE(riffSize, 4);
  head.write('WAVE', 8, 'latin1');
  await writeFile(path, Buffer.concat([head, fmt, dataHeader, data, pad]));
}
