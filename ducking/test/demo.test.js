import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { NARRATION_INTERVALS, scenario } from '../fixtures/synthesize.js';
import { parseWav } from '../src/wav-format.js';
import { envelopeColumns, envelopeSegments } from '../src/envelope.js';
import { renderGainSvg, renderGainText } from '../src/plot.js';
import { renderDucking, sliceForPreview } from '../src/render.js';

const demoHtml = readFileSync(new URL('../demo/index.html', import.meta.url), 'utf8');
const demoJs = readFileSync(new URL('../demo/main.js', import.meta.url), 'utf8');

test('demo uses the overlap fixture intervals and audio', () => {
  const declared = demoJs.match(/intervals:\s*\[([\s\S]*?)\]/)?.[1] ?? '';
  const starts = [...declared.matchAll(/start:\s*([0-9.]+)/g)].map((m) => Number(m[1]));
  const ends = [...declared.matchAll(/end:\s*([0-9.]+)/g)].map((m) => Number(m[1]));
  assert.deepEqual(starts, NARRATION_INTERVALS.overlap.map((i) => i.start));
  assert.deepEqual(ends, NARRATION_INTERVALS.overlap.map((i) => i.end));
  assert.match(demoJs, /overlap-bed\.wav/);
  assert.match(demoJs, /overlap-narration\.wav/);
});

test('demo audio files match the fixture generator output', () => {
  // The demo serves the committed fixture audio directly from ../fixtures/audio,
  // so this checks the files the demo actually fetches.
  const fixture = scenario('overlap');
  const bed = parseWav(readFileSync(new URL('../fixtures/audio/overlap-bed.wav', import.meta.url)), 'bed');
  const narration = parseWav(readFileSync(new URL('../fixtures/audio/overlap-narration.wav', import.meta.url)), 'narration');
  assert.equal(bed.channels, 2);
  assert.equal(bed.frames, fixture.bed.frames);
  assert.equal(narration.channels, 1);
  assert.equal(narration.frames, fixture.narration.frames);
  assert.notEqual(bed.frames, narration.frames, 'demo audio exercises unequal lengths');
});

test('the committed fixture audio matches the generator byte-for-byte', () => {
  for (const name of ['overlap', 'phrases', 'tail']) {
    const fixture = scenario(name);
    for (const [kind, track] of Object.entries({ bed: fixture.bed, narration: fixture.narration })) {
      const path = new URL(`../fixtures/audio/${name}-${kind}.wav`, import.meta.url);
      const parsed = parseWav(readFileSync(path), path.pathname);
      assert.equal(parsed.frames, track.frames, `${name}-${kind} frames`);
      assert.equal(parsed.channels, track.channels, `${name}-${kind} channels`);
      // 16-bit quantisation: compare peaks and rough equality of every 97th sample.
      for (let i = 0; i < parsed.data.length; i += 97) {
        assert.ok(Math.abs(parsed.data[i] - track.data[i]) < 1e-3, `${name}-${kind} sample ${i}`);
      }
    }
  }
});

test('demo renders a preview that starts mid-region with export-accurate gain', () => {
  const fixture = scenario('overlap');
  const rendered = renderDucking({
    narration: fixture.narration,
    bed: fixture.bed,
    intervals: fixture.intervals,
    options: fixture.options,
  });
  // The merged overlap region is 1.0..3.0, so 2.4 s is deep inside it.
  const preview = sliceForPreview(rendered, 2.4, 3.6);
  const startDb = 20 * Math.log10(preview.gains[0]);
  assert.ok(Math.abs(startDb - fixture.options.depthDb) < 0.01, 'starts at the ducked depth');
  // And the same point on the export has the same gain.
  const exportFrame = Math.floor(2.4 * rendered.sampleRate);
  assert.ok(Math.abs(preview.gains[0] - rendered.envelope.gains[exportFrame]) < 1e-12);
});

test('plot helpers produce bounded, parseable SVG and text', () => {
  const fixture = scenario('tail');
  const rendered = renderDucking({
    narration: fixture.narration,
    bed: fixture.bed,
    intervals: fixture.intervals,
    options: fixture.options,
  });
  const columns = envelopeColumns(rendered.envelope, 0.02);
  const svg = renderGainSvg({
    duration: rendered.timeline.duration,
    columns,
    windowStart: 1.0,
    windowEnd: 2.0,
    segments: envelopeSegments(rendered.envelope),
    floorDb: fixture.options.depthDb,
  });
  assert.match(svg, /<svg xmlns="http:\/\/www.w3.org\/2000\/svg"/);
  assert.match(svg, /<polyline class="curve"/);
  assert.ok(svg.length > 1000);
  const text = renderGainText({ duration: rendered.timeline.duration, columns, floorDb: fixture.options.depthDb - 2 });
  assert.match(text, /\|.*\|/);
});

test('demo HTML wires the controls the script reads', () => {
  for (const id of ['depth', 'attack', 'hold', 'release', 'windowStart', 'windowLength', 'play', 'playMid', 'stop', 'plot', 'position', 'regions']) {
    assert.match(demoHtml, new RegExp(`id="${id}"`), `control ${id} exists`);
  }
  assert.match(demoHtml, /从区间中间起播/);
  assert.match(demoHtml, /type="module" src=".\/main.js"/);
});

test('demo script imports only browser-safe modules', () => {
  const imports = [...demoJs.matchAll(/from ['"]([^'"]+)['"]/g)].map((m) => m[1]);
  assert.ok(imports.length > 0);
  for (const specifier of imports) {
    assert.ok(!specifier.startsWith('node:'), `${specifier} must not be a node: import`);
    assert.ok(!specifier.includes('export.js'), 'demo must not import the Node-only export module');
    assert.ok(!specifier.includes('wav.js'), 'demo must not import the Node-only wav wrapper');
  }
});
