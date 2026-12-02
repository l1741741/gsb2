import test from 'node:test';
import assert from 'node:assert/strict';
import { hysteresisMask, labelComponents } from '../src/connectivity.js';
import { createAlignment } from '../src/alignment.js';
import { analyzeConnectivity, annotateReport } from '../src/qa.js';

function canvas(width, height) {
  return { width, height, data: new Uint8Array(width * height * 4) };
}

function put(canvasImage, x, y, alpha, rgb = [0, 0, 0]) {
  if (x < 0 || y < 0 || x >= canvasImage.width || y >= canvasImage.height) return;
  const p = (y * canvasImage.width + x) * 4;
  canvasImage.data[p] = rgb[0];
  canvasImage.data[p + 1] = rgb[1];
  canvasImage.data[p + 2] = rgb[2];
  canvasImage.data[p + 3] = Math.round(alpha * 255);
}

function hLine(image, y, x0, x1, alpha = 1) {
  for (let x = x0; x <= x1; x += 1) put(image, x, y, alpha);
}

test('hysteresis keeps anti-aliased fringes attached and drops isolated weak specks', () => {
  const width = 20;
  const height = 20;
  const widthMask = width * height;
  const coverage = new Float32Array(widthMask);
  // Solid stroke at alpha 1, a fringe at 0.3 next to it, and a lone 0.2 speck.
  for (let x = 2; x < 12; x += 1) coverage[10 * width + x] = 1;
  coverage[10 * width + 12] = 0.3;
  coverage[2 * width + 2] = 0.2;
  const { mask } = hysteresisMask(coverage, width, height, { strong: 0.5, weak: 0.1 });
  assert.equal(mask[10 * width + 12], 1, 'fringe connected to the stroke survives');
  assert.equal(mask[2 * width + 2], 0, 'isolated weak speck is not ink');
});

test('components are 8-connected, so a diagonal line is one component', () => {
  const width = 10;
  const height = 10;
  const mask = new Uint8Array(width * height);
  for (let i = 0; i < 5; i += 1) mask[i * width + i] = 1; // diagonal line
  mask[9 * width + 0] = 1; // two isolated corner pixels, not 8-adjacent
  mask[9 * width + 2] = 1;
  const { count, sizes, labels } = labelComponents(mask, width, height);
  assert.equal(count, 3);
  assert.equal(labels[0], labels[4 * width + 4]);
  assert.deepEqual(Array.from(sizes).sort((a, b) => a - b), [1, 1, 5]);
});

test('a stroke connected in the source but split in the output is reported', () => {
  const source = canvas(40, 40);
  hLine(source, 20, 4, 36);
  const output = canvas(10, 10);
  // 4x shrink: line maps to y=5; punch a hole at x=4.
  hLine(output, 5, 0, 3);
  hLine(output, 5, 5, 9);
  const alignment = createAlignment(40, 40, 10, 10);
  const report = analyzeConnectivity(source, output, alignment, { visibilityFloor: 0.25 });
  assert.equal(report.summary.breakCount, 1);
  assert.equal(report.breaks[0].outputComponents.length, 2);
  assert.ok(report.breaks[0].separationPixels >= 1);
  // The reported source box should contain the gap around x=16..20.
  const box = report.breaks[0].source;
  assert.ok(box.x <= 22 && box.x + box.width >= 14);
});

test('a stroke that is already broken in the source is never reported as a break', () => {
  const source = canvas(40, 40);
  hLine(source, 20, 4, 14);
  hLine(source, 20, 26, 36);
  const output = canvas(10, 10);
  hLine(output, 5, 1, 3);
  hLine(output, 5, 7, 9);
  const alignment = createAlignment(40, 40, 10, 10);
  const report = analyzeConnectivity(source, output, alignment, { visibilityFloor: 0.25 });
  assert.equal(report.summary.breakCount, 0);
  assert.equal(report.summary.lostCount, 0);
});

