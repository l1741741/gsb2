// Ducking gain envelope.
//
// The envelope is a piecewise curve over *sample frames* of the export timeline.
// Narration regions are merged first (see intervals.js), so overlapping or
// touching statements produce exactly one dip, never two.
//
// Per merged region [start, end):
//
//   attack   linear ramp from 0 dB to `depthDb`, starting at `start`
//   hold     stay at `depthDb` until `end + hold`
//   release  linear ramp from `depthDb` back to 0 dB over `release` seconds,
//            starting at `end + hold`
//
// `hold` is the short-phrase bridge: if the next statement starts less than
// `hold` after the previous one ended, the bed never comes back up in between.
// The envelope is defined against absolute timeline seconds and only converted
// to frame indices at the edges, so a preview window that begins in the middle
// of a region shares the same frame grid as the full export.

import { mergeIntervals } from './intervals.js';

export class EnvelopeError extends Error {
  constructor(message) {
    super(message);
    this.name = 'EnvelopeError';
  }
}

function requireNumber(value, name, { min = 0, max = Infinity } = {}) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new EnvelopeError(`${name} must be a finite number`);
  }
  if (value < min || value > max) {
    throw new EnvelopeError(`${name} must be between ${min} and ${max === Infinity ? 'infinity' : max}`);
  }
  return value;
}

export function normaliseDuckingOptions(options = {}) {
  return {
    depthDb: requireNumber(options.depthDb ?? -14, 'depthDb', { min: -120, max: 0 }),
    attack: requireNumber(options.attack ?? 0.02, 'attack', { min: 0, max: 10 }),
    release: requireNumber(options.release ?? 0.35, 'release', { min: 0, max: 10 }),
    hold: requireNumber(options.hold ?? 0.25, 'hold', { min: 0, max: 10 }),
  };
}

export function dbToLinear(db) {
  return 10 ** (db / 20);
}

export function linearToDb(linear) {
  if (linear <= 0) return -Infinity;
  return 20 * Math.log10(linear);
}

/**
 * Linear gain at an absolute time in seconds, for one merged region.
 * Values are unclamped; the caller takes the minimum across regions.
 */
export function regionGainAt(seconds, region, options) {
  const opts = normaliseDuckingOptions(options);
  const floor = dbToLinear(opts.depthDb);
  const start = region.start;
  if (seconds < start) return 1;

  const plateauEnd = region.end + opts.hold;
  const attackEnd = Math.min(plateauEnd, start + opts.attack);

  if (seconds < attackEnd) {
    if (opts.attack === 0) return floor;
    return 1 + (floor - 1) * ((seconds - start) / (attackEnd - start || 1));
  }
  if (seconds <= plateauEnd) return floor;
  const releaseEnd = plateauEnd + opts.release;
  if (seconds < releaseEnd) {
    if (opts.release === 0) return 1;
    return floor + (1 - floor) * ((seconds - plateauEnd) / opts.release);
  }
  return 1;
}

/**
 * Linear gain at an absolute time across all regions (minimum wins, so
 * overlapping padded regions never add up to extra ducking).
 */
export function gainAt(seconds, regions, options) {
  let gain = 1;
  for (const region of regions) {
    const g = regionGainAt(seconds, region, options);
    if (g < gain) gain = g;
  }
  return gain;
}

/**
 * Build a per-frame gain curve on the export timeline.
 *
 * @param {number} frames      total frames of the export timeline
 * @param {number} sampleRate
 * @param {Array} intervals    raw narration intervals (any order/overlap)
 * @param {object} options     depthDb / attack / release / hold
 */
