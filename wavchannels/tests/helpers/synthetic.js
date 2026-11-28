// Small deterministic sample builders shared by tests and the demo script.
import { encodeWav } from '../../src/wavwriter.js';

/**
 * Deterministic PRNG so tests do not depend on Math.random().
 */
export function makeRng(seed = 0x12345678) {
  let state = seed >>> 0;
  return () => {
    state ^= state << 13;
    state >>>= 0;
    state ^= state >> 17;
    state ^= state << 5;
    state >>>= 0;
    return state / 0x100000000;
  };
}

/**
 * Build a six-channel synthetic programme where every channel is
 * distinguishable by content, not just by level:
 *   - unique tone frequency per channel
 *   - distinct amplitude
 *   - channel index 3 (4th) silent in the middle third, long enough to be a
 *     reportable silence region
 *   - channel index 4 (5th) is the exact negative of channel index 2's tone,
 *     so a polarity clue is genuinely present
 */
export function syntheticSixChannel({
  sampleRate = 48000,
  frames = 96000,
  bitsPerSample = 16,
  encoding = 'PCM',
  layout = ['FL', 'FR', 'FC', 'LFE', 'BL', 'BR'],
  mask = null,
}) {
  const channels = [];
  const frequencies = [110, 190, 290, 410, 530, 670];
  const amplitudes = [0.35, 0.3, 0.25, 0.2, 0.15, 0.4];
  for (let channel = 0; channel < 6; channel += 1) {
    const samples = new Float32Array(frames);
    for (let frame = 0; frame < frames; frame += 1) {
      samples[frame] = amplitudes[channel] * Math.sin((2 * Math.PI * frequencies[channel] * frame) / sampleRate);
    }
    channels.push(samples);
  }
  // Channel 3 silent in the middle third: proves silence is reported per channel.
  const third = Math.floor(frames / 3);
  for (let frame = third; frame < third * 2; frame += 1) channels[3][frame] = 0;
  // Channel 4 is the polarity-inverted copy of channel 2 for the whole file.
  // Different amplitude does not change correlation, so this is a clean -1.
  for (let frame = 0; frame < frames; frame += 1) {
    channels[4][frame] = -channels[2][frame] * (amplitudes[4] / amplitudes[2]);
  }
  const buffer = encodeWav({
    format: {
      sampleRate,
      bitsPerSample,
      channels: 6,
      blockAlign: 6 * (bitsPerSample / 8),
    },
    samples: channels,
    layout: mask === null ? null : layout,
    channelMask: mask === null ? undefined : mask,
    encoding,
  });
  return { buffer, channels, frames, sampleRate, bitsPerSample, encoding, layout, frequencies, amplitudes };
}

/**
 * A generic n-channel synthetic with unique per-channel content.
 */
export function syntheticRamp({ channels = 6, frames = 1024, sampleRate = 48000, bitsPerSample = 16, layout = null, encoding = 'PCM', seed = 7 }) {
  const rng = makeRng(seed);
  const data = Array.from({ length: channels }, () => new Float32Array(frames));
  for (let channel = 0; channel < channels; channel += 1) {
    for (let frame = 0; frame < frames; frame += 1) {
      // Encode channel number and frame number in the value so a swapped
      // channel is obvious from the bytes alone.
      const base = Math.sin((2 * Math.PI * (73 + channel * 97) * frame) / sampleRate);
      data[channel][frame] = Math.max(-1, Math.min(1, base * 0.4 + (channel + 1) * 0.05));
    }
  }
  const buffer = encodeWav({
    format: { sampleRate, bitsPerSample, channels, blockAlign: channels * (bitsPerSample / 8) },
    samples: data,
    layout,
    encoding,
  });
  return { buffer, channels: data, frames, sampleRate, bitsPerSample, layout };
}
