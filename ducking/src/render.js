// Offline ducking renderer.
//
// Alignment policy (stated here so the CLI/README/demo can quote it):
//
//   - The export timeline starts at t=0 of *both* files and ends at the longer
//     of the two. Nothing is trimmed: trailing narration or bed material is
//     kept, so timestamps in the export map 1:1 to source seconds.
//   - Sample rates must match exactly; mismatches are rejected rather than
//     resampled, because silent resampling would break the "locatable timeline"
//     contract.
//   - Channels may differ. Each track is up-mixed to the export width:
//     1 -> N copies mono to every channel, N -> N unchanged, N -> 1 takes the
//     arithmetic mean. Wider-than-export tracks are down-mixed the same way.
//     The processed bed is exported at this same width so it can be swapped in.
//   - Each output file carries a matching `*.timeline.json` sidecar with the
//     sample rate, channel order, frame counts and every region's absolute
//     start/end, so an editor can locate any point without listening.

import { mergeIntervals } from './intervals.js';
import { buildEnvelope, dbToLinear, linearToDb } from './envelope.js';

export class RenderError extends Error {
  constructor(message) {
    super(message);
    this.name = 'RenderError';
  }
}

const CHANNEL_LAYOUTS = {
  1: ['M'],
  2: ['L', 'R'],
  3: ['L', 'R', 'C'],
  4: ['L', 'R', 'BL', 'BR'],
  6: ['L', 'R', 'C', 'LFE', 'BL', 'BR'],
  8: ['L', 'R', 'C', 'LFE', 'BL', 'BR', 'SL', 'SR'],
};

export function channelNames(channels) {
  return CHANNEL_LAYOUTS[channels] ?? Array.from({ length: channels }, (_, i) => `CH${i + 1}`);
}

/**
 * Up/down-mix one interleaved track to `channels` channels.
 * Mono -> N duplicates; N -> M (M != N) maps by truncation for up-mix and
 * energy-preserving mean for down-mix.
 */
export function mixChannels(track, channels) {
  const { channels: src, frames } = track;
  const out = new Float64Array(frames * channels);
  if (src === channels) {
    out.set(track.data.subarray(0, frames * channels));
    return { data: out, channels };
  }
  if (src === 1) {
    for (let f = 0; f < frames; f += 1) {
      const v = track.data[f];
      for (let c = 0; c < channels; c += 1) out[f * channels + c] = v;
    }
    return { data: out, channels };
  }
  if (channels === 1) {
    // Mean avoids the clipping that summing would cause.
    for (let f = 0; f < frames; f += 1) {
      let sum = 0;
      for (let c = 0; c < src; c += 1) sum += track.data[f * src + c];
      out[f] = sum / src;
    }
    return { data: out, channels };
  }
  // Arbitrary N -> M: copy min(N,M) channels, mean the remainder into the last.
  const common = Math.min(src, channels);
  for (let f = 0; f < frames; f += 1) {
    for (let c = 0; c < common; c += 1) out[f * channels + c] = track.data[f * src + c];
    if (src > channels) {
      let tail = 0;
      for (let c = common; c < src; c += 1) tail += track.data[f * src + c];
      out[f * channels + (channels - 1)] += tail / (src - common);
    } else if (channels > src) {
      for (let c = common; c < channels; c += 1) out[f * channels + c] = track.data[f * src + (c % src)];
    }
  }
  return { data: out, channels };
}

/**
 * Sample peak of an interleaved signal plus the first frame that exceeds a
 * threshold, used for over-range reporting.
 */
export function measurePeak(data, channels, limit = 1, sampleRate = null) {
  let peak = 0;
  let peakFrame = -1;
  let exceedFrame = -1;
  const frames = data.length / channels;
  for (let f = 0; f < frames; f += 1) {
    for (let c = 0; c < channels; c += 1) {
      const v = Math.abs(data[f * channels + c]);
      if (v > peak) {
        peak = v;
        peakFrame = f;
      }
    }
    if (exceedFrame < 0) {
      for (let c = 0; c < channels; c += 1) {
        if (Math.abs(data[f * channels + c]) > limit) {
          exceedFrame = f;
          break;
        }
      }
    }
  }
  return {
    peak,
    peakDb: linearToDb(peak),
    peakFrame,
    peakSeconds: peakFrame < 0 || sampleRate == null ? null : peakFrame / sampleRate,
    exceedFrame,
    exceedSeconds: exceedFrame < 0 || sampleRate == null ? null : exceedFrame / sampleRate,
    exceeds: peak > limit,
  };
}

