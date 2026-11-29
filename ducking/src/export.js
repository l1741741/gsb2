// Filesystem side of the export: write the mix, the processed bed, per-file
// timeline sidecars and a human-readable report. Kept separate from render.js so
// the render path stays browser-safe (the demo imports it directly).

import { mkdirSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { encodeWav } from './wav-format.js';

export function writeExports(rendered, { outDir, baseName = 'duck' } = {}) {
  if (!outDir) throw new Error('outDir is required');
  mkdirSync(outDir, { recursive: true });
  const { sampleRate, channels, frames, timeline, format } = rendered;

  const mixPath = join(outDir, `${baseName}-mix.wav`);
  const bedPath = join(outDir, `${baseName}-bed-ducked.wav`);
  const mixSidecar = join(outDir, `${baseName}-mix.timeline.json`);
  const bedSidecar = join(outDir, `${baseName}-bed-ducked.timeline.json`);
  const reportPath = join(outDir, `${baseName}-report.json`);

  const wavOptions = { sampleRate, channels, bitDepth: format.bitDepth, encoding: format.encoding };
  writeFileSync(mixPath, encodeWav({ ...wavOptions, data: rendered.mix }));
  writeFileSync(bedPath, encodeWav({ ...wavOptions, data: rendered.bedProcessed }));

  const common = {
    sampleRate,
    channels,
    channelLayout: timeline.channelLayout,
    frames,
    duration: frames / sampleRate,
    samplesPerSecond: sampleRate,
    startSeconds: 0,
    endSeconds: frames / sampleRate,
    options: timeline.options,
    regions: timeline.regions,
    alignment: timeline.alignment,
  };

  const mixTimeline = {
    file: basename(mixPath),
    kind: 'mix',
    ...common,
    track: 'narration + ducked bed',
    peak: { value: rendered.peaks.mix.peak, dBFS: rendered.peaks.mix.peakDb },
  };
  const bedTimeline = {
    file: basename(bedPath),
    kind: 'bed-ducked',
    ...common,
    track: 'bed only, ducking applied, narration absent',
    note: 'the processed bed keeps the mix timeline; narration times are silence here',
    peak: { value: rendered.peaks.bed.peak, dBFS: rendered.peaks.bed.peakDb },
  };

  const report = {
    generatedBy: 'ducking (offline, no speech recognition)',
    timeline: {
      sampleRate,
      channels,
      channelLayout: timeline.channelLayout,
      frames,
      duration: frames / sampleRate,
      start: 0,
      end: frames / sampleRate,
    },
    align: timeline.alignment,
    sourceTracks: {
      narration: timeline.narration,
      bed: timeline.bed,
    },
    results: {
      regions: timeline.regions,
      merge: timeline.merge,
      options: timeline.options,
      achievedDepthDb: rendered.envelope.achievedDepthDb,
      outputs: timeline.outputs,
      sources: timeline.sources,
    },
    warnings: timeline.warnings,
    files: {
      mix: basename(mixPath),
      bedDucked: basename(bedPath),
      mixTimeline: basename(mixSidecar),
      bedTimeline: basename(bedSidecar),
    },
  };

  writeFileSync(mixSidecar, JSON.stringify(mixTimeline, null, 2));
  writeFileSync(bedSidecar, JSON.stringify(bedTimeline, null, 2));
  writeFileSync(reportPath, JSON.stringify(report, null, 2));

  return { mixPath, bedPath, mixSidecar, bedSidecar, reportPath, report };
}
