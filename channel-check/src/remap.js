// 导出与测试音合成。
// 重排只在原始字节层面按帧搬运，不做任何算术转换：采样格式、采样帧数、逐采样比特保持不变。

import { Buffer } from 'node:buffer';
import { encodeSample, FORMAT_INFO, WAVE_FORMAT_IEEE_FLOAT, WAVE_FORMAT_PCM, writeWav } from './wav.js';

// 按 assignment（目标位置 -> 源声道序号）生成重排后的 data。
// startFrame/frameCount 用于预听短段；默认整轨。
export function remapData(wav, assignment, options = {}) {
  const startFrame = options.startFrame ?? 0;
  const frameCount = options.frameCount ?? wav.numFrames - startFrame;
  if (startFrame < 0 || startFrame > wav.numFrames) {
    throw new RangeError(`起始帧 ${startFrame} 越界（共 ${wav.numFrames} 帧）`);
  }
  if (frameCount < 0 || startFrame + frameCount > wav.numFrames) {
    throw new RangeError(
      `导出区间越界：${startFrame}+${frameCount}，文件仅 ${wav.numFrames} 帧`,
    );
  }
  if (assignment.length !== wav.numChannels) {
    throw new RangeError('重排计划声道数与文件不符');
  }

  const n = wav.numChannels;
  const bps = wav.bytesPerSample;
  const out = Buffer.alloc(frameCount * wav.frameSize);
  const srcBase = startFrame * wav.frameSize;

  for (let f = 0; f < frameCount; f += 1) {
    const inFrame = srcBase + f * wav.frameSize;
    const outFrame = f * wav.frameSize;
    for (let targetCh = 0; targetCh < n; targetCh += 1) {
      const sourceCh = assignment[targetCh].sourceIndex;
      wav.data.copy(
        out,
        outFrame + targetCh * bps,
        inFrame + sourceCh * bps,
        inFrame + (sourceCh + 1) * bps,
      );
    }
  }
  return out;
}

export async function exportRemap(wav, plan, outputPath, options = {}) {
  const data = remapData(wav, plan.assignment, options);
  await writeWav(outputPath, {
    data,
    numChannels: wav.numChannels,
    sampleRate: wav.sampleRate,
    bitsPerSample: wav.bitsPerSample,
    formatTag: wav.formatTag,
    // 目标布局已核对，才把对应掩码写回；绝不写猜测出来的标签。
    channelMask: plan.targetMask,
  });
  return {
    outputPath,
    frames: data.length / wav.frameSize,
    bitsPerSample: wav.bitsPerSample,
    formatTag: wav.formatTag,
    targetMask: plan.targetMask,
  };
}

// ---- 内置测试音：每个声道独立频率的正弦，按声道轮流发声（其它声道为 0）----
// 听感上：第 N 个扬声器发声时，对照打印表即可知道该物理扬声器对应文件里的第几声道。

export const DEFAULT_TONE_FREQUENCIES = [200, 260, 330, 410, 500, 630, 760, 900];

export function buildToneData({
  numChannels,
  sampleRate,
  format = 's16',
  secondsPerChannel = 1.0,
  fadeSec = 0.02,
  frequencies = DEFAULT_TONE_FREQUENCIES,
  amplitude = 0.5,
}) {
  const info = FORMAT_INFO[format];
  if (!info) throw new Error(`未知采样格式 ${format}`);
  if (numChannels > frequencies.length) {
    throw new Error(`内置测试音最多支持 ${frequencies.length} 个声道`);
  }
  const framesPerChannel = Math.round(secondsPerChannel * sampleRate);
  const totalFrames = framesPerChannel * numChannels;
  const bps = info.bitsPerSample / 8;
  const data = Buffer.alloc(totalFrames * numChannels * bps);
  const fadeFrames = Math.max(1, Math.round(fadeSec * sampleRate));

  for (let ch = 0; ch < numChannels; ch += 1) {
    const freq = frequencies[ch % frequencies.length];
    for (let k = 0; k < framesPerChannel; k += 1) {
      const frameIndex = ch * framesPerChannel + k;
      // 淡入淡出，避免爆音。
      let gain = 1;
      if (k < fadeFrames) gain = k / fadeFrames;
      if (k > framesPerChannel - fadeFrames) gain = (framesPerChannel - k) / fadeFrames;
      const value = amplitude * gain * Math.sin((2 * Math.PI * freq * k) / sampleRate);
      for (let target = 0; target < numChannels; target += 1) {
        const offset = (frameIndex * numChannels + target) * bps;
        const sample = target === ch ? encodeSample(value, format) : encodeSample(0, format);
        sample.copy(data, offset);
      }
    }
  }
  return {
    data,
    totalFrames,
    formatTag: info.code === WAVE_FORMAT_IEEE_FLOAT ? WAVE_FORMAT_IEEE_FLOAT : WAVE_FORMAT_PCM,
    bitsPerSample: info.bitsPerSample,
    schedule: Array.from({ length: numChannels }, (_, ch) => ({
      channelIndex: ch,
      frequencyHz: frequencies[ch % frequencies.length],
      startSec: (ch * framesPerChannel) / sampleRate,
      endSec: ((ch + 1) * framesPerChannel) / sampleRate,
    })),
  };
}

export async function writeToneFile(path, { numChannels, sampleRate, format, channelMask, ...rest }) {
  const built = buildToneData({ numChannels, sampleRate, format, ...rest });
  await writeWav(path, {
    data: built.data,
    numChannels,
    sampleRate,
    bitsPerSample: built.bitsPerSample,
    formatTag: built.formatTag,
    channelMask: channelMask ?? null,
  });
  return built;
}
