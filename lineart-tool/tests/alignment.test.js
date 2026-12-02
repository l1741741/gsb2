import test from 'node:test';
import assert from 'node:assert/strict';
import { createAlignment } from '../src/alignment.js';

test('maps source pixel centres into the output grid and back', () => {
  const align = createAlignment(451, 299, 113, 75);
  // Centre of the first source pixel maps to the first output bin.
  assert.deepEqual(align.mapPixel(0, 0), { x: 0, y: 0 });
  // Centre of the last source pixel maps to the last output bin.
  assert.deepEqual(align.mapPixel(450, 298), { x: 112, y: 74 });
  // Every mapping is inside the output bounds.
  for (const [x, y] of [[0, 0], [225, 149], [450, 298], [10, 290]]) {
    const point = align.mapPixel(x, y);
    assert.ok(point.x >= 0 && point.x < 113 && point.y >= 0 && point.y < 75);
  }
});

test('inverse of an output bin centre lands inside that bin footprint', () => {
  const align = createAlignment(451, 299, 113, 75);
  for (let oy = 0; oy < 75; oy += 7) {
    for (let ox = 0; ox < 113; ox += 11) {
      const point = align.inversePoint(ox, oy);
      const back = align.mapPixel(Math.round(point.x), Math.round(point.y));
      assert.equal(back.x, ox);
      assert.equal(back.y, oy);
    }
  }
});

test('scale is exact and non-square targets are reported as such', () => {
  const align = createAlignment(400, 260, 100, 65);
  assert.equal(align.scaleX, 0.25);
  assert.equal(align.scaleY, 0.25);
  assert.ok(align.describe().scale.uniform);
  const squashed = createAlignment(400, 260, 100, 78);
  assert.equal(squashed.scaleY, 0.3);
  assert.ok(!squashed.describe().scale.uniform);
});

test('alignment description is JSON-serialisable and stores plain numbers', () => {
  const description = createAlignment(203, 151, 51, 38).describe();
  const round = JSON.parse(JSON.stringify(description));
  assert.equal(round.source.width, 203);
  assert.equal(round.output.height, 38);
  assert.equal(round.forward.mode, 'source-pixel-centre-to-output-bin');
  assert.equal(round.landmarks.length, 4);
  for (const landmark of round.landmarks) {
    for (const key of ['source', 'output']) {
      if (!landmark[key]) continue;
      for (const value of Object.values(landmark[key])) assert.equal(typeof value, 'number');
    }
  }
});

test('rejects non-positive dimensions', () => {
  assert.throws(() => createAlignment(0, 10, 5, 5), /positive/);
  assert.throws(() => createAlignment(10, 10, 0, 5), /positive/);
});

test('maps a source rectangle to the smallest covering output box', () => {
  const align = createAlignment(100, 100, 25, 25);
  const box = align.outputBoundsForSourceRect(0, 0, 40, 40);
  assert.equal(box.x, 0);
  assert.equal(box.y, 0);
  assert.equal(box.width, 10);
  assert.equal(box.height, 10);
  const clipped = align.outputBoundsForSourceRect(-10, -10, 30, 30);
  assert.equal(clipped.x, 0);
  assert.equal(clipped.y, 0);
});
