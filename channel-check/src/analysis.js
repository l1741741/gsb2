// 流式电平分析：单遍扫描 data，逐帧解码，不缓存整轨浮点数据。
// 指标：峰值（线性/dBFS）、RMS 电平（dBFS）、长静音区段、声道对相关系数（含反相提示）。
// 注意：相关系数只作为人工核对线索，静音声道不会被赋予任何布局身份。

import { decodeSample, WAVE_FORMAT_IEEE_FLOAT } from './wav.js';

export const DEFAULT_SILENCE_DB = -60;
export const DEFAULT_MIN_SILENCE_SEC = 1.0;

export function dbFromAmplitude(value) {
  if (value <= 0) return -Infinity;
  return 20 * Math.log10(value);
}

export function analyze(wav, options = {}) {
  const silenceDb = options.silenceDb ?? DEFAULT_SILENCE_DB;
  const minSilenceSec = options.minSilenceSec ?? DEFAULT_MIN_SILENCE_SEC;
  const silenceThreshold = 10 ** (silenceDb / 20);
  const minSilenceFrames = Math.max(1, Math.ceil(minSilenceSec * wav.sampleRate));

  const n = wav.numChannels;
  const stats = Array.from({ length: n }, () => ({
    peak: 0,
    sumSq: 0,
    // 静音游程状态
    inSilence: false,
    runStart: 0,
    silenceRuns: [],
  }));

  // 仅为能量足够的声道对保存相关系数累加量，避免 n 很大时无谓计算。
  const pairs = [];
  for (let i = 0; i < n; i += 1) {
    for (let j = i + 1; j < n; j += 1) {
      pairs.push({ i, j, sxx: 0, syy: 0, sxy: 0, usable: true });
    }
  }

  const frame = new Float64Array(n);
  const { data, frameSize, bytesPerSample, bitsPerSample, formatTag, numFrames } = wav;

  for (let frameIndex = 0; frameIndex < numFrames; frameIndex += 1) {
    const frameBase = frameIndex * frameSize;
    for (let ch = 0; ch < n; ch += 1) {
      const v = decodeSample(data, frameBase + ch * bytesPerSample, bitsPerSample, formatTag);
      frame[ch] = v;
      const s = stats[ch];
      const abs = Math.abs(v);
      if (abs > s.peak) s.peak = abs;
      s.sumSq += v * v;
      const quiet = abs <= silenceThreshold;
      if (quiet && !s.inSilence) {
        s.inSilence = true;
        s.runStart = frameIndex;
      } else if (!quiet && s.inSilence) {
        // 静音区间为 [runStart, frameIndex)：frameIndex 是第一个恢复信号的帧。
        if (frameIndex - s.runStart >= minSilenceFrames) {
          s.silenceRuns.push({ startFrame: s.runStart, endFrame: frameIndex });
        }
        s.inSilence = false;
      }
    }
    for (const p of pairs) {
      if (!p.usable) continue;
      const x = frame[p.i];
      const y = frame[p.j];
      p.sxx += x * x;
      p.syy += y * y;
      p.sxy += x * y;
    }
  }

  // 收尾仍在进行的静音段。
  for (let ch = 0; ch < n; ch += 1) {
    const s = stats[ch];
    if (s.inSilence && numFrames - s.runStart >= minSilenceFrames) {
      s.silenceRuns.push({ startFrame: s.runStart, endFrame: numFrames });
    }
    delete s.inSilence;
    delete s.runStart;
  }

  const channels = stats.map((s, ch) => ({
    index: ch,
    peak: s.peak,
    peakDb: dbFromAmplitude(s.peak),
    rms: Math.sqrt(s.sumSq / Math.max(1, numFrames)),
    rmsDb: dbFromAmplitude(Math.sqrt(s.sumSq / Math.max(1, numFrames))),
    fullySilent: s.peak <= silenceThreshold,
    silenceRuns: s.silenceRuns.map((r) => ({
      ...r,
      startSec: r.startFrame / wav.sampleRate,
      endSec: r.endFrame / wav.sampleRate,
      durationSec: (r.endFrame - r.startFrame) / wav.sampleRate,
    })),
  }));

  const correlations = pairs.map((p) => {
    const denom = Math.sqrt(p.sxx * p.syy);
    if (denom === 0) {
      return { a: p.i, b: p.j, r: null, note: '至少一方无能量，无法计算' };
    }
    const r = p.sxy / denom;
    let hint = '弱相关';
    if (r <= -0.9) hint = '强负相关：疑似反相（极性反转），请重点核对接线';
    else if (r >= 0.9) hint = '强正相关：内容高度一致（可能为同源/对声道），仅作线索';
    else if (r <= -0.7) hint = '较明显负相关，存在反相可能';
    else if (r >= 0.7) hint = '较明显正相关';
    return { a: p.i, b: p.j, r, hint };
  });

  return {
    sampleRate: wav.sampleRate,
    numFrames,
    numChannels: n,
    durationSec: numFrames / wav.sampleRate,
    silenceDb,
    minSilenceSec,
    floatSamples: formatTag === WAVE_FORMAT_IEEE_FLOAT,
    channels,
    correlations,
  };
}
