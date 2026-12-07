import type { LipTrack, PoseBlend, Shot, ShotInput } from './types.js';
import { sampleBlend, sampleWeights } from './weights.js';

function validateShot(input: ShotInput, track: LipTrack): void {
  if (!input.id) throw new TypeError('shot.id 不能为空');
  if (!(input.sourceStartMs >= 0)) {
    throw new RangeError(`shot ${input.id}: sourceStartMs 不能为负`);
  }
  if (input.sourceEndMs <= input.sourceStartMs) {
    throw new RangeError(`shot ${input.id}: sourceEndMs 必须大于 sourceStartMs`);
  }
  if (input.sourceEndMs > track.durationMs) {
    throw new RangeError(
      `shot ${input.id}: sourceEndMs ${input.sourceEndMs} 超出轨道长度 ${track.durationMs}`,
    );
  }
  if (input.newStartMs !== undefined && input.newStartMs < 0) {
    throw new RangeError(`shot ${input.id}: newStartMs 不能为负`);
  }
}

/** 片段本地时间 -> 源轨道时间。 */
export function shotToSourceMs(shot: Shot, localMs: number): number {
  return shot.sourceStartMs + (localMs - shot.newStartMs);
}

/** 源轨道时间 -> 片段本地时间。 */
export function shotToLocalMs(shot: Shot, sourceMs: number): number {
  return shot.newStartMs + (sourceMs - shot.sourceStartMs);
}

/**
 * 从原轨道裁出一个镜头并可重设起点。
 * 片段不复制权重数据，而是持有源轨道的时间映射：
 * 任意本地时间都先换算回源时间再查询，因此同一源时间点的权重与源轨道逐位相等。
 * 首尾额外记录切点处源轨道姿势，保证从半句切入时画面仍有确定姿势。
 */
export function cutShot(track: LipTrack, input: ShotInput): Shot {
  validateShot(input, track);
  const newStartMs = input.newStartMs ?? 0;
  const head: PoseBlend = sampleBlend(track, input.sourceStartMs);
  const tail: PoseBlend = sampleBlend(track, input.sourceEndMs);
  return {
    id: input.id,
    track,
    sourceStartMs: input.sourceStartMs,
    sourceEndMs: input.sourceEndMs,
    newStartMs,
    durationMs: input.sourceEndMs - input.sourceStartMs,
    head,
    tail,
  };
}

/** 在片段本地时间上取权重（内部换算到源时间，规则与源轨道完全一致）。 */
export function sampleShotWeights(shot: Shot, localMs: number): Record<string, number> {
  return sampleWeights(shot.track, shotToSourceMs(shot, localMs));
}

/** 在片段本地时间上取姿势混合。 */
export function sampleShotBlend(shot: Shot, localMs: number): PoseBlend {
  return sampleBlend(shot.track, shotToSourceMs(shot, localMs));
}