/**
 * Render the ducking mix. See the module header for the alignment policy.
 *
 * @param {object} input
 * @param {object} input.narration  parsed WAV
 * @param {object} input.bed        parsed WAV
 * @param {Array}  input.intervals  narration intervals in seconds
 * @param {object} input.options    depthDb/attack/release/hold/mixGainDb/bedGainDb
 * @returns {object} mix, processed bed, envelope, timeline, peak reports
 */
export function renderDucking({ narration, bed, intervals, options = {} }) {
  if (!narration || !bed) throw new RenderError('both narration and bed WAVs are required');
  if (narration.sampleRate !== bed.sampleRate) {
    throw new RenderError(
      `sample rates differ (narration ${narration.sampleRate} Hz, bed ${bed.sampleRate} Hz); ` +
      'the tool does not resample because that would break the shared timeline',
    );
  }
  const sampleRate = narration.sampleRate;
  const channels = Math.max(narration.channels, bed.channels);
  const frames = Math.max(narration.frames, bed.frames);

  const narr = mixChannels(narration, channels).data;
  const bedWide = mixChannels(bed, channels).data;

  const mixGainDb = options.mixGainDb ?? 0;
  const bedGainDb = options.bedGainDb ?? 0;
  if (!Number.isFinite(mixGainDb) || !Number.isFinite(bedGainDb)) {
    throw new RenderError('mix and bed gains must be finite numbers of dB');
  }
  const narrGain = dbToLinear(mixGainDb);
  const bedGain = dbToLinear(bedGainDb);

  const env = buildEnvelope(frames, sampleRate, intervals, options);

  const narrationMix = new Float64Array(frames * channels);
  const bedMix = new Float64Array(frames * channels);
  const bedProcessed = new Float64Array(frames * channels);
  const mix = new Float64Array(frames * channels);

  // Zero-pad the shorter source implicitly by only reading within its frames.
  for (let f = 0; f < frames; f += 1) {
    const g = env.gains[f];
    const bedIndex = f * channels;
    for (let c = 0; c < channels; c += 1) {
      const narrSample = f < narration.frames ? narr[bedIndex + c] * narrGain : 0;
      const bedSample = f < bed.frames ? bedWide[bedIndex + c] * bedGain : 0;
      const processed = bedSample * g;
      narrationMix[bedIndex + c] = narrSample;
      bedMix[bedIndex + c] = bedSample;
      bedProcessed[bedIndex + c] = processed;
      mix[bedIndex + c] = narrSample + processed;
    }
  }

  const mixPeak = measurePeak(mix, channels, 1, sampleRate);
  const bedPeak = measurePeak(bedProcessed, channels, 1, sampleRate);
  const narrationPeak = measurePeak(narrationMix, channels, 1, sampleRate);
  const sourceBedPeak = measurePeak(bedWide, channels, 1, sampleRate);

  const regions = mergeIntervals(intervals, { bridge: env.options.hold });
  const directMerge = mergeIntervals(intervals);

  const format = pickOutputFormat(narration, bed, options);
  const timeline = {
    sampleRate,
    channels,
    channelLayout: channelNames(channels),
    frames,
    duration: frames / sampleRate,
    narration: {
      frames: narration.frames,
      duration: narration.duration,
      channels: narration.channels,
      sampleRate: narration.sampleRate,
      bitDepth: narration.bitDepth,
      encoding: narration.encoding,
      paddedTo: frames,
    },
    bed: {
      frames: bed.frames,
      duration: bed.duration,
      channels: bed.channels,
      sampleRate: bed.sampleRate,
      bitDepth: bed.bitDepth,
      encoding: bed.encoding,
      paddedTo: frames,
    },
    alignment: {
      timelineStartSeconds: 0,
      timelineEndSeconds: frames / sampleRate,
      policy: 'start-aligned to t=0, padded with silence to the longer track',
      upmix: 'mono duplicated; downmix to mono is the channel mean',
    },
    options: { ...env.options, mixGainDb, bedGainDb },
    regions: regions.map((region, index) => ({
      index,
      start: region.start,
      end: region.end,
      startFrame: Math.round(region.start * sampleRate),
      endFrame: Math.round(region.end * sampleRate),
      holdEndSeconds: Math.min(frames / sampleRate, region.end + env.options.hold),
      releaseEndSeconds: Math.min(frames / sampleRate, region.end + env.options.hold + env.options.release),
    })),
    merge: {
      inputIntervals: intervals.length,
      mergedByOverlap: directMerge.length,
      mergedWithHoldBridge: regions.length,
    },
    sources: {
      narration: { fileName: narration.name ?? null, peak: narrationPeak.peak, peakDb: narrationPeak.peakDb },
      bed: { fileName: bed.name ?? null, peak: sourceBedPeak.peak, peakDb: sourceBedPeak.peakDb },
    },
    outputs: {
      mix: {
        peak: mixPeak.peak,
        peakDb: mixPeak.peakDb,
        exceedsRange: mixPeak.exceeds,
        firstExceedSeconds: mixPeak.exceedSeconds,
      },
      bed: {
        peak: bedPeak.peak,
        peakDb: bedPeak.peakDb,
        exceedsRange: bedPeak.exceeds,
        firstExceedSeconds: bedPeak.exceedSeconds,
      },
    },
    warnings: [],
  };

  if (mixPeak.exceeds) {
    const detail = format.encoding === 'int'
      ? 'integer output clips at full scale — lower bedGainDb/mixGainDb or export float'
      : 'float output keeps the value unclipped; integer playback may distort';
    timeline.warnings.push({
      code: 'OVER_RANGE',
      message: `mix peak ${mixPeak.peakDb.toFixed(2)} dBFS exceeds 0 dBFS at ` +
        `${mixPeak.exceedSeconds?.toFixed(3)} s; ${detail}`,
      firstExceedSeconds: mixPeak.exceedSeconds,
      peakDb: mixPeak.peakDb,
      output: 'mix',
    });
  }
  // The processed bed is exported on its own too, so it needs its own check:
  // a hot bed can be within range next to a quiet mix or vice versa.
  if (bedPeak.exceeds) {
    const detail = format.encoding === 'int'
      ? 'integer output clips at full scale — lower bedGainDb or export float'
      : 'float output keeps the value unclipped; integer playback may distort';
    timeline.warnings.push({
      code: 'OVER_RANGE',
      message: `processed bed peak ${bedPeak.peakDb.toFixed(2)} dBFS exceeds 0 dBFS at ` +
        `${bedPeak.exceedSeconds?.toFixed(3)} s; ${detail}`,
      firstExceedSeconds: bedPeak.exceedSeconds,
      peakDb: bedPeak.peakDb,
      output: 'bed',
    });
  }

  return {
    mix,
    bedProcessed,
    bedMix,
    narrationMix,
    envelope: env,
    timeline,
    format,
    channels,
    frames,
    sampleRate,
    peaks: { mix: mixPeak, bed: bedPeak, narration: narrationPeak, sourceBed: sourceBedPeak },
  };
}

