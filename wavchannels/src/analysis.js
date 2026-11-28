/**
 * Amplitude, level, silence, correlation and polarity measurements.
 *
 * Invariants enforced here (not left to callers):
 *   - Channels are measured independently.  A silent channel is reported as
 *     silent, never promoted to any role (in particular never to LFE).
 *   - Correlation and polarity results are tagged `hintOnly` and are never
 *     emitted as a mapping decision.
 *   - "Silence" distinguishes exact digital zero from merely low level.
 */

export const DEFAULT_ANALYSIS = Object.freeze({
  // A sample below this amplitude counts as low level.  -80 dBFS is far below
  // programme material but still distinguishes dither from silence.
  silenceDbfs: -80,
  // Minimum run length reported as a "long silence".
  silenceMinSeconds: 0.5,
  // Window used to expose isolated peaks so a single click cannot hide.
  peakWindowSeconds: 0.25,
  // A peak magnitude at or above this counts as a clipping sample.
  clipThreshold: 0.999,
});

export function amplitudeToDbfs(value) {
  if (value === null || value === undefined) return null;
  if (!Number.isFinite(value)) return null;
  if (value <= 0) return -Infinity;
  return 20 * Math.log10(value);
}

export function dbfsToAmplitude(dbfs) {
  if (!Number.isFinite(dbfs)) return 1;
  return 10 ** (dbfs / 20);
}

/**
 * Measure each channel independently.
 *
 * @param {Array<Float32Array>} channels decoded data, one array per channel
 * @param {number} sampleRate
 * @param {object} [options] overrides for DEFAULT_ANALYSIS
 * @returns {object} per-channel peak, RMS, crest, silence runs
 */
export function measureChannels(channels, sampleRate, options = {}) {
  if (!Array.isArray(channels) || channels.length === 0) throw new TypeError('channels must be a non-empty array');
  if (!Number.isFinite(sampleRate) || sampleRate <= 0) throw new TypeError('sampleRate must be positive');
  const frames = channels[0].length;
  if (channels.some((channel) => channel.length !== frames)) throw new Error('channels have mismatched frame counts');
  const settings = { ...DEFAULT_ANALYSIS };
  for (const key of Object.keys(DEFAULT_ANALYSIS)) {
    if (options[key] === undefined) continue;
    if (!Number.isFinite(options[key])) throw new TypeError(`${key} must be a finite number`);
    settings[key] = options[key];
  }
  if (settings.silenceMinSeconds < 0) throw new RangeError('silenceMinSeconds must be non-negative');
  if (settings.peakWindowSeconds <= 0) throw new RangeError('peakWindowSeconds must be positive');
  if (settings.clipThreshold <= 0 || settings.clipThreshold > 1) throw new RangeError('clipThreshold must be in (0, 1]');

  const silenceThreshold = dbfsToAmplitude(settings.silenceDbfs);
  const minRunFrames = Math.max(1, Math.floor(settings.silenceMinSeconds * sampleRate));
  const windowFrames = Math.max(1, Math.floor(settings.peakWindowSeconds * sampleRate));
  const windowCount = frames ? Math.ceil(frames / windowFrames) : 0;

  const perChannel = [];
  for (let index = 0; index < channels.length; index += 1) {
    const samples = channels[index];
    let peak = 0;
    let peakFrame = -1;
    let sumSquares = 0;
    let signedSum = 0;
    let nonFinite = 0;
    let exactZeroFrames = 0;
    let lowLevelFrames = 0;
    let clipFrames = 0;
    let lastNonZeroFrame = -1;
    const windowPeaks = new Float32Array(windowCount);
    const regions = [];

    let runStart = -1;
    let runNonZero = 0;
    let runNonFinite = 0;

    for (let frame = 0; frame < frames; frame += 1) {
      const value = samples[frame];
      let silent;
      if (!Number.isFinite(value)) {
        nonFinite += 1;
        silent = true; // a non-finite sample can never be programme content
      } else {
        const magnitude = Math.abs(value);
        if (magnitude > peak) {
          peak = magnitude;
          peakFrame = frame;
        }
        if (magnitude >= settings.clipThreshold) clipFrames += 1;
        sumSquares += value * value;
        signedSum += value;
        if (value === 0) {
          exactZeroFrames += 1;
        } else {
          lastNonZeroFrame = frame;
        }
        silent = magnitude < silenceThreshold;
        if (silent) {
          lowLevelFrames += 1;
        } else {
          const window = Math.floor(frame / windowFrames);
          if (magnitude > windowPeaks[window]) windowPeaks[window] = magnitude;
        }
      }

      if (silent) {
        if (runStart < 0) {
          runStart = frame;
          runNonZero = 0;
          runNonFinite = 0;
        }
        if (!Number.isFinite(value)) runNonFinite += 1;
        else if (value !== 0) runNonZero += 1;
      } else if (runStart >= 0) {
        pushRegion(regions, runStart, frame, runNonZero, runNonFinite, minRunFrames);
        runStart = -1;
      }
    }
    if (runStart >= 0) pushRegion(regions, runStart, frames, runNonZero, runNonFinite, minRunFrames);

    const finiteFrames = frames - nonFinite;
    const rms = finiteFrames ? Math.sqrt(sumSquares / finiteFrames) : null;
    const crest = rms && rms > 0 ? peak / rms : null;
    perChannel.push({
      index,
      frames,
      peak,
      peakFrame,
      peakSeconds: peakFrame >= 0 ? peakFrame / sampleRate : null,
      peakDbfs: amplitudeToDbfs(peak),
      rms,
      rmsDbfs: amplitudeToDbfs(rms),
      crestFactor: crest,
      crestDbfs: crest === null ? null : 20 * Math.log10(crest),
      dcOffset: finiteFrames ? signedSum / finiteFrames : null,
      nonFiniteSamples: nonFinite,
      finiteFrames,
      exactZeroFrames,
      lowLevelFrames,
      // Non-finite samples are counted separately: they are neither
      // programme content nor digital silence.
      activeFrames: frames - lowLevelFrames - nonFinite,
      clipFrames,
      lastNonZeroFrame,
      windowPeaks,
      windowFrames,
      silentRegions: regions.map((region) => ({
        ...region,
        startSeconds: region.startFrame / sampleRate,
        endSeconds: region.endFrame / sampleRate,
        durationSeconds: (region.endFrame - region.startFrame) / sampleRate,
      })),
      silenceThresholdDbfs: settings.silenceDbfs,
      silenceThresholdLinear: silenceThreshold,
    });
  }

  return {
    sampleRate,
    frames,
    settings: { ...settings, silenceThreshold, minRunFrames, windowFrames },
    channels: perChannel,
  };
}

