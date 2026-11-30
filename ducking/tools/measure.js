#!/usr/bin/env node
// Offline measurement helper: compare the processed bed with the source bed and
// print the actual gain in chosen windows. This is the numeric counterpart of
// listening to the synthetic fixtures.
//
//   node tools/measure.js out/
//
// Expects `out/<scenario>/<scenario>-bed-ducked.wav` from `duck render`, and the
// source beds in `fixtures/audio/`. Windows are chosen to land on the same part
// of the bed's 1.5 s amplitude pulse, so the RMS ratio isolates the ducking gain.

import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { readWav } from '../src/wav.js';

const here = dirname(fileURLToPath(import.meta.url));
const fixtures = resolve(here, '..', 'fixtures', 'audio');
const root = process.argv[2] ?? resolve(here, '..', 'out');

// Windows per scenario, labelled with what the envelope should be doing there.
const PROBES = {
  overlap: [
    { at: [0.6, 0.9], expect: 'before speech, 0 dB' },
    { at: [1.7, 1.9], expect: 'inside merged overlap, full depth' },
    { at: [2.5, 2.9], expect: 'after overlap, still full depth' },
    { at: [3.05, 3.2], expect: 'hold beyond speech end, full depth' },
    { at: [3.25, 3.6], expect: 'release ramp, between depth and 0' },
    { at: [4.2, 4.5], expect: 'after release, 0 dB' },
  ],
  phrases: [
    { at: [1.44, 1.5], expect: 'pause between phrases stays ducked (bridged)' },
    { at: [2.0, 2.4], expect: 'after both bridged phrases, release then 0 dB' },
    { at: [3.1, 3.35], expect: 'second, separate phrase, full depth' },
  ],
  tail: [
    { at: [3.0, 3.35], expect: 'last speech, full depth' },
    { at: [3.4, 3.65], expect: 'hold after speech end, full depth' },
    { at: [4.3, 4.6], expect: 'release finished, 0 dB' },
    { at: [7.0, 7.9], expect: 'bed-only tail, 0 dB' },
  ],
};

function rms(track, channels, t0, t1) {
  let sum = 0;
  let count = 0;
  for (let frame = Math.floor(t0 * track.sampleRate); frame < Math.floor(t1 * track.sampleRate); frame += 1) {
    for (let channel = 0; channel < channels; channel += 1) {
      const value = track.data[frame * track.channels + channel];
      sum += value * value;
      count += 1;
    }
  }
  return count ? Math.sqrt(sum / count) : 0;
}

let failures = 0;
for (const [scenario, probes] of Object.entries(PROBES)) {
  const processedPath = join(root, scenario, `${scenario}-bed-ducked.wav`);
  const sourcePath = join(fixtures, `${scenario}-bed.wav`);
  if (!existsSync(processedPath)) {
    process.stdout.write(`${scenario}: missing ${processedPath} — run duck render first\n`);
    failures += 1;
    continue;
  }
  const processed = readWav(processedPath);
  const source = readWav(sourcePath);
  const channels = Math.min(processed.channels, source.channels);
  process.stdout.write(`${scenario}\n`);
  for (const probe of probes) {
    const [t0, t1] = probe.at;
    const sourceLevel = rms(source, channels, t0, t1);
    const processedLevel = rms(processed, channels, t0, t1);
    const gain = sourceLevel > 0 ? 20 * Math.log10(processedLevel / sourceLevel) : -Infinity;
    process.stdout.write(`  ${t0.toFixed(2)}..${t1.toFixed(2)} s  ${gain.toFixed(2).padStart(7)} dB   ${probe.expect}\n`);
  }
}

if (failures) process.exitCode = 1;