/**
 * Output format policy: follow the bed's own format (it is the track being
 * processed), stay float if the bed was float, and let the caller override.
 */
export function pickOutputFormat(narration, bed, options = {}) {
  const bitDepth = options.bitDepth ?? bed.bitDepth;
  const encoding = options.encoding ?? bed.encoding;
  if (encoding === 'float' && bitDepth !== 32 && bitDepth !== 64) {
    throw new RenderError('float output requires 32 or 64 bits');
  }
  if (encoding === 'int' && ![8, 16, 24, 32].includes(bitDepth)) {
    throw new RenderError(`unsupported output bit depth ${bitDepth}`);
  }
  return { bitDepth, encoding };
}

/**
 * Extract an absolute range of the *same* mix for audition. Because it slices
 * the already-rendered timeline, a preview that starts in the middle of a
 * ducked region lands on exactly the gain the full export has there.
 */
export function sliceForPreview(rendered, startSeconds, endSeconds) {
  const { sampleRate, channels, frames } = rendered;
  if (!Number.isFinite(startSeconds) || !Number.isFinite(endSeconds)) {
    throw new RenderError('preview start and end must be finite seconds');
  }
  if (startSeconds < 0 || endSeconds < startSeconds || endSeconds > frames / sampleRate) {
    throw new RenderError(`preview range ${startSeconds}..${endSeconds}s is outside 0..${frames / sampleRate}s`);
  }
  let startFrame = Math.floor(startSeconds * sampleRate);
  let endFrame = Math.min(frames, Math.ceil(endSeconds * sampleRate));
  if (endFrame <= startFrame) endFrame = Math.min(frames, startFrame + 1);
  const data = rendered.mix.subarray(startFrame * channels, endFrame * channels);
  const env = rendered.envelope;
  return {
    startFrame,
    endFrame,
    startSeconds: startFrame / sampleRate,
    endSeconds: endFrame / sampleRate,
    frames: endFrame - startFrame,
    channels,
    sampleRate,
    data: new Float64Array(data),
    gains: env.gains.subarray(startFrame, endFrame),
    regions: env.regions,
    options: env.options,
    sourceTimeline: { frames, duration: frames / sampleRate },
    warnings: rendered.timeline.warnings,
  };
}
