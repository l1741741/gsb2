import { decodeChannels, encodeWav } from './wavwriter.js';
import { buildProbeWav, channelProbe, pitchForChannel, withLeadingTones } from './tone.js';
import { validateMapping } from './mapping.js';
import { LABEL_BITS, normaliseLabel } from './labels.js';
import { FORMAT } from './wav.js';

/**
 * Build a short pre-listen (预听) segment from the verified mapping.
 *
 * Output channels follow the verified layout in canonical order.  By default
 * the segment begins with an identification-tone head so the operator can
 * confirm each loudspeaker's ordinal number before programme audio, then the
 * programme segment itself plays unchanged.
 */
export function buildPrelisten(buffer, header, mapping, options = {}) {
  const channelCount = header.format.channels;
  const validated = validateMapping(mapping, { channelCount });
  const labels = canonicalOrder(validated.map((entry) => entry.target));
  const sourcePerOutput = labels.map((label) => validated.find((entry) => entry.target === label).channel);

  const sampleRate = header.format.sampleRate;
  const startSeconds = options.startSeconds ?? 0;
  const durationSeconds = options.durationSeconds ?? 8;
  if (!Number.isFinite(startSeconds) || startSeconds < 0) throw new RangeError('startSeconds must be non-negative');
  if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) throw new RangeError('durationSeconds must be positive');

  const startFrame = Math.min(header.frames, Math.round(startSeconds * sampleRate));
  const wantedFrames = Math.max(1, Math.round(durationSeconds * sampleRate));
  const endFrame = Math.min(header.frames, startFrame + wantedFrames);
  const availableFrames = endFrame - startFrame;
  if (availableFrames <= 0) throw new Error('prelisten window starts at or beyond EOF');

  // By default the prelisten file keeps the source bit depth so the operator
  // hears the same quantisation as the master.  PCM is used because the
  // identification tones are generated as PCM; float sources fall back to
  // 32-bit PCM unless the caller asks for an explicit depth.
  const bitsPerSample = options.bitsPerSample
    ?? (header.format.encoding === FORMAT.IEEE_FLOAT ? 32 : header.format.bitsPerSample);
  if (![8, 16, 24, 32].includes(bitsPerSample)) throw new Error('prelisten bit depth must be 8, 16, 24 or 32 (PCM)');

  const decoded = decodeChannels(buffer, header, { start: startFrame, end: endFrame });
  const ordered = sourcePerOutput.map((source) => decoded.channels[source]);
  let headFrames = 0;
  let slots = null;
  if (options.tones !== false) {
    const head = withLeadingTones(ordered, {
      sampleRate,
      amplitude: options.toneAmplitude ?? 0.3,
    });
    ordered.splice(0, ordered.length, ...head.channels);
    headFrames = head.headFrames;
    slots = head.slots;
  }

  const frames = ordered[0].length;
  const wav = encodeWav({
    format: {
      sampleRate,
      bitsPerSample,
      channels: channelCount,
      blockAlign: channelCount * (bitsPerSample / 8),
    },
    samples: ordered,
    layout: labels,
    channelMask: labels.reduce((mask, label) => mask | LABEL_BITS[label], 0),
    encoding: 'PCM',
    comment: 'wavchannels prelisten; identification tone head precedes programme',
  });

  return {
    buffer: wav,
    role: 'prelisten',
    layout: labels,
    frames,
    headFrames,
    contentFrames: availableFrames,
    startFrame,
    endFrame,
    startSeconds: startFrame / sampleRate,
    endSeconds: endFrame / sampleRate,
    sampleRate,
    bitsPerSample,
    tones: labels.map((label, index) => ({
      index,
      label,
      beeps: index + 1,
      pitchHz: pitchForChannel(index),
      startSeconds: slots ? slots[index].startFrame / sampleRate : null,
    })),
  };
}

/**
 * Channel-number probe for a known output layout.  Channel index N plays
 * N + 1 beeps at a distinct pitch, one channel at a time; the header names
 * the label order and every slot start time is reported.
 */
export function buildChannelProbeWav({
  sampleRate = 48000,
  bitsPerSample = 16,
  layout,
  beepSeconds = 0.18,
  gapSeconds = 0.12,
  tailSeconds = 0.5,
}) {
  if (!Array.isArray(layout) || !layout.length) throw new TypeError('layout must be a non-empty array');
  const labels = layout.map((label) => normaliseLabel(label));
  const probe = channelProbe({ sampleRate, channelCount: labels.length, beepSeconds, gapSeconds, tailSeconds });
  return {
    buffer: buildProbeWav({ sampleRate, bitsPerSample, layout: labels, probe }),
    layout: labels,
    frames: probe.frames,
    sampleRate,
    bitsPerSample,
    tones: labels.map((label, index) => ({
      index,
      label,
      beeps: index + 1,
      pitchHz: pitchForChannel(index),
      startSeconds: probe.slots[index].startFrame / sampleRate,
    })),
  };
}

function canonicalOrder(labels) {
  return labels.slice().sort((a, b) => LABEL_BITS[a] - LABEL_BITS[b]);
}
