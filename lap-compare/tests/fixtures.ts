/**
 * Test fixtures: small, fully synthetic tracks built in code so each test can
 * control progress, speed and gate placement exactly.
 */

import type { TrackData, TrackSample } from '../src/track.js';

export interface SquareTrackOptions {
  /** Side length in metres. */
  readonly side?: number;
  /** Sector progress positions along the loop, 0 < s < 4 * side. */
  readonly sectors?: readonly number[];
}

/**
 * A square loop, listed clockwise: bottom side heads east, right side heads
 * south, top side heads west, left side heads north. The start/finish line
 * sits at the middle of the bottom side.
 */
export function squareTrack(options: SquareTrackOptions = {}): TrackData {
  const side = options.side ?? 100;
  const corner = [
    { x: 0, y: 0 },
    { x: side, y: 0 },
    { x: side, y: -side },
    { x: 0, y: -side },
    { x: 0, y: 0 },
  ];
  const centreLine: { x: number; y: number }[] = [];
  for (let edge = 0; edge < 4; edge += 1) {
    const from = corner[edge]!;
    const to = corner[edge + 1]!;
    for (let step = 0; step < side; step += 1) {
      centreLine.push({
        x: from.x + ((to.x - from.x) * step) / side,
        y: from.y + ((to.y - from.y) * step) / side,
      });
    }
  }
  centreLine.push({ x: 0, y: 0 });

  const sectorProgress = options.sectors ?? [side / 2, side * 1.5, side * 2.5, side * 3.5];
  const at = (s: number): { x: number; y: number; nx: number; ny: number } => squarePoint(side, s);
  const sectors = sectorProgress.map((s, index) => {
    const point = at(s);
    return {
      id: `S${index + 1}`,
      from: { x: point.x - point.nx * 5, y: point.y - point.ny * 5 },
      to: { x: point.x + point.nx * 5, y: point.y + point.ny * 5 },
    };
  });
  const start = at(0);
  return {
    name: 'Square test track',
    unit: 'm',
    centreLine,
    startFinish: {
      from: { x: start.x - start.nx * 5, y: start.y - start.ny * 5 },
      to: { x: start.x + start.nx * 5, y: start.y + start.ny * 5 },
    },
    sectors,
  };
}

/** Point, tangent and left normal at progress s on the square loop. */
export function squarePoint(side: number, s: number): { x: number; y: number; tx: number; ty: number; nx: number; ny: number } {
  const total = side * 4;
  const wrapped = ((s % total) + total) % total;
  const edge = Math.min(3, Math.floor(wrapped / side));
  const along = wrapped - edge * side;
  const ratio = along / side;
  const x = [0, side, side, 0][edge]!;
  const y = [0, 0, -side, -side][edge]!;
  const dx = [side, 0, -side, 0][edge]!;
  const dy = [0, -side, 0, side][edge]!;
  return {
    x: x + dx * ratio,
    y: y + dy * ratio,
    tx: dx / side,
    ty: dy / side,
    // Left normal of the running direction.
    nx: -dy / side,
    ny: dx / side,
  };
}

export interface DriveOptions {
  /** Progress values, one per sample. Determines both position and order. */
  readonly progress: readonly number[];
  /** Timestamps in milliseconds, one per sample. */
  readonly times: readonly number[];
  readonly side?: number;
  /** Lateral offset from the centre line in world units, per sample progress. */
  readonly offset?: (s: number) => number;
}

/** Build recorded positions from a progress series. */
export function driveSamples(options: DriveOptions): TrackSample[] {
  const side = options.side ?? 100;
  const offset = options.offset ?? (() => 0);
  if (options.progress.length !== options.times.length) throw new Error('progress and times must align');
  return options.progress.map((s, index) => {
    const point = squarePoint(side, s);
    const lateral = offset(s);
    return {
      t: options.times[index]!,
      x: point.x + point.nx * lateral,
      y: point.y + point.ny * lateral,
    };
  });
}

/** Constant-speed progress series around a square loop, starting behind the line. */
export function constantSpeedLap(options: {
  readonly side?: number;
  readonly speed?: number;
  readonly interval?: number;
  readonly from?: number;
  readonly to?: number;
  readonly startTime?: number;
}): { progress: number[]; times: number[] } {
  const side = options.side ?? 100;
  const total = side * 4;
  const speed = options.speed ?? 20;
  const interval = options.interval ?? 100;
  const from = options.from ?? -20;
  const to = options.to ?? total + 20;
  const startTime = options.startTime ?? 0;
  const progress: number[] = [];
  const times: number[] = [];
  let t = startTime;
  for (let s = from; s <= to + 1e-9; s += (speed * interval) / 1000) {
    progress.push(s);
    times.push(t);
    t += interval;
  }
  return { progress, times };
}