function pushRegion(regions, startFrame, endFrame, nonzeroSamples, nonFiniteSamples, minRunFrames) {
  if (endFrame - startFrame < minRunFrames) return;
  if (nonFiniteSamples > 0) return; // an invalid run is not reported as silence
  regions.push({ startFrame, endFrame, frames: endFrame - startFrame, exactZero: nonzeroSamples === 0 });
}

/**
 * Pearson correlation between two channels.  Returns null when either
 * channel is flat, because correlation is undefined there.
 */
export function correlate(a, b, { lagFrames = 0 } = {}) {
  if (a.length !== b.length) throw new Error('correlation requires equal frame counts');
  if (!Number.isInteger(lagFrames)) throw new TypeError('lagFrames must be an integer');
  const length = a.length - Math.abs(lagFrames);
  const startA = lagFrames < 0 ? -lagFrames : 0;
  const startB = lagFrames > 0 ? lagFrames : 0;
  if (length <= 1) return null;
  const meanA = meanOf(a, startA, length);
  const meanB = meanOf(b, startB, length);
  let num = 0;
  let denA = 0;
  let denB = 0;
  for (let i = 0; i < length; i += 1) {
    const da = a[startA + i] - meanA;
    const db = b[startB + i] - meanB;
    num += da * db;
    denA += da * da;
    denB += db * db;
  }
  if (denA === 0 || denB === 0) return null;
  return num / Math.sqrt(denA * denB);
}

function meanOf(samples, start, length) {
  let total = 0;
  for (let i = 0; i < length; i += 1) total += samples[start + i];
  return total / length;
}

function nonNegative(value, name) {
  if (!Number.isFinite(value) || value < 0) throw new TypeError(`${name} must be a non-negative number`);
  return value;
}

/**
 * Correlation matrix and a short lag search.  Everything returned here is
 * explicitly a hint: it must not be promoted to a channel mapping.
 *
 * The lag search is deliberately cheap and bounded: a coarse decimated scan
 * followed by a full-resolution refinement around the best coarse lag, using
 * at most `lagSearchSeconds` of the file.  A hint does not need every sample.
 */
