// Ducking gain envelope.
//
// The envelope is a piecewise curve defined in *absolute timeline seconds* and
// then sampled once onto the export's frame grid. A preview is a slice of that
// already-sampled grid, never a re-render starting at its own t=0, so a window
// that starts mid-region carries exactly the export's gain.
//
// Per merged region [start, end) the shape is:
//
//   attack   0 dB -> depthDb, linear, over `attack` seconds from `start`
//   hold     stay at depthDb until `end + hold`
//   release  depthDb -> 0 dB, linear, over `release` seconds after the hold
//
// If `attack` is longer than the region + hold, the ramp does not reach the
// requested depth before the hold ends. In that case the release starts from
// whatever level the attack reached, so the curve stays continuous and is never
// deeper than `depthDb`. If two shaped regions overlap after padding, the lower
// gain wins — overlapping shapes never sum.
//
// Sub-frame edge handling: the envelope is evaluated per source frame, so the
// first frame at or after `start` is already partially ducked if `attack` falls
// inside that frame. This is what makes the processed bed sample-locked to the
// narration track instead of merely close.

import { mergeIntervals } from './intervals.js';

export class EnvelopeError extends Error {
  constructor(message) {
    super(message);
    this.name = 'EnvelopeError';
  }
}

function boundedNumber(value, name, { min, max = Infinity } = {}) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new EnvelopeError(`${name} must be a finite number`);
  }
  if (value < min || value > max) {
    throw new EnvelopeError(`${name} must be between ${min} and ${max === Infinity ? '+Infinity' : max}`);
  }
  return value;
}

export const MAX_DEPTH_DB = 120;
export const MAX_TIME_SECONDS = 30;

/**
 * Validate and fill ducking options. `depthDb` is a negative number of dB (0 is
 * "no ducking"); attack/hold/release are non-negative seconds.
 */
export function normaliseOptions(options = {}) {
  return {
    depthDb: boundedNumber(options.depthDb ?? -14, 'depthDb', { min: -MAX_DEPTH_DB, max: 0 }),
    attack: boundedNumber(options.attack ?? 0.02, 'attack', { min: 0, max: MAX_TIME_SECONDS }),
    hold: boundedNumber(options.hold ?? 0.25, 'hold', { min: 0, max: MAX_TIME_SECONDS }),
    release: boundedNumber(options.release ?? 0.35, 'release', { min: 0, max: MAX_TIME_SECONDS }),
  };
}

export function dbToLinear(db) {
  return 10 ** (db / 20);
}

export function linearToDb(linear) {
  if (!(linear > 0)) return -Infinity;
  return 20 * Math.log10(linear);
}

/**
 * The level the attack ramp reaches at `seconds` (which is never before the
 * region start). At or after start+attack it is the floor.
 */
function attackRamp(seconds, region, opts, floor) {
  if (opts.attack <= 0) return floor;
  const progress = (seconds - region.start) / opts.attack;
  if (progress >= 1) return floor;
  return 1 + (floor - 1) * Math.max(0, progress);
}

/**
 * Linear gain at an absolute time for one merged region.
 *
 * @param {number} seconds absolute export time
 * @param {{start:number,end:number}} region merged region
 * @param {object} opts normalised options
 */
export function regionGainAt(seconds, region, opts) {
  const { depthDb, attack, hold, release } = opts;
  const floor = dbToLinear(depthDb);
  if (depthDb === 0) return 1;
  if (seconds < region.start) return 1;

  const attackEnd = region.start + attack;
  const plateauEnd = region.end + hold;

  if (seconds < attackEnd) return attackRamp(seconds, region, opts, floor);
  if (seconds <= plateauEnd && attackEnd <= plateauEnd) return floor;

  // Release begins at the hold end — or, when a long attack runs past the hold,
  // at the attack end — from whatever level the curve reached there, so the
  // curve stays continuous and never goes deeper than the floor.
  const releaseStart = Math.max(plateauEnd, attackEnd);
  if (seconds < releaseStart) return floor;
  const startGain = Math.min(floor, attackRamp(releaseStart, region, opts, floor));
  const releaseEnd = releaseStart + release;
  if (seconds < releaseEnd) {
    if (release <= 0) return 1;
    return startGain + (1 - startGain) * ((seconds - releaseStart) / release);
  }
  return 1;
}

/**
 * Linear gain at an absolute time across all regions. The minimum wins, so
 * regions whose padded shapes overlap never duck twice.
 */
export function gainAt(seconds, regions, options) {
  const opts = normaliseOptions(options);
  let gain = 1;
  for (const region of regions) {
    const value = regionGainAt(seconds, region, opts);
    if (value < gain) gain = value;
  }
  return gain;
}

/**
 * Last second at which a merged region's envelope is below 0 dB. Normally this
 * is `end + hold + release`; when the attack outlasts the speech + hold it is
 * `start + attack + release` instead, because the release is shifted.
 */
export function shapedEndSeconds(region, opts) {
  const releaseStart = Math.max(region.end + opts.hold, region.start + opts.attack);
  return releaseStart + opts.release;
}

/**
 * Build the per-frame gain curve for the whole export timeline.
 *
 * @param {number} frames    export frames (longer of the two tracks)
 * @param {number} sampleRate
 * @param {Array}  intervals raw narration intervals
 * @param {object} [options] depthDb / attack / hold / release
 */
