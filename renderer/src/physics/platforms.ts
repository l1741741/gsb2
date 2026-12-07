import type { MotionSegment, PlatformDefinition, PlatformId, PlatformPose } from './types.ts';

export type { PlatformPose };

const EPSILON = 1e-9;

function assertFinite(value: number, name: string): number {
  if (!Number.isFinite(value)) throw new TypeError(`${name} must be a finite number`);
  return value;
}

function assertNonNegative(value: number, name: string): number {
  assertFinite(value, name);
  if (value < 0) throw new RangeError(`${name} must be non-negative`);
  return value;
}

function validateMotion(platform: PlatformDefinition): readonly MotionSegment[] {
  const motion = platform.motion ?? [];
  if (!Array.isArray(motion)) throw new TypeError(`${platform.id}.motion must be an array`);
  for (const [index, segment] of motion.entries()) {
    if (!segment || typeof segment !== 'object') {
      throw new TypeError(`${platform.id}.motion[${index}] must be an object`);
    }
    const duration = assertFinite(segment.duration, `${platform.id}.motion[${index}].duration`);
    if (duration <= 0) throw new RangeError(`${platform.id}.motion[${index}].duration must be positive`);
    assertFinite(segment.toX, `${platform.id}.motion[${index}].toX`);
    assertFinite(segment.toY, `${platform.id}.motion[${index}].toY`);
  }
  return motion;
}

/** A platform definition validated once, then evaluated at arbitrary times. */
export class PlatformTrack {
  readonly id: PlatformId;
  readonly width: number;
  readonly height: number;
  readonly startX: number;
  readonly startY: number;
  readonly motion: readonly MotionSegment[];
  /** Absolute time at which each motion segment starts. */
  readonly segmentStartTimes: readonly number[];
  readonly endTime: number;

  constructor(definition: PlatformDefinition) {
    if (!definition || typeof definition !== 'object') throw new TypeError('platform must be an object');
    if (typeof definition.id !== 'string' || definition.id.length === 0) {
      throw new TypeError('platform id must be a non-empty string');
    }
    this.id = definition.id;
    this.width = assertNonNegative(definition.width, `${this.id}.width`);
    this.height = assertNonNegative(definition.height, `${this.id}.height`);
    this.startX = assertFinite(definition.x, `${this.id}.x`);
    this.startY = assertFinite(definition.y, `${this.id}.y`);
    this.motion = validateMotion(definition);

    const times: number[] = [];
    let cursor = 0;
    for (const segment of this.motion) {
      times.push(cursor);
      cursor += segment.duration;
    }
    this.segmentStartTimes = times;
    this.endTime = cursor;
  }

  /**
   * Position of the platform at `time`. Between segment boundaries the motion
   * is linear, which is what lets landings be solved rather than sampled.
   */
  poseAt(time: number): PlatformPose {
    assertFinite(time, 'time');
    if (time < 0) throw new RangeError('time must be non-negative');

    let x = this.startX;
    let y = this.startY;
    let vx = 0;
    let vy = 0;
    let segmentIndex: number | null = null;
    let segmentStartTime: number | null = null;
    let segmentEndTime: number | null = null;

    for (const [index, segment] of this.motion.entries()) {
      const startTime = this.segmentStartTimes[index]!;
      const endTime = startTime + segment.duration;
      if (time >= endTime - EPSILON) {
        x = segment.toX;
        y = segment.toY;
        continue;
      }
      if (time >= startTime - EPSILON) {
        const progress = Math.min(Math.max((time - startTime) / segment.duration, 0), 1);
        const fromX = x;
        const fromY = y;
        x = fromX + (segment.toX - fromX) * progress;
        y = fromY + (segment.toY - fromY) * progress;
        vx = (segment.toX - fromX) / segment.duration;
        vy = (segment.toY - fromY) / segment.duration;
        segmentIndex = index;
        segmentStartTime = startTime;
        segmentEndTime = endTime;
      }
      break;
    }

    return {
      id: this.id,
      x,
      y,
      width: this.width,
      height: this.height,
      vx,
      vy,
      segmentIndex,
      segmentStartTime,
      segmentEndTime,
    };
  }
}

export function createTracks(platforms: readonly PlatformDefinition[]): PlatformTrack[] {
  if (!Array.isArray(platforms)) throw new TypeError('platforms must be an array');
  const seen = new Set<PlatformId>();
  return platforms.map((definition) => {
    const track = new PlatformTrack(definition);
    if (seen.has(track.id)) throw new Error(`duplicate platform id: ${track.id}`);
    seen.add(track.id);
    return track;
  });
}
