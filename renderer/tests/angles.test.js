import test from 'node:test';
import assert from 'node:assert/strict';
import {
  circularDistance,
  clockwiseDistance,
  normalizeAngle,
  sampleViews,
} from '../src/angles.js';

const view = (id, angle) => ({ id, angle });

test('normalizes arbitrary angles into one clockwise turn', () => {
  assert.equal(normalizeAngle(0), 0);
  assert.equal(normalizeAngle(360), 0);
  assert.equal(normalizeAngle(-0), 0);
  assert.equal(normalizeAngle(-90), 270);
  assert.equal(normalizeAngle(725), 5);
  assert.equal(normalizeAngle(-725), 355);
  assert.equal(normalizeAngle(359.5), 359.5);
  assert.throws(() => normalizeAngle(Number.NaN), /finite/);
});

test('measures circular and clockwise distance through the seam', () => {
  assert.equal(circularDistance(355, 5), 10);
  assert.equal(circularDistance(5, 355), 10);
  assert.equal(circularDistance(180, 0), 180);
  assert.equal(clockwiseDistance(305, 10), 65);
  assert.equal(clockwiseDistance(10, 305), 295);
});

test('nearest mode picks the closest photograph and wraps the table', () => {
  const views = [view('a', 305), view('b', 10), view('c', 60), view('d', 185)];

  const nearSeam = sampleViews(views, 350, 'nearest');
  assert.deepEqual(nearSeam.layers.map((layer) => layer.view.id), ['b']);
  assert.equal(nearSeam.layers[0].weight, 1);
  assert.equal(nearSeam.distance, 20);

  const justPastSeam = sampleViews(views, 5, 'nearest');
  assert.deepEqual(justPastSeam.layers.map((layer) => layer.view.id), ['b']);
  assert.equal(justPastSeam.distance, 5);

  const opposite = sampleViews(views, 250, 'nearest');
  assert.deepEqual(opposite.layers.map((layer) => layer.view.id), ['a']);
  assert.equal(opposite.distance, 55);
});

test('nearest mode returns a single exact view with no distance', () => {
  const views = [view('a', 10), view('b', 185)];
  const sample = sampleViews(views, 190, 'nearest');
  assert.equal(sample.exact, false);
  const exact = sampleViews(views, 185, 'nearest');
  assert.deepEqual(exact.layers, [{ view: views[1], weight: 1 }]);
  assert.equal(exact.exact, true);
});

test('blend mode interpolates across the last-first seam', () => {
  const views = [view('a', 10), view('b', 72), view('c', 118), view('d', 185),
    view('e', 250), view('f', 305)];

  const at350 = sampleViews(views, 350, 'blend');
  assert.equal(at350.fromAngle, 305);
  assert.equal(at350.toAngle, 10);
  assert.equal(at350.gap, 65);
  assert.equal(at350.span, 65);
  assert.equal(at350.wideGap, false);
  const [from, to] = at350.layers;
  assert.equal(from.view.id, 'f');
  assert.equal(to.view.id, 'a');
  assert.ok(Math.abs(from.weight - (1 - 45 / 65)) < 1e-9);
  assert.ok(Math.abs(to.weight - 45 / 65) < 1e-9);
  assert.ok(Math.abs(from.weight + to.weight - 1) < 1e-9);
});

test('blend mode handles non-uniform intervals', () => {
  // Gaps: 10→72 (62°), 72→196 (124°), 196→305 (109°), 305→10 (65°).
  const views = [view('a', 10), view('b', 72), view('c', 196), view('d', 305)];

  const narrow = sampleViews(views, 41, 'blend');
  assert.equal(narrow.fromAngle, 10);
  assert.equal(narrow.toAngle, 72);
  assert.equal(narrow.gap, 62);
  assert.ok(Math.abs(narrow.progress - 31 / 62) < 1e-9);

  const wide = sampleViews(views, 258.5, 'blend');
  assert.equal(wide.fromAngle, 196);
  assert.equal(wide.toAngle, 305);
  assert.equal(wide.gap, 109);
  assert.ok(Math.abs(wide.progress - 62.5 / 109) < 1e-9);

  const midGap = sampleViews(views, 134, 'blend');
  assert.equal(midGap.fromAngle, 72);
  assert.equal(midGap.toAngle, 196);
  assert.equal(midGap.progress, 0.5);
  assert.equal(midGap.wideGap, true);

  const seam = sampleViews(views, 0, 'blend');
  assert.equal(seam.fromAngle, 305);
  assert.equal(seam.toAngle, 10);
  assert.equal(seam.gap, 65);
  assert.ok(Math.abs(seam.progress - 55 / 65) < 1e-9);
});

test('blend mode returns a lone photograph at an exact angle', () => {
  const views = [view('a', 10), view('b', 305), view('c', 60)];
  const sample = sampleViews(views, 305, 'blend');
  assert.equal(sample.layers.length, 1);
  assert.equal(sample.exact, true);
  assert.equal(sample.layers[0].view.id, 'b');
});

test('blend mode degenerates to a single view when only one is usable', () => {
  const views = [view('a', 10)];
  const sample = sampleViews(views, 100, 'blend');
  assert.equal(sample.layers.length, 1);
  assert.equal(sample.layers[0].view.id, 'a');
  assert.equal(sample.distance, 90);
});

test('blend mode flags an undersampled gap and rejects duplicate angles', () => {
  const views = [view('a', 10), view('b', 200)];
  const sample = sampleViews(views, 250, 'blend');
  assert.equal(sample.gap, 170);
  assert.equal(sample.wideGap, true);

  const duplicates = [view('a', 10), view('b', 10)];
  assert.throws(() => sampleViews(duplicates, 30, 'blend'), /duplicate angles/);

  const circularDuplicates = [view('a', -5), view('b', 355)];
  assert.throws(() => sampleViews(circularDuplicates, 30, 'blend'), /duplicate angles/);
});

test('empty tables and unknown modes are handled explicitly', () => {
  assert.deepEqual(sampleViews([], 42, 'nearest').layers, []);
  assert.deepEqual(sampleViews([], 42, 'blend').layers, []);
  assert.throws(() => sampleViews([], 42, 'closest'), /unsupported sampling mode/);
});
