// Offline ducking renderer.
//
// Delivery rules for unequal inputs — the contract the README and CLI quote:
//
//   SAMPLE RATE
//     The two tracks must share a sample rate. A mismatch is rejected, never
//     resampled, because resampling one side would silently shift the shared
//     time axis. (The error names both rates so the fix is obvious.)
//
//   LENGTH
//     Both tracks start at their own t=0 and the export timeline is the longer
//     of the two. Nothing is trimmed and nothing is offset: export second N is
//     source second N on both tracks. The shorter track is zero-padded with
//     silence for the frames it does not have, so material past its end is
//     genuinely silent rather than a copy of something else. The padded frame
//     count is recorded per track in the timeline sidecar.
//
//   CHANNELS
//     The export width is max(narration.channels, bed.channels).
//     Mono -> N: the sample is duplicated to every channel.
//     N -> 1:    the arithmetic mean of the channels (not the sum, so down-mixing
//                a hot stereo track cannot clip by itself).
//     N -> M:    copy the common channels; extra source channels are averaged
//                into the last export channel; extra export channels repeat
//                source channels cyclically.
//     Both the mix and the standalone processed bed use this same width, so the
//     bed file can replace the bed in any N-channel timeline.
//
// Over-range gain (any |sample| > 1) is measured on the mix and on the processed
// bed separately *before* encoding, so integer output clipping is reported
// rather than hidden.

import { mergeIntervals } from './intervals.js';
import { buildEnvelope, dbToLinear, linearToDb, gainAt, shapedEndSeconds } from './envelope.js';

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
  5: ['L', 'R', 'C', 'BL', 'BR'],
  6: ['L', 'R', 'C', 'LFE', 'BL', 'BR'],
  7: ['L', 'R', 'C', 'LFE', 'BL', 'BR', 'SL'],
  8: ['L', 'R', 'C', 'LFE', 'BL', 'BR', 'SL', 'SR'],
};

export function channelNames(channels) {
  return CHANNEL_LAYOUTS[channels] ? [...CHANNEL_LAYOUTS[channels]] : Array.from({ length: channels }, (_, i) => `CH${i + 1}`);
}

/**
 * Convert one interleaved track to `channels` channels. Returns a new buffer;
 * the input is never modified.
 */
export function mixChannels(track, channels) {
  const sourceChannels = track.channels;
  const frames = track.frames;
  const out = new Float64Array(frames * channels);
  if (sourceChannels === channels) {
    out.set(track.data.subarray(0, frames * channels));
    return { data: out, channels };
  }
  if (sourceChannels === 1) {
    for (let frame = 0; frame < frames; frame += 1) {
      const value = track.data[frame];
      const base = frame * channels;
      for (let channel = 0; channel < channels; channel += 1) out[base + channel] = value;
    }
    return { data: out, channels };
  }
  if (channels === 1) {
    for (let frame = 0; frame < frames; frame += 1) {
      let sum = 0;
      for (let channel = 0; channel < sourceChannels; channel += 1) sum += track.data[frame * sourceChannels + channel];
      out[frame] = sum / sourceChannels;
    }
    return { data: out, channels };
  }
  const common = Math.min(sourceChannels, channels);
  for (let frame = 0; frame < frames; frame += 1) {
    const inBase = frame * sourceChannels;
    const outBase = frame * channels;
    for (let channel = 0; channel < common; channel += 1) out[outBase + channel] = track.data[inBase + channel];
    if (sourceChannels > common) {
      // Extra source channels fold into the last export channel as a mean.
      let tail = 0;
      for (let channel = common; channel < sourceChannels; channel += 1) tail += track.data[inBase + channel];
      out[outBase + channels - 1] += tail / (sourceChannels - common);
    } else {
      // Extra export channels repeat the source cyclically.
      for (let channel = common; channel < channels; channel += 1) {
        out[outBase + channel] = track.data[inBase + (channel % sourceChannels)];
      }
    }
  }
  return { data: out, channels };
}

/**
 * Peak level and first threshold crossing of an interleaved buffer.
 *
 * @param {Float64Array} data
 * @param {number} channels
 * @param {number} [limit] magnitude considered "over range", default 1.0
 * @param {number|null} [sampleRate] enables the *Seconds fields
 */
