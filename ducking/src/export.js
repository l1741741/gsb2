// Filesystem side of the export: the mix WAV, the standalone processed bed WAV,
// a timeline sidecar for each, the gain SVG/CSV and the JSON report.
//
// Kept apart from render.js so the render path stays browser-safe (the audition
// demo imports render.js directly and must not pull in node:fs).

import { mkdirSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { encodeWav } from './wav-format.js';

function commonTimeline(rendered) {
  const { timeline, sampleRate, channels, frames } = rendered;
  return {
    sampleRate,
    channels,
    channelLayout: timeline.channelLayout,
    frames,
    duration: frames / sampleRate,
    startSeconds: 0,
    endSeconds: frames / sampleRate,
    timebase: timeline.timebase,
    options: timeline.options,
    regions: timeline.regions,
    alignment: timeline.alignment,
    sources: {
      narration: timeline.narration,
      bed: timeline.bed,
    },
  };
}

/**
 * Write every export artefact.
 *
 * @param {object} rendered  return value of renderDucking()
 * @param {{outDir:string, baseName?:string}} target
 * @returns {{paths:object, report:object, clipping:object}}
 */
export function writeExports(rendered, { outDir, baseName = 'duck' } = {}) {
  if (!outDir) throw new Error('outDir is required');
  mkdirSync(outDir, { recursive: true });
  const { sampleRate, channels, frames, format } = rendered;

  const paths = {
    mix: join(outDir, `${baseName}-mix.wav`),
    bedDucked: join(outDir, `${baseName}-bed-ducked.wav`),
    mixTimeline: join(outDir, `${baseName}-mix.timeline.json`),
    bedTimeline: join(outDir, `${baseName}-bed-ducked.timeline.json`),
    report: join(outDir, `${baseName}-report.json`),
  };

  const wavOptions = { sampleRate, channels, bitDepth: format.bitDepth, encoding: format.encoding };
  const mixBytes = encodeWav({ ...wavOptions, data: rendered.mix });
  const bedBytes = encodeWav({ ...wavOptions, data: rendered.bedProcessed });
  writeFileSync(paths.mix, mixBytes);
  writeFileSync(paths.bedDucked, bedBytes);
  const clipping = {
    mix: { clippedSamples: mixBytes.clipped, peak: mixBytes.peak },
    bed: { clippedSamples: bedBytes.clipped, peak: bedBytes.peak },
  };

  const common = commonTimeline(rendered);
  const mixTimeline = {
    file: basename(paths.mix),
    kind: 'mix',
    track: 'narration + ducked bed (the two source tracks summed)',
    ...common,
    format: { ...format },
    peak: { value: rendered.peaks.mix.peak, dBFS: rendered.peaks.mix.peakDb },
  };
  const bedTimeline = {
    file: basename(paths.bedDucked),
    kind: 'bed-ducked',
    track: 'bed only, ducked; narration is absent, but every timestamp is the mix timeline',
    note: 'narration is silent here by construction — use this file to hear or measure the gain curve on its own',
    ...common,
    format: { ...format },
    peak: { value: rendered.peaks.bedProcessed.peak, dBFS: rendered.peaks.bedProcessed.peakDb },
  };

  const report = {
    generatedBy: 'podcast-ducking-offline (no speech recognition, no network)',
    timeline: {
      sampleRate,
      channels,
      channelLayout: common.channelLayout,
      frames,
      duration: frames / sampleRate,
      start: 0,
      end: frames / sampleRate,
      formula: common.timebase.formula,
    },
    alignment: common.alignment,
    sourceTracks: {
      narration: rendered.timeline.narration,
      bed: rendered.timeline.bed,
    },
    results: {
      regions: rendered.timeline.regions,
      merge: rendered.timeline.merge,
      options: rendered.timeline.options,
      achievedDepthDb: rendered.envelope.achievedDepthDb,
      peaks: rendered.timeline.peaks,
    },
    warnings: rendered.timeline.warnings,
    // Integer encoding clips at full scale; reporting how many samples were
    // actually beyond 1.0 keeps that from looking like clean output.
    clipping,
    files: {
      mix: basename(paths.mix),
      bedDucked: basename(paths.bedDucked),
      mixTimeline: basename(paths.mixTimeline),
      bedTimeline: basename(paths.bedTimeline),
    },
  };

  writeFileSync(paths.mixTimeline, JSON.stringify(mixTimeline, null, 2));
  writeFileSync(paths.bedTimeline, JSON.stringify(bedTimeline, null, 2));
  writeFileSync(paths.report, JSON.stringify(report, null, 2));

  return {
    paths,
    report,
    clipping: {
      mix: mixBytes.clipped,
      bed: bedBytes.clipped,
    },
  };
}
