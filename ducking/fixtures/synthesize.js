// Synthetic WAV fixtures for the ducking tool.
//
// The bed is a 220 Hz tone with a slow amplitude pulse; the narration is a
// gated 1 kHz tone that sounds only inside the supplied intervals. That makes
// attack / hold / release audible by ear and measurable by RMS ratio in tests.
//
// Three scenarios, each different in length and channel count so the unequal-
// input delivery rules are exercised by the fixtures themselves:
//
//   overlap   narration 8.0 s mono, bed 6.5 s stereo
//             3 intervals, two overlapping; merged ducking must dip once
//   phrases   narration 8.0 s mono, bed 8.5 s stereo
//             two phrases 0.12 s apart (shorter than hold) plus a separate one;
//             the pause must stay ducked, with no second dip
//   tail      narration 5.0 s mono, bed 8.0 s stereo
//             narration ends early; release must complete and the remaining bed
//             must return to 0 dB

import { encodeWav } from '../src/wav-format.js';

export const FIXTURE_SAMPLE_RATE = 16000;

export const NARRATION_INTERVALS = {
  overlap: [
    { start: 1.0, end: 2.0 },
    { start: 1.6, end: 2.4 }, // overlaps the previous statement
    { start: 2.5, end: 3.0 },
  ],
  phrases: [
    { start: 1.0, end: 1.4 },
    { start: 1.52, end: 1.92 }, // 0.12 s pause, shorter than hold 0.25 s
    { start: 3.0, end: 3.4 },
  ],
  tail: [
    { start: 1.0, end: 2.2 },
    { start: 2.6, end: 3.4 }, // last statement ends well before the bed does
  ],
};

export const FIXTURE_OPTIONS = {
  depthDb: -16,
  attack: 0.03,
  hold: 0.25,
  release: 0.45,
};

// Per-scenario length and channel layout. Both tracks are 16 kHz so the shared
// time axis is legal; lengths and channel counts differ on purpose.
export const SCENARIO_LAYOUT = {
  overlap: { narrationSeconds: 8.0, bedSeconds: 6.5, narrationChannels: 1, bedChannels: 2 },
  phrases: { narrationSeconds: 8.0, bedSeconds: 8.5, narrationChannels: 1, bedChannels: 2 },
  tail: { narrationSeconds: 5.0, bedSeconds: 8.0, narrationChannels: 1, bedChannels: 2 },
};

export const SCENARIOS = Object.keys(NARRATION_INTERVALS);

/**
 * Bed: 220 Hz with a 1.5 s amplitude pulse, so a wrong gain is visible as an
 * amplitude change rather than confused with the tone itself. Multi-channel
 * beds are detuned slightly per channel so a wrong up/down-mix is measurable.
 */
export function buildBed({ seconds, channels = 2, sampleRate = FIXTURE_SAMPLE_RATE } = {}) {
  const frames = Math.round(seconds * sampleRate);
  const data = new Float64Array(frames * channels);
  for (let frame = 0; frame < frames; frame += 1) {
    const t = frame / sampleRate;
    const pulse = 0.72 + 0.28 * Math.sin((2 * Math.PI * t) / 1.5 - Math.PI / 2);
    const tone = 0.62 * pulse * Math.sin((2 * Math.PI * 220 * t));
    for (let channel = 0; channel < channels; channel += 1) {
      data[frame * channels + channel] = tone * (channel % 2 === 0 ? 1 : 0.9);
    }
  }
  return trackFromData({ sampleRate, channels, frames, data });
}

/**
 * Narration: gated 1 kHz tone, exactly zero outside the intervals. A 5 ms fade
 * at each edge avoids a click at the fixture boundary.
 */
export function buildNarration(intervals, { seconds, channels = 1, sampleRate = FIXTURE_SAMPLE_RATE } = {}) {
  const frames = Math.round(seconds * sampleRate);
  const data = new Float64Array(frames * channels);
  const fadeFrames = Math.max(1, Math.round(sampleRate * 0.005));
  for (const { start, end } of intervals) {
    const from = Math.max(0, Math.round(start * sampleRate));
    const to = Math.min(frames, Math.round(end * sampleRate));
    for (let frame = from; frame < to; frame += 1) {
      const edge = Math.min((frame - from) / fadeFrames, (to - frame) / fadeFrames, 1);
      const value = 0.45 * edge * Math.sin((2 * Math.PI * 1000 * frame) / sampleRate);
      for (let channel = 0; channel < channels; channel += 1) data[frame * channels + channel] = value;
    }
  }
  return trackFromData({ sampleRate, channels, frames, data });
}

function trackFromData({ sampleRate, channels, frames, data }) {
  return { sampleRate, channels, frames, duration: frames / sampleRate, data, bitDepth: 16, encoding: 'int' };
}

export function scenario(name) {
  const intervals = NARRATION_INTERVALS[name];
  const layout = SCENARIO_LAYOUT[name];
  if (!intervals || !layout) throw new Error(`unknown fixture scenario: ${name}`);
  const narration = buildNarration(intervals, {
    seconds: layout.narrationSeconds,
    channels: layout.narrationChannels,
  });
  const bed = buildBed({ seconds: layout.bedSeconds, channels: layout.bedChannels });
  return {
    name,
    options: FIXTURE_OPTIONS,
    intervals,
    layout,
    narration,
    bed,
    exportSeconds: Math.max(narration.duration, bed.duration),
  };
}

export function encodeTrack(track) {
  return encodeWav({
    sampleRate: track.sampleRate,
    channels: track.channels,
    bitDepth: track.bitDepth,
    encoding: track.encoding,
    data: track.data,
  });
}