export function measurePeak(data, channels, limit = 1, sampleRate = null) {
  let peak = 0;
  let peakFrame = -1;
  let exceedFrame = -1;
  const frames = data.length / channels;
  for (let frame = 0; frame < frames; frame += 1) {
    const base = frame * channels;
    let frameExceeds = false;
    for (let channel = 0; channel < channels; channel += 1) {
      const magnitude = Math.abs(data[base + channel]);
      if (magnitude > peak) {
        peak = magnitude;
        peakFrame = frame;
      }
      if (magnitude > limit) frameExceeds = true;
    }
    if (frameExceeds && exceedFrame < 0) exceedFrame = frame;
  }
  return {
    peak,
    peakDb: linearToDb(peak),
    peakFrame,
    peakSeconds: sampleRate == null || peakFrame < 0 ? null : peakFrame / sampleRate,
    exceedFrame,
    exceedSeconds: sampleRate == null || exceedFrame < 0 ? null : exceedFrame / sampleRate,
    exceeds: peak > limit,
  };
}

/** Output format policy: follow the bed (the processed track), allow override. */
export function pickOutputFormat(narration, bed, options = {}) {
  const bitDepth = options.bitDepth ?? bed.bitDepth;
  const encoding = options.encoding ?? bed.encoding;
  if (encoding === 'float' && bitDepth !== 32 && bitDepth !== 64) {
    throw new RenderError('float output requires 32 or 64 bits');
  }
  if (encoding === 'int' && ![8, 16, 24, 32].includes(bitDepth)) {
    throw new RenderError(`unsupported integer output bit depth ${bitDepth}`);
  }
  return { bitDepth, encoding };
}

/**
 * Render the ducking mix and the standalone processed bed.
 *
 * @param {object} input
 * @param {object} input.narration parsed WAV
 * @param {object} input.bed       parsed WAV
 * @param {Array}  input.intervals narration intervals, seconds
 * @param {object} [input.options] depthDb, attack, hold, release, bedGainDb, mixGainDb, bitDepth, encoding
 */
