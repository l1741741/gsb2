// Synthetic fixtures that make attack / hold / release and edge behaviour
// visible both by listening and by numeric assertions.
//
// The bed is a steady 220 Hz tone with slow amplitude pulsing, so any ducking
// is directly audible as a volume change. The narration is a gated 1 kHz tone
// (silent outside its intervals), so the "speech" exists only where the given
// intervals say it does.
//
// Scenarios:
//   overlap     three statements, two of which overlap; the merged ducking
//               must dip once, not twice
//   phrases     two short statements separated by a 0.12 s pause (shorter than
//               the default hold) to show the hold bridging them
//   tail        narration ends before the bed; the bed keeps playing, so the
//               release must complete and the remaining bed must be un-ducked

import { encodeWav } from '../src/wav-format.js';

export const FIXTURE_SAMPLE_RATE = 16000;
export const FIXTURE_SECONDS = 8;

export const NARRATION_INTERVALS = {
  overlap: [
    { start: 1.0, end: 2.0 },
    { start: 1.6, end: 2.4 },   // overlaps the previous one
    { start: 2.5, end: 3.0 },
  ],
  phrases: [
    { start: 1.0, end: 1.4 },
    { start: 1.52, end: 1.92 }, // 0.12 s pause, less than default hold 0.25 s
    { start: 3.0, end: 3.4 },
  ],
  tail: [
    { start: 1.0, end: 2.2 },
    { start: 2.6, end: 3.4 },   // last statement ends at 3.4 s, bed runs to 8 s
  ],
};

export const FIXTURE_OPTIONS = {
  depthDb: -16,
  attack: 0.03,
  hold: 0.25,
  release: 0.45,
};

/** Steady tone with a 1.5 s amplitude pulse, so the bed itself is recognisable. */
export function buildBed({ seconds = FIXTURE_SECONDS, channels = 1, sampleRate = FIXTURE_SAMPLE_RATE } = {}) {
  const frames = Math.round(seconds * sampleRate);
  const mono = new Float64Array(frames);
  for (let f = 0; f < frames; f += 1) {
    const t = f / sampleRate;
    const pulse = 0.72 + 0.28 * Math.sin(2 * Math.PI * t / 1.5 - Math.PI / 2);
    mono[f] = 0.62 * pulse * Math.sin(2 * Math.PI * 220 * t);
  }
  if (channels === 1) {
    return { sampleRate, channels: 1, bitDepth: 16, encoding: 'int', frames, duration: seconds, data: mono };
  }
  const data = new Float64Array(frames * channels);
  for (let f = 0; f < frames; f += 1) {
    for (let c = 0; c < channels; c += 1) {
      // Slight per-channel detune, so a wrong up/down-mix is measurable.
      data[f * channels + c] = mono[f] * (c % 2 === 0 ? 1 : 0.9);
    }
  }
  return { sampleRate, channels, bitDepth: 16, encoding: 'int', frames, duration: seconds, data };
}

/** Gated 1 kHz tone, non-zero exactly inside the intervals. */
export function buildNarration(intervals, { seconds = FIXTURE_SECONDS, channels = 1, sampleRate = FIXTURE_SAMPLE_RATE } = {}) {
  const frames = Math.round(seconds * sampleRate);
  const data = new Float64Array(frames * channels);
  for (const { start, end } of intervals) {
    const from = Math.max(0, Math.round(start * sampleRate));
    const to = Math.min(frames, Math.round(end * sampleRate));
    for (let f = from; f < to; f += 1) {
      // Short fade at both ends avoids clicks at the fixture boundary.
      const edge = Math.min((f - from) / (sampleRate * 0.005), (to - f) / (sampleRate * 0.005), 1);
      const value = 0.45 * edge * Math.sin(2 * Math.PI * 1000 * f / sampleRate);
      for (let c = 0; c < channels; c += 1) data[f * channels + c] = value;
    }
  }
  return { sampleRate, channels, bitDepth: 16, encoding: 'int', frames, duration: seconds, data };
}

// Each scenario also differs in *length* between the tracks, so the unequal-
// length delivery rule is exercised by the fixtures themselves:
//   overlap  narration 8.0 s, bed 6.5 s   -> export 8.0 s, bed padded at the end
//   phrases  narration 8.0 s, bed 8.5 s   -> export 8.5 s, narration padded
//   tail     narration 5.0 s, bed 8.0 s   -> export 8.0 s, long bed-only tail
export const SCENARIO_LAYOUT = {
  overlap: { narrationSeconds: 8.0, bedSeconds: 6.5 },
  phrases: { narrationSeconds: 8.0, bedSeconds: 8.5 },
  tail: { narrationSeconds: 5.0, bedSeconds: 8.0 },
};

export function scenario(name) {
  const intervals = NARRATION_INTERVALS[name];
  if (!intervals) throw new Error(`unknown fixture scenario: ${name}`);
  const layout = SCENARIO_LAYOUT[name];
  return {
    name,
    options: FIXTURE_OPTIONS,
    intervals,
    layout,
    narration: buildNarration(intervals, { seconds: layout.narrationSeconds }),
    // Stereo bed + mono narration, so the unequal-channel rule also runs.
    bed: buildBed({ seconds: layout.bedSeconds, channels: 2 }),
    exportSeconds: Math.max(layout.narrationSeconds, layout.bedSeconds),
  };
}

export const SCENARIOS = Object.keys(NARRATION_INTERVALS);
