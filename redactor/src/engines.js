/**
 * The two redaction engines.
 *
 * Both operate on raw sample frames and only ever write whole patches with a
 * guard ramp. The guard ramp matters at every seam: a replacement starting at
 * full amplitude one sample after original audio (or the reverse) creates a step
 * discontinuity that is audible as a click and, worse, resynthesises a little
 * broadband energy that resembles the masked content. The ramps below fade the
 * *replacement* in and out over a handful of milliseconds inside the patch, so
 * the original is already absent for the entire patch and never mixed back.
 *
 * The output frame count is always identical to the input. Nothing is trimmed,
 * shortened or time-shifted.
 */

const MAX_RAMP_MS = 8;
const DEFAULT_RAMP_MS = 2;
const TONE_FREQUENCY_HZ = 440;
const TONE_LEVEL = 0.12;

/**
 * Guard ramp length in frames: 2 ms by default, never more than 8 ms and never
 * more than half the patch. The ramp applies only to the replacement signal.
 */
function guardRampFrames(sampleRate, frameCount) {
  const preferred = Math.round((DEFAULT_RAMP_MS / 1000) * sampleRate);
  const maximum = Math.round((MAX_RAMP_MS / 1000) * sampleRate);
  return Math.max(0, Math.min(maximum, preferred, Math.floor(frameCount / 2)));
}

function applySilence(channels, start, end) {
  for (const channel of channels) channel.fill(0, start, end);
}

function applyTone(channels, start, end, sampleRate) {
  const frameCount = end - start;
  const ramp = guardRampFrames(sampleRate, frameCount);
  const frequency = TONE_FREQUENCY_HZ;
  for (const channel of channels) {
    for (let i = 0; i < frameCount; i += 1) {
      const phase = (2 * Math.PI * frequency * (start + i)) / sampleRate;
      let gain = TONE_LEVEL;
      if (ramp > 0) {
        if (i < ramp) gain *= i / ramp;
        else if (i >= frameCount - ramp) gain *= (frameCount - 1 - i) / ramp;
      }
      channel[start + i] = Math.sin(phase) * gain;
    }
  }
}

function applyReplacement(replacement, channels, start, end, sampleRate) {
  if (end <= start) return;
  if (replacement === 'silence') applySilence(channels, start, end);
  else if (replacement === 'tone') applyTone(channels, start, end, sampleRate);
  else throw new Error(`unknown replacement mode: ${replacement}`);
}

/**
 * Apply a plan to freshly copied channel arrays and return the copies.
 * @param {Float64Array[]} channels
 * @param {ReturnType<import('./intervals.js').planRedaction>} plan
 * @param {number} sampleRate
 */
export function renderRedacted(channels, plan, sampleRate) {
  const output = channels.map((channel) => channel.slice());
  for (const patch of plan.patches) {
    applyReplacement(patch.replacement, output, patch.startSample, patch.endSample, sampleRate);
  }
  return output;
}

/**
 * Render the original with every marked patch replaced by hard digital silence,
 * honouring the patch boundaries but ignoring the tone mode. This is the
 * `proof` excerpt used in the evidence bundle: inside every patch it is exactly
 * zero, whatever the archive chose to put there, so a reviewer can confirm by
 * ear (and by measurement) that no source audio survives the mask.
 */
export function renderSilentMasks(channels, plan) {
  const output = channels.map((channel) => channel.slice());
  for (const patch of plan.patches) applySilence(output, patch.startSample, patch.endSample);
  return output;
}

/**
 * Podcast preview: every patch is replaced by the chosen mode, at the original
 * duration, then channels are downmixed to mono. Nothing is cut out, so the
 * preview and the archive stay aligned frame-for-frame.
 */
export function renderPodcastPreview(channels, plan, sampleRate) {
  const redacted = renderRedacted(channels, plan, sampleRate);
  const channelCount = redacted.length;
  const frames = redacted[0].length;
  const mono = new Float64Array(frames);
  for (let channel = 0; channel < channelCount; channel += 1) {
    const data = redacted[channel];
    // Equal-weight downmix keeps a stereo pair from summing above full scale.
    const weight = 1 / channelCount;
    for (let frame = 0; frame < frames; frame += 1) mono[frame] += data[frame] * weight;
  }
  return [mono];
}

export { TONE_FREQUENCY_HZ, TONE_LEVEL, guardRampFrames, DEFAULT_RAMP_MS, MAX_RAMP_MS };
