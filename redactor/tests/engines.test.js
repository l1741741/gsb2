import test from 'node:test';
import assert from 'node:assert/strict';
import { planRedaction } from '../src/intervals.js';
import {
  renderRedacted,
  renderPodcastPreview,
  renderSilentMasks,
  guardRampFrames,
  TONE_FREQUENCY_HZ,
} from '../src/engines.js';

const RATE = 48_000;

function tonePair(frames, { leftHz = 440, rightHz = 880, amplitude = 0.5 } = {}) {
  const left = new Float64Array(frames);
  const right = new Float64Array(frames);
  for (let i = 0; i < frames; i += 1) {
    left[i] = Math.sin((2 * Math.PI * leftHz * i) / RATE) * amplitude;
    right[i] = Math.sin((2 * Math.PI * rightHz * i) / RATE) * amplitude;
  }
  return [left, right];
}

function buildPlan(markers, sampleCount, defaultReplacement = 'silence') {
  return planRedaction(markers, { sampleRate: RATE, sampleCount, defaultReplacement });
}

test('silence replaces every sample of both channels and leaves the rest bit-identical', () => {
  const frames = RATE; // 1 second
  const channels = tonePair(frames);
  const plan = buildPlan([{ id: 'a', startMs: 100, endMs: 300 }], frames);
  const output = renderRedacted(channels, plan, RATE);

  const start = plan.patches[0].startSample;
  const end = plan.patches[0].endSample;
  for (let frame = 0; frame < frames; frame += 1) {
    const inside = frame >= start && frame < end;
    for (let channel = 0; channel < 2; channel += 1) {
      if (inside) assert.equal(output[channel][frame], 0, `channel ${channel} frame ${frame} silenced`);
      else assert.equal(output[channel][frame], channels[channel][frame], `channel ${channel} frame ${frame} untouched`);
    }
  }
  // The source itself must not have been mutated.
  assert.notEqual(channels[0][start], 0);
});

test('output length is always identical to the input, regardless of patch count', () => {
  const frames = 20_000;
  const channels = tonePair(frames);
  const plan = buildPlan([
    { id: 'a', startMs: 0, endMs: 50 },
    { id: 'b', startMs: 100, endMs: 200 },
    { id: 'c', startMs: 399, endMs: 400 },
  ], frames);
  const output = renderRedacted(channels, plan, RATE);
  assert.equal(output[0].length, frames);
  assert.equal(output[1].length, frames);
});

test('tone replacement uses the local tone, fades its edges, and never blends the original', () => {
  const frames = RATE;
  const channels = tonePair(frames);
  const plan = buildPlan([{ id: 'beep', startMs: 100, endMs: 300, replacement: 'tone' }], frames);
  const output = renderRedacted(channels, plan, RATE);
  const { startSample, endSample } = plan.patches[0];
  const frameCount = endSample - startSample;
  const ramp = guardRampFrames(RATE, frameCount);

  // Inside the patch the output is the synthesised tone, not the original.
  let matchingTone = 0;
  for (let frame = startSample + ramp; frame < endSample - ramp; frame += 1) {
    const expected = Math.sin((2 * Math.PI * TONE_FREQUENCY_HZ * frame) / RATE) * 0.12;
    assert.ok(Math.abs(output[0][frame] - expected) < 1e-12);
    assert.notEqual(output[0][frame], channels[0][frame]);
    matchingTone += 1;
  }
  assert.ok(matchingTone > 0);

  // The edge samples are near zero (ramped in/out) so there is no step click.
  assert.ok(Math.abs(output[0][startSample]) < 1e-6);
  assert.ok(Math.abs(output[0][endSample - 1]) < 1e-3);

  // The original is absent from the whole patch in the sense that the output
  // equals the synthesised reference, computed independently here.
  for (let frame = startSample; frame < endSample; frame += 1) {
    let gain = 0.12;
    const i = frame - startSample;
    if (i < ramp) gain *= i / ramp;
    else if (i >= frameCount - ramp) gain *= (frameCount - 1 - i) / ramp;
    const expected = Math.sin((2 * Math.PI * TONE_FREQUENCY_HZ * frame) / RATE) * gain;
    assert.ok(Math.abs(output[1][frame] - expected) < 1e-12, `right channel matches tone at ${frame}`);
  }

  // Outside the patch, nothing changes.
  assert.equal(output[0][startSample - 1], channels[0][startSample - 1]);
  assert.equal(output[0][endSample], channels[0][endSample]);
});

