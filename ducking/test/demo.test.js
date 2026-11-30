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

test('the demo declares the same intervals as the fixture generator', () => {
  const block = demoJs.match(/const SCENARIOS = \{([\s\S]*?)\n\};/)?.[1] ?? '';
  for (const name of Object.keys(NARRATION_INTERVALS)) {
    const section = block.match(new RegExp(`${name}: \\{([\\s\\S]*?)\\n  \\}`))?.[1] ?? '';
    const starts = [...section.matchAll(/start:\s*([0-9.]+)/g)].map((match) => Number(match[1]));
    const ends = [...section.matchAll(/end:\s*([0-9.]+)/g)].map((match) => Number(match[1]));
    assert.deepEqual(starts, NARRATION_INTERVALS[name].map((interval) => interval.start), `${name} starts`);
    assert.deepEqual(ends, NARRATION_INTERVALS[name].map((interval) => interval.end), `${name} ends`);
    assert.match(section, new RegExp(`${name}-bed\\.wav`));
    assert.match(section, new RegExp(`${name}-narration\\.wav`));
  }
});

test('committed fixture WAVs match the generator and exercise unequal inputs', () => {
  for (const name of ['overlap', 'phrases', 'tail']) {
    const fixture = scenario(name);
    const bed = parseWav(readFileSync(new URL(`../fixtures/audio/${name}-bed.wav`, import.meta.url)), 'bed');
    const narration = parseWav(readFileSync(new URL(`../fixtures/audio/${name}-narration.wav`, import.meta.url)), 'narration');
    assert.equal(bed.frames, fixture.bed.frames, `${name} bed frames`);
    assert.equal(narration.frames, fixture.narration.frames, `${name} narration frames`);
    assert.equal(bed.channels, fixture.bed.channels, `${name} bed channels`);
    assert.equal(narration.channels, fixture.narration.channels, `${name} narration channels`);
    assert.notEqual(bed.frames, narration.frames, `${name}: unequal lengths on purpose`);
    assert.notEqual(bed.channels, narration.channels, `${name}: unequal channels on purpose`);
    // 16-bit quantisation: spot-check samples rather than the whole file.
    for (const [parsed, track] of [[bed, fixture.bed], [narration, fixture.narration]]) {
      for (let i = 0; i < parsed.data.length; i += 97) {
        assert.ok(Math.abs(parsed.data[i] - track.data[i]) < 1e-3, `${name}: sample ${i}`);
      }
    }
  }
});

test('a demo preview starting mid-region keeps the export gain', () => {
  const fixture = scenario('overlap');
  const rendered = renderDucking({
    narration: fixture.narration,
    bed: fixture.bed,
    intervals: fixture.intervals,
    options: fixture.options,
  });
  // The merged region is 1.0..3.0, so 2.4 s is well inside the plateau.
  const preview = sliceForPreview(rendered, 2.4, 3.6);
  const startDb = 20 * Math.log10(preview.gains[0]);
  assert.ok(Math.abs(startDb - fixture.options.depthDb) < 0.01, 'starts at the ducked depth');
  const exportFrame = Math.floor(2.4 * rendered.sampleRate);
  assert.ok(Math.abs(preview.gains[0] - rendered.envelope.gains[exportFrame]) < 1e-12);
});

test('plot helpers produce parseable SVG with window and bands, and a text plot', () => {
  const fixture = scenario('tail');
  const rendered = renderDucking({
    narration: fixture.narration,
    bed: fixture.bed,
    intervals: fixture.intervals,
    options: fixture.options,
  });
  const columns = envelopeColumns(rendered.envelope, 0.02);
  const segments = envelopeSegments(rendered.envelope);
  const svg = renderGainSvg({
    duration: rendered.timeline.duration,
    columns,
    segments,
    floorDb: fixture.options.depthDb,
    windowStart: 1.0,
    windowEnd: 2.0,
    title: 'test',
  });
  assert.match(svg, /<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);
  assert.match(svg, /<polyline class="curve"/);
  assert.match(svg, /class="attack"/);
  assert.match(svg, /class="hold"/);
  assert.match(svg, /class="release"/);
  assert.match(svg, /class="window"/);
  assert.ok(svg.length > 1000);

  const text = renderGainText({ duration: rendered.timeline.duration, columns, floorDb: fixture.options.depthDb - 2 });
  assert.match(text, /\|#/);
  assert.match(text, /0s/);
});

test('demo HTML wires the controls the script reads', () => {
  for (const id of ['scenario', 'which', 'depth', 'attack', 'hold', 'release', 'windowStart', 'windowLength',
    'play', 'playMid', 'stop', 'plot', 'position', 'regions']) {
    assert.match(demoHtml, new RegExp(`id="${id}"`), `control ${id} exists`);
  }
  assert.match(demoHtml, /从区间中间起播/);
  assert.match(demoHtml, /type="module" src="\.\/main\.js"/);
});

test('demo script imports only browser-safe modules', () => {
  const specifiers = [...demoJs.matchAll(/from ['"]([^'"]+)['"]/g)].map((match) => match[1]);
  assert.ok(specifiers.length > 0);
  for (const specifier of specifiers) {
    assert.ok(!specifier.startsWith('node:'), `${specifier} must not be a node: import`);
    assert.ok(!specifier.includes('export.js'), 'demo must not import the Node-only export module');
    assert.ok(!specifier.includes('wav.js'), 'demo must not import the Node-only wav wrapper');
    assert.ok(!specifier.includes('intervals-input'), 'demo must not import the Node-only file reader');
  }
});