export function buildEnvelope(frames, sampleRate, intervals, options = {}) {
  if (!Number.isInteger(frames) || frames < 0) throw new EnvelopeError('frames must be a non-negative integer');
  if (!Number.isFinite(sampleRate) || sampleRate <= 0) throw new EnvelopeError('sampleRate must be positive');
  const opts = normaliseDuckingOptions(options);
  // Merge overlap *and* pauses shorter than hold: one statement's tail and the
  // next statement's head are one ducking gesture, never two.
  const regions = mergeIntervals(intervals, { bridge: opts.hold });
  const gains = new Float64Array(frames);
  gains.fill(1);
  const floor = dbToLinear(opts.depthDb);

  for (const region of regions) {
    const startFrame = Math.max(0, Math.floor(region.start * sampleRate));
    const releaseEnd = region.end + opts.hold + opts.release;
    const endFrame = Math.min(frames - 1, Math.ceil(releaseEnd * sampleRate));
    for (let frame = startFrame; frame <= endFrame; frame += 1) {
      const g = regionGainAt(frame / sampleRate, region, opts);
      if (g < gains[frame]) gains[frame] = g;
    }
  }

  let minGain = 1;
  let maxGain = 1;
  for (let i = 0; i < frames; i += 1) {
    if (gains[i] < minGain) minGain = gains[i];
    if (gains[i] > maxGain) maxGain = gains[i];
  }

  return {
    gains,
    regions,
    options: opts,
    sampleRate,
    frames,
    minGain,
    maxGain,
    achievedDepthDb: linearToDb(minGain),
    floorGain: floor,
  };
}

/**
 * Bound the gain curve to an export range [startFrame, endFrame) without
 * recomputing it: the preview and the full export therefore share the same
 * absolute frame grid.
 */
export function sliceEnvelope(env, startFrame, endFrame) {
  if (!Number.isInteger(startFrame) || startFrame < 0) throw new EnvelopeError('startFrame must be a non-negative integer');
  if (!Number.isInteger(endFrame) || endFrame > env.frames || endFrame < startFrame) {
    throw new EnvelopeError('endFrame must be within [startFrame, env.frames]');
  }
  return {
    ...env,
    gains: env.gains.subarray(startFrame, endFrame),
    frames: endFrame - startFrame,
    offsetFrames: startFrame,
    offsetSeconds: startFrame / env.sampleRate,
    startFrame,
    endFrame,
  };
}

/**
 * Resample the envelope into fixed-width columns for plotting. Column i covers
 * [i*step, (i+1)*step) of the timeline and reports the minimum gain, i.e. the
 * level the ear hears in that window.
 */
export function envelopeColumns(env, step = 0.01) {
  if (!Number.isFinite(step) || step <= 0) throw new EnvelopeError('step must be positive');
  const columns = [];
  const stepFrames = Math.max(1, Math.round(step * env.sampleRate));
  for (let startFrame = 0; startFrame < env.frames; startFrame += stepFrames) {
    const endFrame = Math.min(env.frames, startFrame + stepFrames);
    let min = Infinity;
    let max = -Infinity;
    for (let f = startFrame; f < endFrame; f += 1) {
      const g = env.gains[f];
      if (g < min) min = g;
      if (g > max) max = g;
    }
    columns.push({
      start: startFrame / env.sampleRate,
      end: endFrame / env.sampleRate,
      minGain: min,
      maxGain: max,
      minDb: linearToDb(min),
      maxDb: linearToDb(max),
    });
  }
  return columns;
}

/**
 * Attack / hold / release segments with absolute times, for plot annotation
 * and for the synthetic-fixture assertions.
 */
export function envelopeSegments(env) {
  const { sampleRate: sr, options, regions, frames } = env;
  const totalSeconds = frames / sr;
  const segments = [];
  for (const [index, region] of regions.entries()) {
    const attackEnd = Math.min(totalSeconds, region.start + options.attack);
    const plateauEnd = Math.min(totalSeconds, region.end + options.hold);
    const releaseEnd = Math.min(totalSeconds, plateauEnd + options.release);
    if (attackEnd > region.start) {
      segments.push({ kind: 'attack', index, start: region.start, end: attackEnd, fromDb: 0, toDb: options.depthDb });
    }
    if (plateauEnd > attackEnd) {
      segments.push({ kind: 'hold', index, start: attackEnd, end: plateauEnd, fromDb: options.depthDb, toDb: options.depthDb });
    }
    if (releaseEnd > Math.max(plateauEnd, attackEnd)) {
      segments.push({
        kind: 'release', index,
        start: Math.max(plateauEnd, attackEnd), end: releaseEnd,
        fromDb: options.depthDb, toDb: 0,
      });
    }
  }
  return segments;
}