export function renderDucking({ narration, bed, intervals, options = {} }) {
  if (!narration || !bed) throw new RenderError('both narration and bed WAVs are required');
  if (!Array.isArray(intervals)) throw new RenderError('intervals must be an array');
  if (narration.sampleRate !== bed.sampleRate) {
    throw new RenderError(
      `sample rates differ (narration ${narration.sampleRate} Hz, bed ${bed.sampleRate} Hz); ` +
      'the tool does not resample, because that would break the shared time axis',
    );
  }
  const sampleRate = narration.sampleRate;
  const channels = Math.max(narration.channels, bed.channels);
  const frames = Math.max(narration.frames, bed.frames);

  const narrationWide = mixChannels(narration, channels);
  const bedWide = mixChannels(bed, channels);

  const mixGainDb = options.mixGainDb ?? 0;
  const bedGainDb = options.bedGainDb ?? 0;
  if (!Number.isFinite(mixGainDb) || !Number.isFinite(bedGainDb)) {
    throw new RenderError('mix and bed gains must be finite numbers of dB');
  }
  const mixGain = dbToLinear(mixGainDb);
  const bedGain = dbToLinear(bedGainDb);

  const envelope = buildEnvelope(frames, sampleRate, intervals, options);

  const narrationMix = new Float64Array(frames * channels);
  const bedSource = new Float64Array(frames * channels);
  const bedProcessed = new Float64Array(frames * channels);
  const mix = new Float64Array(frames * channels);

  for (let frame = 0; frame < frames; frame += 1) {
    const gain = envelope.gains[frame];
    const base = frame * channels;
    const hasNarration = frame < narration.frames;
    const hasBed = frame < bed.frames;
    for (let channel = 0; channel < channels; channel += 1) {
      const narrationSample = hasNarration ? narrationWide.data[base + channel] * mixGain : 0;
      const bedSample = hasBed ? bedWide.data[base + channel] * bedGain : 0;
      const processed = bedSample * gain;
      narrationMix[base + channel] = narrationSample;
      bedSource[base + channel] = bedSample;
      bedProcessed[base + channel] = processed;
      // A simple sum: the mix is a preview of the two files played together,
      // and over-range is reported rather than auto-normalised.
      mix[base + channel] = narrationSample + processed;
    }
  }

  const peaks = {
    mix: measurePeak(mix, channels, 1, sampleRate),
    bedProcessed: measurePeak(bedProcessed, channels, 1, sampleRate),
    bedSource: measurePeak(bedSource, channels, 1, sampleRate),
    narration: measurePeak(narrationMix, channels, 1, sampleRate),
  };

  const format = pickOutputFormat(narration, bed, options);
  const overlapMerge = mergeIntervals(intervals);
  const regions = envelope.regions;

  const timeline = {
    sampleRate,
    channels,
    channelLayout: channelNames(channels),
    frames,
    duration: frames / sampleRate,
    timebase: {
      startSeconds: 0,
      endSeconds: frames / sampleRate,
      // Written out so any tool that reads the sidecar can map without guessing.
      formula: 'frame / sampleRate = exportSecond; exportSecond = sourceSecond on both input tracks',
    },
    alignment: {
      policy: 'start-aligned at t=0; timeline runs to the longer track; shorter track is zero-padded with silence',
      shorterTrackPadded: narration.frames !== bed.frames,
      upmix: 'mono duplicated to every channel; downmix to mono is the channel mean',
    },
    narration: {
      frames: narration.frames,
      duration: narration.frames / sampleRate,
      channels: narration.channels,
      sampleRate: narration.sampleRate,
      bitDepth: narration.bitDepth,
      encoding: narration.encoding,
      paddedTo: frames,
      paddedFrames: frames - narration.frames,
    },
    bed: {
      frames: bed.frames,
      duration: bed.frames / sampleRate,
      channels: bed.channels,
      sampleRate: bed.sampleRate,
      bitDepth: bed.bitDepth,
      encoding: bed.encoding,
      paddedTo: frames,
      paddedFrames: frames - bed.frames,
    },
    options: { ...envelope.options, mixGainDb, bedGainDb },
    merge: {
      inputIntervals: intervals.length,
      mergedByOverlap: overlapMerge.length,
      mergedWithHoldBridge: regions.length,
    },
    regions: regions.map((region, index) => ({
      index,
      start: region.start,
      end: region.end,
      startFrame: Math.round(region.start * sampleRate),
      endFrame: Math.round(region.end * sampleRate),
      holdEndSeconds: Math.min(frames / sampleRate, region.end + envelope.options.hold),
      releaseEndSeconds: Math.min(frames / sampleRate, shapedEndSeconds(region, envelope.options)),
    })),
    peaks: {
      mix: peaks.mix,
      bedProcessed: peaks.bedProcessed,
      bedSource: peaks.bedSource,
      narration: peaks.narration,
    },
    warnings: [],
  };

  addOverRangeWarning(timeline, peaks.mix, format, 'mix', 'mix');
  addOverRangeWarning(timeline, peaks.bedProcessed, format, 'bed', 'processed bed');
  addIntervalWarnings(timeline, intervals, frames / sampleRate);

  return {
    mix,
    bedProcessed,
    bedSource,
    narrationMix,
    envelope,
    timeline,
    format,
    channels,
    frames,
    sampleRate,
    peaks,
    regions,
  };
}

function addOverRangeWarning(timeline, peak, format, output, label) {
  if (!peak.exceeds) return;
  const detail = format.encoding === 'int'
    ? `integer ${format.bitDepth}-bit output clips at full scale; lower the gain or export --encoding float`
    : 'float output stores the over-range value unclipped, but integer playback will distort';
  timeline.warnings.push({
    code: 'OVER_RANGE',
    output,
    peak: peak.peak,
    peakDb: peak.peakDb,
    firstExceedSeconds: peak.exceedSeconds,
    firstExceedFrame: peak.exceedFrame,
    message: `${label} peak ${peak.peakDb.toFixed(2)} dBFS exceeds 0 dBFS` +
      (peak.exceedSeconds == null ? '' : `, first at ${peak.exceedSeconds.toFixed(3)} s`) +
      `; ${detail}`,
  });
}

/**
 * Warnings for intervals that cannot fully take effect on this timeline. They
 * are not fatal — the export is still produced — but silently dropping a region
 * past the end would make the gain chart look wrong without explanation.
 */
