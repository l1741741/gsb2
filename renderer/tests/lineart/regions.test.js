import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildRegionMask,
  containsPoint,
  parseRegions,
  summarizeRegions,
} from '../../tools/lineart/regions.js';

const CROP = { x: 10, y: 20, width: 40, height: 30 };

test('regions default to source-pixel coordinates and reject other spaces', () => {
  const config = parseRegions({ regions: [{ type: 'protect', shape: 'rect', x: 0, y: 0, width: 4, height: 4 }] });
  assert.equal(config.length, 1);
  assert.throws(() => parseRegions({ coordinateSpace: 'output', regions: [] }), /source/);
});

test('rect, ellipse and polygon hit tests agree with their definitions', () => {
  const regions = parseRegions({
    regions: [
      { id: 'r', type: 'protect', shape: 'rect', x: 2, y: 3, width: 4, height: 5 },
      { id: 'e', type: 'protect', shape: 'ellipse', cx: 10, cy: 10, rx: 4, ry: 2 },
      { id: 'p', type: 'ignore', shape: 'polygon', points: [[0, 0], [10, 0], [0, 10]] },
    ],
  });
  const [rect, ellipse, polygon] = regions;
  assert.equal(containsPoint(rect, 4.5, 5.5), true);
  assert.equal(containsPoint(rect, 1.5, 5.5), false);
  assert.equal(containsPoint(ellipse, 10, 10), true);
  assert.equal(containsPoint(ellipse, 14.5, 10), false);
  assert.equal(containsPoint(polygon, 2, 2), true);
  assert.equal(containsPoint(polygon, 9, 9), false);
});

test('region masks are built in crop-local coordinates from source bounds', () => {
  const regions = parseRegions({
    regions: [{ id: 'protect-1', type: 'protect', shape: 'rect', x: 15, y: 25, width: 10, height: 5 }],
  });
  const mask = buildRegionMask(regions, 'protect', CROP, CROP.width, CROP.height);
  assert.ok(mask);
  // Source (15,25) is crop-local (5,5); a 10x5 rect covers crop x 5..15, y 5..10.
  assert.equal(mask[5 * CROP.width + 5], 1);
  assert.equal(mask[9 * CROP.width + 14], 1);
  assert.equal(mask[10 * CROP.width + 5], 0, 'row below the rect must be clear');
  assert.equal(mask[5 * CROP.width + 4], 0, 'column left of the rect must be clear');
  // Fully outside the crop yields no mask at all.
  const outside = buildRegionMask(
    parseRegions({ regions: [{ type: 'protect', shape: 'rect', x: 0, y: 0, width: 2, height: 2 }] }),
    'protect', CROP, CROP.width, CROP.height,
  );
  assert.equal(outside, null);
});

test('region summaries carry bounds, geometry and the source coordinate space', () => {
  const regions = parseRegions({
    regions: [{ id: 'shadow', type: 'ignore', shape: 'ellipse', cx: 30, cy: 40, rx: 5, ry: 3, note: 'deliberate gap' }],
  });
  const summary = summarizeRegions(regions);
  assert.equal(summary[0].id, 'shadow');
  assert.equal(summary[0].type, 'ignore');
  assert.equal(summary[0].note, 'deliberate gap');
  assert.deepEqual(summary[0].bounds, { minX: 25, minY: 37, maxX: 35, maxY: 43 });
});

test('invalid region definitions are rejected with a useful message', () => {
  assert.throws(() => parseRegions({ regions: [{ type: 'keep', shape: 'rect', x: 0, y: 0, width: 1, height: 1 }] }),
    /type must be protect or ignore/);
  assert.throws(() => parseRegions({ regions: [{ type: 'protect', shape: 'rect', x: 0, y: 0, width: 0, height: 1 }] }),
    /positive size/);
  assert.throws(() => parseRegions({ regions: [{ type: 'protect', shape: 'polygon', points: [[0, 0], [1, 1]] }] }),
    /at least three/);
  assert.throws(() => parseRegions({ regions: [{ type: 'protect', shape: 'circle', cx: 0, cy: 0, r: 1 }] }),
    /rect, ellipse or polygon/);
});
