// Ad-hoc measurement helper: compares the processed bed against the source
// bed to report the actual gain at chosen times.
// Run: node tools/measure.js <dir containing fx/ and out/>

import { readWav } from '../src/wav.js';

const root = process.argv[2];
if (!root) {
  process.stderr.write('usage: node test/measure.js <dir containing fx/ and out/>\n');
  process.exit(2);
}

const scenarios = ['overlap', 'phrases', 'tail'];
const probesByScenario = {
  overlap: [[1.7, 1.8], [2.6, 2.8], [3.3, 3.4], [4.2, 4.4]],
  phrases: [[1.45, 1.5], [2.5, 2.9], [3.6, 3.8]],
  tail: [[3.8, 3.9], [4.2, 4.4], [7.0, 7.9]],
};

function rms(track, channels, t0, t1) {
  let sum = 0;
  let count = 0;
  const sr = track.sampleRate;
  for (let f = Math.floor(t0 * sr); f < Math.floor(t1 * sr); f += 1) {
    for (let c = 0; c < channels; c += 1) {
      const v = track.data[f * track.channels + c];
      sum += v * v;
      count += 1;
    }
  }
  return Math.sqrt(sum / count);
}

for (const name of scenarios) {
  const processed = readWav(`${root}/out/${name}/${name}-bed-ducked.wav`);
  const source = readWav(`${root}/fx/${name}-bed.wav`);
  const channels = Math.min(processed.channels, source.channels);
  process.stdout.write(`${name}\n`);
  for (const [a, b] of probesByScenario[name]) {
    const gainDb = 20 * Math.log10(rms(processed, channels, a, b) / rms(source, channels, a, b));
    process.stdout.write(`  ${a}..${b}s  gain ${gainDb.toFixed(2)} dB\n`);
  }
}
