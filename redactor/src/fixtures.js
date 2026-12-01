/**
 * Deterministic test-signal helpers. These write real PCM WAV files so the
 * tests exercise the same read path as production, not just in-memory arrays.
 *
 * Each channel gets a different frequency so a test can prove that both stereo
 * channels were replaced (and not, say, only the left one).
 */

import { writeFileSync } from 'node:fs';
import { encodeWav } from './wav.js';

export const FIXTURE_SAMPLE_RATE = 48000;

/**
 * Build a stereo (or mono) fixture.
 * @param {object} options
 * @param {number[]} options.frequencies  one tone frequency per channel
 * @param {number} options.durationMs
 * @param {number} [options.sampleRate=FIXTURE_SAMPLE_RATE]
 * @param {number} [options.amplitude=0.5]
 * @param {number} [options.bitsPerSample=16]
 */
export function synthToneWav({
  frequencies,
  durationMs,
  sampleRate = FIXTURE_SAMPLE_RATE,
  amplitude = 0.5,
  bitsPerSample = 16,
}) {
  const frames = Math.round((durationMs / 1000) * sampleRate);
  const channels = frequencies.map((frequency) => {
    const data = new Float64Array(frames);
    for (let i = 0; i < frames; i += 1) {
      // Integer-period-friendly phase keeps the fixture deterministic.
      data[i] = Math.sin((2 * Math.PI * frequency * i) / sampleRate) * amplitude;
    }
    return data;
  });
  return encodeWav(channels, sampleRate, bitsPerSample);
}

export function writeFixture(path, options) {
  const bytes = synthToneWav(options);
  writeFileSync(path, bytes);
  return { path, bytes, frames: Math.round((options.durationMs / 1000) * (options.sampleRate ?? FIXTURE_SAMPLE_RATE)) };
}

/**
 * Two-channel fixture with very different content per side, plus an optional
 * short UTF-8-ish burst pattern useful for "is this still the original?" checks.
 */
export function synthStereoFixture({ durationMs, sampleRate = FIXTURE_SAMPLE_RATE, bitsPerSample = 16 }) {
  return synthToneWav({
    frequencies: [440, 880],
    durationMs,
    sampleRate,
    bitsPerSample,
    amplitude: 0.6,
  });
}


/**
 * A more speech-like stereo fixture for the demo: two "speakers" alternate in
 * short voiced bursts with pauses, one panned left (220 Hz) and one right
 * (330 Hz). This makes it obvious by ear which side was replaced.
 */
export function synthMeetingWav({
  durationMs,
  sampleRate = FIXTURE_SAMPLE_RATE,
  bitsPerSample = 16,
  leftHz = 220,
  rightHz = 330,
}) {
  const frames = Math.round((durationMs / 1000) * sampleRate);
  const channels = [new Float64Array(frames), new Float64Array(frames)];
  const burstMs = 160;
  const gapMs = 90;
  const period = burstMs + gapMs;
  for (let i = 0; i < frames; i += 1) {
    const tMs = (i / sampleRate) * 1000;
    const cycle = Math.floor(tMs / period);
    const inBurst = tMs % period < burstMs;
    if (!inBurst) continue;
    // Trapezoidal syllable envelope inside the burst.
    const phase = (tMs % period) / burstMs;
    const envelope = Math.min(1, phase / 0.15, (1 - phase) / 0.15);
    const speaker = cycle % 2;
    const frequency = speaker === 0 ? leftHz : rightHz;
    const sample = Math.sin((2 * Math.PI * frequency * i) / sampleRate) * 0.55 * Math.max(0, envelope);
    channels[speaker][i] = sample;
  }
  return encodeWav(channels, sampleRate, bitsPerSample);
}

export function writeMeetingFixture(path, options) {
  const bytes = synthMeetingWav(options);
  writeFileSync(path, bytes);
  return { path, bytes, frames: Math.round((options.durationMs / 1000) * (options.sampleRate ?? FIXTURE_SAMPLE_RATE)) };
}