export function correlationHints(
  channels,
  sampleRate,
  { maxLagMs = 20, strongThreshold = 0.75, lagSearchSeconds = 1.0 } = {},
) {
  if (!Number.isFinite(sampleRate) || sampleRate <= 0) throw new TypeError('sampleRate must be positive');
  const lagLimitMs = nonNegative(maxLagMs, 'maxLagMs');
  const threshold = nonNegative(strongThreshold, 'strongThreshold');
  const searchLimit = nonNegative(lagSearchSeconds, 'lagSearchSeconds');
  const count = channels.length;
  const matrix = Array.from({ length: count }, () => new Array(count).fill(null));
  for (let i = 0; i < count; i += 1) {
    matrix[i][i] = 1;
    for (let j = i + 1; j < count; j += 1) {
      const value = correlate(channels[i], channels[j]);
      matrix[i][j] = value;
      matrix[j][i] = value;
    }
  }
  const maxLag = Math.min(
    Math.floor((lagLimitMs / 1000) * sampleRate),
    Math.floor(channels[0].length / 2),
  );
  const windowFrames = Math.min(channels[0].length, Math.max(1, Math.floor(searchLimit * sampleRate)));
  const pairs = [];
  if (maxLag > 0) {
    for (let i = 0; i < count; i += 1) {
      for (let j = i + 1; j < count; j += 1) {
        if (matrix[i][j] === null) continue;
        const { lagFrames, correlation } = lagSearch(channels[i], channels[j], { maxLag, windowFrames });
        if (Math.abs(correlation) >= threshold) {
          pairs.push({
            a: i,
            b: j,
            correlation,
            lagFrames,
            lagMs: (lagFrames / sampleRate) * 1000,
          });
        }
      }
    }
  }
  return {
    hintOnly: true,
    hintNote: '相关系数与反相/延时分析只是线索，不能据此自动改写声道映射。',
    matrix,
    pairs,
    maxLagMs: (maxLag / sampleRate) * 1000,
  };
}

/**
 * Bounded lag search: coarse decimated scan, then full-resolution refine.
 * Returns the lag with the largest |correlation| over the search range.
 */
function lagSearch(a, b, { maxLag, windowFrames }) {
  const length = Math.min(windowFrames, a.length);
  const baseline = correlate(a.subarray(0, length), b.subarray(0, length)) ?? 0;
  if (maxLag < 1 || length < 16) return { lagFrames: 0, correlation: baseline };

  // Coarse pass: decimate so the coarse lag grid is finer than the refine
  // radius, and cap the scan window so cost stays bounded on long files.
  const decimation = Math.max(1, Math.floor(maxLag / 256));
  const coarseFrames = Math.min(Math.floor(length / decimation), 4096);
  if (coarseFrames < 8) return { lagFrames: 0, correlation: baseline };
  const coarseA = new Float64Array(coarseFrames);
  const coarseB = new Float64Array(coarseFrames);
  for (let index = 0; index < coarseFrames; index += 1) {
    coarseA[index] = a[index * decimation];
    coarseB[index] = b[index * decimation];
  }
  const coarseMax = Math.ceil(maxLag / decimation);
  let best = baseline;
  let coarseLag = 0;
  for (let lag = 1; lag <= coarseMax; lag += 1) {
    const forward = correlate(coarseA, coarseB, { lagFrames: lag });
    if (forward !== null && Math.abs(forward) > Math.abs(best)) {
      best = forward;
      coarseLag = lag;
    }
    const backward = correlate(coarseA, coarseB, { lagFrames: -lag });
    if (backward !== null && Math.abs(backward) > Math.abs(best)) {
      best = backward;
      coarseLag = -lag;
    }
  }
  if (coarseLag === 0) return { lagFrames: 0, correlation: best };

  // Fine pass around the coarse estimate on a full-rate window.
  const refineWindow = Math.min(length, 16384);
  const center = coarseLag * decimation;
  const radius = Math.max(decimation, 4);
  const fineA = a.subarray(0, refineWindow);
  const fineB = b.subarray(0, refineWindow);
  let fineLag = center;
  for (let lag = center - radius; lag <= center + radius; lag += 1) {
    if (lag === 0) continue;
    if (Math.abs(lag) > maxLag) continue;
    const value = correlate(fineA, fineB, { lagFrames: lag });
    if (value !== null && Math.abs(value) > Math.abs(best)) {
      best = value;
      fineLag = lag;
    }
  }
  return { lagFrames: fineLag, correlation: best };
}

/**
 * Strong negative correlation is reported as a polarity hint, never as a
 * correction the tool would apply by itself.
 */
export function polarityHints(channels, sampleRate, options = {}) {
  const hints = correlationHints(channels, sampleRate, options);
  const polarity = hints.pairs
    .filter((pair) => pair.correlation <= -0.75)
    .map((pair) => ({
      ...pair,
      hint: `通道 ${pair.a + 1} 与 ${pair.b + 1} 强负相关，可能其中一路反相；需人工试听确认，本工具不会自动改正。`,
    }));
  return { ...hints, polarity };
}