test('two parallel strokes that stay separate are not a break or a merge', () => {
  const source = canvas(40, 40);
  hLine(source, 10, 4, 36);
  hLine(source, 20, 4, 36);
  const output = canvas(10, 10);
  hLine(output, 2, 0, 9);
  hLine(output, 5, 0, 9);
  const alignment = createAlignment(40, 40, 10, 10);
  const report = analyzeConnectivity(source, output, alignment, { visibilityFloor: 0.25 });
  assert.equal(report.summary.breakCount, 0);
  assert.equal(report.summary.mergeCount, 0);
});

test('a stroke that vanishes entirely is reported as lost, not as a break', () => {
  const source = canvas(40, 40);
  hLine(source, 20, 4, 36);
  const output = canvas(10, 10); // empty
  const alignment = createAlignment(40, 40, 10, 10);
  const report = analyzeConnectivity(source, output, alignment, { visibilityFloor: 0.25 });
  assert.equal(report.summary.breakCount, 0);
  assert.equal(report.summary.lostCount, 1);
  assert.equal(report.lost[0].sourcePixels > 0, true);
});

test('faint output valleys are treated as gaps at the visibility floor', () => {
  const source = canvas(40, 40);
  hLine(source, 20, 4, 36);
  const output = canvas(10, 10);
  hLine(output, 5, 0, 3);
  hLine(output, 5, 5, 9);
  put(output, 4, 5, 0.1); // 10% alpha bridge
  const alignment = createAlignment(40, 40, 10, 10);
  const strict = analyzeConnectivity(source, output, alignment, { visibilityFloor: 0.25 });
  const lenient = analyzeConnectivity(source, output, alignment, { visibilityFloor: 0.05 });
  assert.equal(strict.summary.breakCount, 1);
  assert.equal(lenient.summary.breakCount, 0);
});

test('merges are informational and never counted as breaks', () => {
  const source = canvas(40, 40);
  hLine(source, 16, 4, 36);
  hLine(source, 21, 4, 36); // 4 empty rows between them in the source
  const output = canvas(10, 10);
  hLine(output, 4, 0, 9);
  hLine(output, 5, 0, 9); // the two source rows land adjacent and touch
  const alignment = createAlignment(40, 40, 10, 10);
  const report = analyzeConnectivity(source, output, alignment, { visibilityFloor: 0.25 });
  assert.equal(report.summary.breakCount, 0);
  assert.equal(report.summary.mergeCount, 1);
});

test('rejects an out-of-range visibility floor', () => {
  const image = canvas(4, 4);
  const alignment = createAlignment(4, 4, 2, 2);
  assert.throws(() => analyzeConnectivity(image, image, alignment, { visibilityFloor: 0 }), /visibilityFloor/);
  assert.throws(() => analyzeConnectivity(image, image, alignment, { visibilityFloor: 2 }), /visibilityFloor/);
});

test('annotating a lost stroke without an output box does not throw', () => {
  const image = { width: 8, height: 8, data: new Uint8Array(8 * 8 * 4) };
  const annotated = annotateReport(image, {
    breaks: [],
    lost: [{ kind: 'lost', source: { x: 0, y: 0, width: 4, height: 4 } }],
  });
  assert.equal(annotated.width, 8);
  // No locatable point means nothing to draw, but the call must be safe.
  assert.deepEqual(Buffer.from(annotated.data), Buffer.from(image.data));

  const drawable = annotateReport(image, {
    breaks: [],
    lost: [{ kind: 'lost', source: { x: 1, y: 1, width: 4, height: 4 }, outputPoint: { x: 2, y: 2 } }],
  });
  assert.notDeepEqual(Buffer.from(drawable.data), Buffer.from(image.data), 'marker should be drawn');
});

test('the annotated copy never mutates the input image', () => {
  const image = { width: 8, height: 8, data: new Uint8Array(8 * 8 * 4) };
  const before = Buffer.from(image.data);
  annotateReport(image, { breaks: [{ outputPoint: { x: 4, y: 4 } }], lost: [] });
  assert.deepEqual(Buffer.from(image.data), before);
});
