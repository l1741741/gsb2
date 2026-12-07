import type { FrameSample, LipTrack, PoseBlend, Shot } from './types.js';
import type { FrameOwner } from './frames.js';
import { roundTo } from './time.js';

const EXPORT_DIGITS = 6;

export interface FrameExport {
  schema: 'gsb2-lipsync-frames/1';
  generatedNote: string;
  owner: {
    kind: 'track' | 'shot';
    id: string;
    durationMs: number;
    fps: number;
    /** 镜头片段专用的时间映射与切点姿势；完整源轨不含该字段。 */
    shot?: {
      sourceStartMs: number;
      sourceEndMs: number;
      newStartMs: number;
      head: PoseBlend;
      tail: PoseBlend;
    };
  };
  /** 固定权重列顺序，每帧 weights 按此列写出。 */
  visemeKeys: string[];
  /** 采样规则说明，预览逐帧与本导出共用同一规则。 */
  samplingRule: {
    frameTimeMs: 'frame * 1000 / fps';
    originMs: number;
    clampOvershootToEnd: boolean;
  };
  frames: Array<{
    frame: number;
    localMs: number;
    sourceMs: number;
    dominantViseme: string;
    closureLocked: boolean;
    weights: number[];
  }>;
}

function roundedWeights(sample: FrameSample, keys: string[]): number[] {
  return keys.map((key) => roundTo(sample.weights[key] ?? 0, EXPORT_DIGITS));
}

/** 把统一采样结果序列化为可落盘的导出结构（权重保留 6 位小数）。 */
export function buildFrameExport(
  owner: FrameOwner,
  fps: number,
  samples: FrameSample[],
  shot?: Shot,
): FrameExport {
  const frames = samples.map((sample) => ({
    frame: sample.frame,
    localMs: roundTo(sample.localMs, EXPORT_DIGITS),
    sourceMs: roundTo(sample.sourceMs, EXPORT_DIGITS),
    dominantViseme: sample.dominantViseme,
    closureLocked: sample.closureLocked,
    weights: roundedWeights(sample, owner.visemeKeys),
  }));
  return {
    schema: 'gsb2-lipsync-frames/1',
    generatedNote: '帧时间 = 帧号 * 1000 / fps；sourceMs 为对应源轨道毫秒时间。',
    owner: {
      kind: owner.kind,
      id: owner.id,
      durationMs: owner.durationMs,
      fps,
      ...(shot
        ? {
            shot: {
              sourceStartMs: shot.sourceStartMs,
              sourceEndMs: shot.sourceEndMs,
              newStartMs: shot.newStartMs,
              head: shot.head,
              tail: shot.tail,
            },
          }
        : {}),
    },
    visemeKeys: owner.visemeKeys,
    samplingRule: {
      frameTimeMs: 'frame * 1000 / fps',
      originMs: shot?.newStartMs ?? 0,
      clampOvershootToEnd: true,
    },
    frames,
  };
}

/** 供报告/预览使用的轨道摘要。 */
export function describeTrack(track: LipTrack): {
  characterId: string;
  durationMs: number;
  visemeKeys: string[];
  closureVisemes: string[];
} {
  return {
    characterId: track.characterId,
    durationMs: track.durationMs,
    visemeKeys: track.visemeKeys,
    closureVisemes: track.visemeKeys.filter(
      (key) => track.poseTable.poses[key]?.closed === true,
    ),
  };
}