export function buildEnvelope(frames, sampleRate, intervals, options = {}) {
  if (!Number.isInteger(frames) || frames < 0) throw new EnvelopeError('frames must be a non-negative integer');
  if (!Number.isFinite(sampleRate) || sampleRate <= 0) throw new EnvelopeError('sampleRate must be a positive number');
  const opts = normaliseOptions(options);

  // Overlap merge and hold bridge happen here, before any shaping: one region
  // means one attack, however many source intervals it covers.
  const regions = mergeIntervals(intervals, { bridge: opts.hold });
  const gains = new Float64Array(frames);
  gains.fill(1);
  const floor = dbToLinear(opts.depthDb);

  for (const region of regions) {
    const firstFrame = Math.max(0, Math.floor(region.start * sampleRate));
    const lastFrame = Math.min(frames, Math.ceil(shapedEndSeconds(region, opts) * sampleRate));
    for (let frame = firstFrame; frame < lastFrame; frame += 1) {
      const value = regionGainAt(frame / sampleRate, region, opts);
      if (value < gains[frame]) gains[frame] = value;
    }
  }

  let minGain = 1;
  for (let frame = 0; frame < frames; frame += 1) {
    if (gains[frame] < minGain) minGain = gains[frame];
  }

  return {
    gains,
    regions,
    options: opts,
    sampleRate,
    frames,
    duration: frames / sampleRate,
    minGain,
    maxGain: 1,
    achievedDepthDb: linearToDb(minGain),
    floorGain: floor,
  };
}

/**
 * View an envelope through an absolute frame window. Timing is preserved: the
 * returned object reports its own offset so callers can map a local sample back
 * to the export (`exportFrame = offsetFrames + localFrame`).
 */
export function sliceEnvelope(envelope, startFrame, endFrame) {
  if (!Number.isInteger(startFrame) || startFrame < 0) throw new EnvelopeError('startFrame must be a non-negative integer');
  if (!Number.isInteger(endFrame) || endFrame < startFrame || endFrame > envelope.frames) {
    throw new EnvelopeError('endFrame must lie within [startFrame, envelope.frames]');
  }
  return {
    ...envelope,
    gains: envelope.gains.subarray(startFrame, endFrame),
    frames: endFrame - startFrame,
    offsetFrames: startFrame,
    offsetSeconds: startFrame / envelope.sampleRate,
    startFrame,
    endFrame,
  };
}

/**
 * Fixed-width columns for plotting. Column i covers [i*step, (i+1)*step) and
 * reports both the minimum and maximum gain seen there; the minimum is what an
 * ear hears as "how far down is it" in that window.
 */
export function envelopeColumns(envelope, step = 0.01) {
  if (!Number.isFinite(step) || step <= 0) throw new EnvelopeError('step must be positive');
  if (envelope.frames === 0) return [];
  const stepFrames = Math.max(1, Math.round(step * envelope.sampleRate));
  const columns = [];
  for (let startFrame = 0; startFrame < envelope.frames; startFrame += stepFrames) {
    const endFrame = Math.min(envelope.frames, startFrame + stepFrames);
    let min = Infinity;
    let max = -Infinity;
    for (let frame = startFrame; frame < endFrame; frame += 1) {
      const gain = envelope.gains[frame];
      if (gain < min) min = gain;
      if (gain > max) max = gain;
    }
    columns.push({
      start: startFrame / envelope.sampleRate,
      end: endFrame / envelope.sampleRate,
      minGain: min,
      maxGain: max,
      minDb: linearToDb(min),
      maxDb: linearToDb(max),
    });
  }
  return columns;
}

/**
 * Attack / hold / release segments with absolute times. Used to annotate the
 * plot and to assert in tests that a merged region has exactly one attack.
 *
 * The segment boundaries mirror regionGainAt(): if the attack has not reached
 * the floor by the hold end, the hold band is absent and the release starts
 * from the partially-ducked level (`fromDb` reflects that).
 */
export function envelopeSegments(envelope) {
  const { sampleRate, options, regions, frames } = envelope;
  const total = frames / sampleRate;
  const segments = [];
  if (options.depthDb === 0) return segments;
  const floor = dbToLinear(options.depthDb);
  for (const [index, region] of regions.entries()) {
    const attackEnd = Math.min(total, region.start + options.attack);
    const plateauEnd = Math.min(total, region.end + options.hold);
    // Release starts at the hold end normally. If the attack is still running
    // there, it starts when the attack reaches its final level instead.
    const releaseStart = Math.min(total, Math.max(plateauEnd, region.start + options.attack));
    const releaseEnd = Math.min(total, releaseStart + options.release);

    if (attackEnd > region.start) {
      segments.push({
        kind: 'attack', region: index, start: region.start, end: attackEnd,
        fromDb: 0,
        toDb: linearToDb(Math.max(floor, attackRamp(attackEnd, region, options, floor))),
      });
    }
    const plateauStart = Math.max(attackEnd, region.start);
    if (plateauEnd > plateauStart && attackEnd <= plateauEnd) {
      segments.push({
        kind: 'hold', region: index, start: plateauStart, end: plateauEnd,
        fromDb: options.depthDb, toDb: options.depthDb,
      });
    }
    if (releaseEnd > releaseStart) {
      const startGain = Math.min(floor, attackRamp(releaseStart, region, options, floor));
      segments.push({
        kind: 'release', region: index, start: releaseStart, end: releaseEnd,
        fromDb: linearToDb(startGain), toDb: 0,
      });
    }
  }
  return segments;
}
