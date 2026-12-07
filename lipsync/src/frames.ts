import type { FrameSample, LipTrack, PoseBlend, Shot } from './types.js';
import { frameToMs } from './time.js';
import { sampleBlend, sampleWeights } from './weights.js';
import { sampleShotBlend, sampleShotWeights, shotToSourceMs } from './shot.js';

/** 被采样的时间轴：完整源轨，或一个镜头片段。 */
export interface FrameOwner {
  kind: 'track' | 'shot';
  id: string;
  /** 本地时间原点（重设起点的镜头为 newStartMs，完整源轨为 0）。 */
  originMs: number;
  durationMs: number;
  /** 本地时间 -> 源轨道时间。 */
  toSourceMs: (localMs: number) => number;
  /** 本地时间 -> 归一化权重。 */
  weightsAt: (localMs: number) => Record<string, number>;
  /** 本地时间 -> 姿势混合（含合唇锁标记）。 */
  blendAt: (localMs: number) => PoseBlend;
  visemeKeys: string[];
}

export function trackFrameOwner(track: LipTrack): FrameOwner {
  return {
    kind: 'track',
    id: track.characterId,
    originMs: 0,
    durationMs: track.durationMs,
    toSourceMs: (localMs) => localMs,
    weightsAt: (localMs) => sampleWeights(track, localMs),
    blendAt: (localMs) => sampleBlend(track, localMs),
    visemeKeys: track.visemeKeys,
  };
}

export function shotFrameOwner(shot: Shot): FrameOwner {
  return {
    kind: 'shot',
    id: shot.id,
    originMs: shot.newStartMs,
    durationMs: shot.durationMs,
    toSourceMs: (localMs) => shotToSourceMs(shot, localMs),
    weightsAt: (localMs) => sampleShotWeights(shot, localMs),
    blendAt: (localMs) => sampleShotBlend(shot, localMs),
    visemeKeys: shot.track.visemeKeys,
  };
}

/** 覆盖一段时长所需的帧数（帧 N 位于本地 originMs + N * 1000 / fps）。 */
export function frameCountFor(durationMs: number, fps: number): number {
  if (!Number.isFinite(fps) || fps <= 0) {
    throw new RangeError(`fps 必须为正数，收到: ${fps}`);
  }
  return Math.ceil((durationMs * fps) / 1000);
}

/**
 * 全工程唯一的逐帧采样规则，预览与文件导出共用本函数：
 * 帧 N 的采样时间固定为 originMs + N * 1000 / fps 毫秒。
 * 末帧若越过片段结束时刻，则钳制到结束时刻，保证首尾姿势都能被记录。
 */
export function sampleFrames(owner: FrameOwner, fps: number): FrameSample[] {
  if (!Number.isFinite(fps) || fps <= 0) {
    throw new RangeError(`fps 必须为正数，收到: ${fps}`);
  }
  const count = frameCountFor(owner.durationMs, fps);
  const endMs = owner.originMs + owner.durationMs;
  const samples: FrameSample[] = [];
  for (let frame = 0; frame < count; frame++) {
    let localMs = owner.originMs + frameToMs(frame, fps);
    if (localMs > endMs) localMs = endMs;
    const sourceMs = owner.toSourceMs(localMs);
    const blend = owner.blendAt(localMs);
    samples.push({
      frame,
      fps,
      localMs,
      sourceMs,
      dominantViseme: blend.dominantViseme,
      closureLocked: blend.closureLocked,
      weights: blend.weights,
    });
  }
  return samples;
}