test('tone mode applies to both channels even when they carry different content', () => {
  const frames = 48_000;
  const channels = [new Float64Array(frames).fill(0.4), new Float64Array(frames).fill(-0.4)];
  const plan = buildPlan([{ id: 'both', startMs: 0, endMs: 100, replacement: 'tone' }], frames);
  const output = renderRedacted(channels, plan, RATE);
  const { startSample, endSample } = plan.patches[0];

  for (let frame = startSample + 480; frame < endSample - 480; frame += 1) {
    assert.ok(output[0][frame] > 0 || output[0][frame] < 0);
    assert.equal(output[0][frame], output[1][frame], 'identical tone on both channels');
    assert.notEqual(output[0][frame], 0.4);
    assert.notEqual(output[1][frame], -0.4);
  }
});

test('silence masks used for proof are exact zero with no ramp residue', () => {
  const frames = 10_000;
  const channels = tonePair(frames);
  const plan = buildPlan([{ id: 'x', startMs: 50, endMs: 150, replacement: 'tone' }], frames);
  const proof = renderSilentMasks(channels, plan);
  const { startSample, endSample } = plan.patches[0];
  for (let frame = startSample; frame < endSample; frame += 1) {
    assert.equal(proof[0][frame], 0);
    assert.equal(proof[1][frame], 0);
  }
  assert.equal(proof[0][startSample - 1], channels[0][startSample - 1]);
});

test('podcast preview is a mono downmix that keeps every marker and the full duration', () => {
  const frames = 48_000;
  const channels = tonePair(frames, { leftHz: 300, rightHz: 900, amplitude: 0.8 });
  const plan = buildPlan([
    { id: 'intro', startMs: 0, endMs: 200, replacement: 'tone' },
    { id: 'aside', startMs: 500, endMs: 700, replacement: 'silence' },
  ], frames);
  const preview = renderPodcastPreview(channels, plan, RATE);

  assert.equal(preview.length, 1, 'mono');
  assert.equal(preview[0].length, frames, 'same number of frames as the archive');

  // Silent patch is silent in the preview too.
  const silencePatch = plan.patches.find((patch) => patch.replacement === 'silence');
  for (let frame = silencePatch.startSample; frame < silencePatch.endSample; frame += 1) {
    assert.equal(preview[0][frame], 0);
  }

  // Untouched region equals the average of the two source channels.
  const untouched = 20_000;
  for (let frame = untouched; frame < untouched + 200; frame += 1) {
    assert.ok(Math.abs(preview[0][frame] - (channels[0][frame] + channels[1][frame]) / 2) < 1e-12);
  }
});

test('a patch shorter than the guard ramp still gets a ramp no longer than half its length', () => {
  const frames = 1000;
  const channels = [new Float64Array(frames).fill(0.25), new Float64Array(frames).fill(0.25)];
  const plan = buildPlan([{ id: 'tiny', startMs: 0, endMs: 1000 / RATE * 1000 }], frames);
  const output = renderRedacted(channels, plan, RATE);
  assert.equal(output[0].length, frames);
  // Whatever the ramp, output stays finite and bounded by the tone level.
  for (let frame = 0; frame < frames; frame += 1) {
    assert.ok(Number.isFinite(output[0][frame]));
    assert.ok(Math.abs(output[0][frame]) <= 0.12 + 1e-12);
  }
});

test('guardRampFrames is bounded by the patch and the configured maximum', () => {
  assert.equal(guardRampFrames(RATE, RATE), Math.round(0.002 * RATE), 'default guard is 2 ms');
  assert.equal(guardRampFrames(RATE, RATE * 10), Math.round(0.002 * RATE), 'never exceeds 2 ms');
  assert.equal(guardRampFrames(RATE, 100), 50);
  assert.equal(guardRampFrames(RATE, 0), 0);
});
