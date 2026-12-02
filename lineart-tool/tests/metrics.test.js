import test from 'node:test';
import assert from 'node:assert/strict';
import { coverage, protectionWeights } from '../src/mask.js';
import {
  lineRetention,
  softIntegrity,
  hiddenUndercolour,
  alphaSummary,
  differenceSummary,
  protectionLocality,
} from '../src/metrics.js';
import { createAlignment } from '../src/alignment.js';
import { resample } from '../src/resample.js';
import { generateSamples } from '../samples/generate.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { decodePng } from '../src/png.js';
import { readFileSync } from 'node:fs';

let sampleDir;

test.before(() => {
  sampleDir = mkdtempSync(join(tmpdir(), 'lineart-metrics-'));
  generateSamples({ outDir: sampleDir });
});

test.after(() => {
  rmSync(sampleDir, { recursive: true, force: true });
});

function loadSample(name) {
  return decodePng(readFileSync(join(sampleDir, `${name}.png`)));
}

test('hidden undercolour inspector finds dirty transparent pixels and passes clean ones', () => {
  const dirty = {
    width: 2,
    height: 1,
    data: Uint8Array.from([255, 0, 255, 0, 0, 0, 0, 0]),
  };
  assert.deepEqual(hiddenUndercolour(dirty), { transparentPixelsWithRgb: 1, maxRgbComponent: 255 });
  const clean = {
    width: 2,
    height: 1,
    data: Uint8Array.from([1, 2, 3, 255, 0, 0, 0, 0]),
  };
  assert.deepEqual(hiddenUndercolour(clean), { transparentPixelsWithRgb: 0, maxRgbComponent: 0 });
});

test('line retention reports a real lift on the crossing sample', () => {
  const source = loadSample('crossing');
  const cover = coverage(source.data, source.width, source.height);
  const protection = protectionWeights(cover, source.width, source.height, { supportRadius: 2 });
  const alignment = createAlignment(source.width, source.height, 90, 60);
  const average = resample(source, 90, 60, { mode: 'box' });
  const protectedImage = resample(source, 90, 60, { mode: 'line', weights: protection.weights });
  const result = lineRetention(protection.core, source.width, source.height, {
    average,
    protected: protectedImage,
  }, alignment);
  assert.ok(result.average.samples > 0);
  assert.ok(result.protected.meanAlpha > result.average.meanAlpha + 0.15);
  assert.ok(result.lift.p10Alpha >= 0);
});

test('soft integrity is zero when soft-only bins are untouched', () => {
  const source = loadSample('soft');
  const cover = coverage(source.data, source.width, source.height);
  const protection = protectionWeights(cover, source.width, source.height, { supportRadius: 2 });
  const alignment = createAlignment(source.width, source.height, 100, 65);
  const average = resample(source, 100, 65, { mode: 'box' });
  const protectedImage = resample(source, 100, 65, { mode: 'line', weights: protection.weights });
  const soft = softIntegrity(protection.soft, protection.distanceToCore, source.width, source.height,
    average, protectedImage, alignment, { supportRadius: 2 });
  assert.ok(soft.samples > 100);
  assert.equal(soft.changedPixels, 0);
  assert.equal(soft.maxAlphaDelta, 0);
});

test('protection locality is 1 when every change is inside the band', () => {
  const source = loadSample('diagonal');
  const cover = coverage(source.data, source.width, source.height);
  const protection = protectionWeights(cover, source.width, source.height, { supportRadius: 2 });
  const alignment = createAlignment(source.width, source.height, 113, 75);
  const average = resample(source, 113, 75, { mode: 'box' });
  const protectedImage = resample(source, 113, 75, { mode: 'line', weights: protection.weights });
  const locality = protectionLocality(protection.weights, source.width, source.height, average, protectedImage, alignment);
  assert.ok(locality.changedPixels > 0);
  assert.equal(locality.changedOutsideProtection, 0);
  assert.equal(locality.locality, 1);
});

test('alpha summary finds content bounds and handles empty images', () => {
  const image = {
    width: 4,
    height: 4,
    data: new Uint8Array(4 * 4 * 4),
  };
  image.data[(1 * 4 + 2) * 4 + 3] = 255;
  const summary = alphaSummary(image);
  assert.deepEqual(summary.contentBounds, { x: 2, y: 1, width: 1, height: 1 });
  assert.equal(summary.nonZeroPixels, 1);
  const empty = alphaSummary({ width: 2, height: 2, data: new Uint8Array(16) });
  assert.equal(empty.contentBounds, null);
});

test('difference summary counts changed pixels and reports percentiles', () => {
  const a = { width: 4, height: 1, data: new Uint8Array(16) };
  const b = { width: 4, height: 1, data: new Uint8Array(16) };
  for (let i = 0; i < 4; i += 1) a.data[i * 4 + 3] = 100;
  b.data.set(a.data);
  b.data[3] = 150; // one pixel +50 alpha
  const summary = differenceSummary(a, b);
  assert.equal(summary.changedPixels, 1);
  assert.ok(Math.abs(summary.maxAbsAlphaDelta - 50 / 255) < 1e-6);
  assert.ok(summary.p95AbsAlphaDelta >= 0);
});
