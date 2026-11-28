import { encodeWav } from './wavwriter.js';
import { LABEL_BITS, normaliseLabel } from './labels.js';

/**
 * Built-in test tones: each output channel identifies its ordinal number
 * independent of any header metadata.
 *
 * Tone encoding (deliberately redundant so it survives a noisy room):
 *   - one beep per channel index + 1 (channel 0 -> 1 beep, channel 5 -> 6 beeps)
 *   - a distinct pitch per channel index
 *   - short gaps between beeps, then a steady tail at the same pitch
 *
 * The probe plays the tones one channel at a time: channel 0, then 1, ...
 * so an operator in a booth cannot confuse overlapping beeps.  The tone is
 * only used for listening checks; it is never mixed into the master export.
 */

export const CHANNEL_PITCHES = Object.freeze([220, 294, 370, 466, 587, 740, 932, 1175]);

export function pitchForChannel(index) {
  if (!Number.isInteger(index) || index < 0) throw new TypeError('channel index must be a non-negative integer');
  if (index < CHANNEL_PITCHES.length) return CHANNEL_PITCHES[index];
  // Above the table, keep pitches distinct and ascending but within range.
  return CHANNEL_PITCHES[CHANNEL_PITCHES.length - 1] + (index - CHANNEL_PITCHES.length + 1) * 160;
}

/**
 * One channel's identification signal, starting at frame 0.
 * @param {object} options
 * @param {number} options.sampleRate
 * @param {number} options.channelIndex zero-based
 * @param {number} [options.beepSeconds=0.18]
 * @param {number} [options.gapSeconds=0.12]
 * @param {number} [options.tailSeconds=0.5]
 * @param {number} [options.amplitude=0.3]
 * @returns {Float32Array}
 */
export function channelIdTone({
  sampleRate,
  channelIndex,
  beepSeconds = 0.18,
  gapSeconds = 0.12,
  tailSeconds = 0.5,
  amplitude = 0.3,
}) {
  if (!Number.isFinite(sampleRate) || sampleRate <= 0) throw new TypeError('sampleRate must be positive');
  if (!Number.isFinite(amplitude) || amplitude <= 0 || amplitude > 1) throw new TypeError('amplitude must be in (0, 1]');
  const beepFrames = Math.max(1, Math.round(beepSeconds * sampleRate));
  const gapFrames = Math.max(0, Math.round(gapSeconds * sampleRate));
  const tailFrames = Math.max(0, Math.round(tailSeconds * sampleRate));
  const beepCount = channelIndex + 1;
  const total = beepCount * beepFrames + beepCount * gapFrames + tailFrames;
  const samples = new Float32Array(total);
  const frequency = pitchForChannel(channelIndex);
  // Short raised-cosine fade so the tone has no click at the edges.
  const fadeFrames = Math.max(1, Math.round(0.01 * sampleRate));

  let offset = 0;
  for (let beep = 0; beep < beepCount; beep += 1) {
    for (let frame = 0; frame < beepFrames; frame += 1) {
      const envelope = Math.min(1, frame / fadeFrames, (beepFrames - frame) / fadeFrames);
      samples[offset + frame] = amplitude * envelope * Math.sin((2 * Math.PI * frequency * frame) / sampleRate);
    }
    offset += beepFrames + gapFrames;
  }
  // A steady tail tone makes the pitch easy to identify by ear.
  for (let frame = 0; frame < tailFrames; frame += 1) {
    const envelope = Math.min(1, frame / fadeFrames, (tailFrames - frame) / fadeFrames);
    samples[offset + frame] = amplitude * envelope * Math.sin((2 * Math.PI * frequency * frame) / sampleRate);
  }
  return samples;
}


/**
 * A complete probe where channels play sequentially, never overlapping.
 * Returns one array per channel plus per-channel slot offsets so the caller
 * can report "channel N starts at t".
 */
export function channelProbe({
  sampleRate,
  channelCount,
  beepSeconds = 0.18,
  gapSeconds = 0.12,
  tailSeconds = 0.5,
  amplitude = 0.3,
  interChannelGapSeconds = 0.4,
}) {
  if (!Number.isInteger(channelCount) || channelCount <= 0) throw new TypeError('channelCount must be a positive integer');
  const tones = [];
  const slots = [];
  let cursor = 0;
  const interGap = Math.max(0, Math.round(interChannelGapSeconds * sampleRate));
  for (let index = 0; index < channelCount; index += 1) {
    const tone = channelIdTone({
      sampleRate, channelIndex: index, beepSeconds, gapSeconds, tailSeconds, amplitude,
    });
    slots.push({ index, startFrame: cursor, toneFrames: tone.length });
    tones.push(tone);
    cursor += tone.length + interGap;
  }
  const frames = cursor - interGap;
  const channels = tones.map((tone, index) => {
    const block = new Float32Array(frames);
    block.set(tone, slots[index].startFrame);
    return block;
  });
  return { channels, frames, tones, slots, sampleRate };
}

/**
 * Build a probe WAV.  `layout` names what the output channels carry; the
 * probe is written in canonical order for that layout and declares it.
 */
export function buildProbeWav({ sampleRate, bitsPerSample = 16, layout, probe }) {
  const channels = layout.length;
  if (probe.channels.length !== channels) throw new Error('probe channel count does not match the layout');
  const labels = layout.map((label) => normaliseLabel(label));
  return encodeWav({
    format: { sampleRate, bitsPerSample, channels, blockAlign: channels * (bitsPerSample / 8) },
    samples: probe.channels,
    layout: labels,
    channelMask: labels.reduce((mask, label) => mask | LABEL_BITS[label], 0),
    encoding: 'PCM',
    comment: 'wavchannels channel-number probe',
  });
}

/**
 * Prepend a sequential identification-tone head to an existing preview
 * segment.  Programme content after `headFrames` is untouched and still
 * starts at the same relative sample for every channel.
 */
export function withLeadingTones(channels, {
  sampleRate,
  amplitude = 0.3,
  beepSeconds = 0.12,
  gapSeconds = 0.08,
  tailSeconds = 0.2,
  interChannelGapSeconds = 0.25,
} = {}) {
  const probe = channelProbe({
    sampleRate,
    channelCount: channels.length,
    amplitude,
    beepSeconds,
    gapSeconds,
    tailSeconds,
    interChannelGapSeconds,
  });
  const headFrames = probe.frames;
  const contentFrames = channels[0].length;
  const frames = headFrames + contentFrames;
  const out = channels.map((channel, index) => {
    const combined = new Float32Array(frames);
    combined.set(probe.channels[index], 0);
    combined.set(channel, headFrames);
    return combined;
  });
  return { channels: out, frames, headFrames, slots: probe.slots };
}