function addIntervalWarnings(timeline, intervals, duration) {
  const beyond = intervals.filter((interval) => {
    const [start, end] = Array.isArray(interval) ? interval : [interval.start, interval.end];
    return typeof start === 'number' && typeof end === 'number' && start >= duration;
  });
  if (beyond.length) {
    timeline.warnings.push({
      code: 'INTERVAL_BEYOND_TIMELINE',
      count: beyond.length,
      message: `${beyond.length} narration interval(s) start at or after the export end ${duration.toFixed(3)} s ` +
        'and have no audio to duck; the export length comes from the longer input track',
    });
  }
  const negative = intervals.filter((interval) => {
    const [start, end] = Array.isArray(interval) ? interval : [interval.start, interval.end];
    return typeof start === 'number' && typeof end === 'number' && start < 0;
  });
  if (negative.length) {
    timeline.warnings.push({
      code: 'INTERVAL_BEFORE_START',
      count: negative.length,
      message: `${negative.length} narration interval(s) start before 0 s and are clamped to the timeline start`,
    });
  }
}

/**
 * Slice an absolute window of the already-rendered timeline for audition.
 *
 * The returned `data` is the export's own samples for [startFrame, endFrame),
 * and `offset` records where the window sits on the export timeline. A window
 * that starts mid-region therefore has the export's mid-region gain by
 * construction — there is no second envelope evaluation to drift.
 *
 * `source` chooses what to hear: `'mix'` (default) is narration + ducked bed,
 * `'bed'` is the standalone processed bed, which makes the applied gain easier
 * to judge without narration on top. Both come from the same frame grid.
 */
export function sliceForPreview(rendered, startSeconds, endSeconds, { source = 'mix' } = {}) {
  const { sampleRate, channels, frames } = rendered;
  if (source !== 'mix' && source !== 'bed') {
    throw new RenderError('preview source must be "mix" or "bed"');
  }
  if (!Number.isFinite(startSeconds) || !Number.isFinite(endSeconds)) {
    throw new RenderError('preview start and end must be finite seconds');
  }
  if (startSeconds < 0) throw new RenderError('preview start must be >= 0');
  if (endSeconds <= startSeconds) throw new RenderError('preview end must be greater than start');
  if (endSeconds > frames / sampleRate + 1e-9) {
    throw new RenderError(`preview end ${endSeconds}s is past the export end ${(frames / sampleRate).toFixed(3)}s`);
  }
  const startFrame = Math.floor(startSeconds * sampleRate);
  const endFrame = Math.min(frames, Math.ceil(endSeconds * sampleRate));
  if (endFrame <= startFrame) throw new RenderError('preview window is shorter than one frame');

  const buffer = source === 'bed' ? rendered.bedProcessed : rendered.mix;
  const slice = buffer.subarray(startFrame * channels, endFrame * channels);
  const gains = rendered.envelope.gains.subarray(startFrame, endFrame);
  return {
    source,
    startFrame,
    endFrame,
    startSeconds: startFrame / sampleRate,
    endSeconds: endFrame / sampleRate,
    frames: endFrame - startFrame,
    channels,
    sampleRate,
    data: new Float64Array(slice),
    gains: new Float64Array(gains),
    regions: rendered.envelope.regions,
    options: rendered.envelope.options,
    exportTimeline: { frames, duration: frames / sampleRate, sampleRate },
    warnings: rendered.timeline.warnings,
  };
}

/**
 * Offsets and gain evidence for a preview sidecar. Kept here (not in the CLI)
 * so tests and the demo agree on one definition of "the same position".
 *
 * `exportDb` is evaluated analytically from the merged regions with gainAt(),
 * while `previewFirstSampleDb` reads the sliced grid. They must agree: the
 * preview is a window onto the same export, so a mid-region start lands on the
 * same gain. Reporting both, and a boolean match, makes that checkable rather
 * than asserted.
 */
export function previewMapping(preview) {
  const { startFrame, startSeconds, endFrame, endSeconds, sampleRate, exportTimeline } = preview;
  const exportGain = gainAt(startSeconds, preview.regions, preview.options);
  const previewGain = preview.gains[0];
  return {
    offset: {
      startFrame,
      endFrame,
      startSeconds,
      endSeconds,
      frames: preview.frames,
    },
    mapping: {
      formula: 'previewSecond + offset.startSeconds = exportSecond',
      offsetStartSeconds: startSeconds,
      offsetStartFrame: startFrame,
      sampleRate,
    },
    startGain: {
      exportDb: linearToDb(exportGain),
      previewFirstSampleDb: linearToDb(previewGain),
      match: Math.abs(exportGain - previewGain) < 1e-9,
    },
    exportTimeline,
  };
}
