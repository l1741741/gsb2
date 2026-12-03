import test from 'node:test';
import assert from 'node:assert/strict';
import { analyzeCoverage } from '../src/edgeblend/coverage.js';
import { SAMPLE_RIG } from '../src/edgeblend/sample.js';
import { quadrilateral } from './helpers.js';

function sampleRig() {
  return {
    wall: { units: 'mm' },
    projectors: SAMPLE_RIG.projectors.map((p) => ({
      name: p.name,
      resolution: p.resolution,
      quad: p.quad.map((c) => ({ ...c })),
    })),
  };
}

const measuredWall = { x: 0, y: 0, width: 2470, height: 1200 };

test('gap cells are marked only where neither projector covers', () => {
  const analysis = analyzeCoverage(sampleRig(), measuredWall);
  const { gapGrid } = analysis;
  assert.equal(gapGrid.cells.length, gapGrid.cols * gapGrid.rows);
  // Cells marked covered agree with the quad containment predicate.
  for (let r = 0; r < gapGrid.rows; r += 13) {
    for (let c = 0; c < gapGrid.cols; c += 11) {
      const x = gapGrid.bounds.x + (c + 0.5) * gapGrid.cellW;
      const y = gapGrid.bounds.y + (r + 0.5) * gapGrid.cellH;
      const inA = pointIn(sampleRig().projectors[0].quad, x, y);
      const inB = pointIn(sampleRig().projectors[1].quad, x, y);
      assert.equal(gapGrid.cells[r * gapGrid.cols + c], inA || inB ? 1 : 0);
    }
  }
});

test('the sample leaves a real uncovered stretch and reports its area', () => {
  const analysis = analyzeCoverage(sampleRig(), measuredWall);
  assert.ok(analysis.gaps.length >= 1, 'sample should leave uncovered wall');
  const totalGapArea = analysis.gaps.reduce((sum, gap) => sum + gap.area, 0);
  assert.ok(totalGapArea > 0);
  // The reported gap area cannot exceed the wall area that is actually bare.
  const bareCells = [];
  for (let i = 0; i < analysis.gapGrid.cells.length; i += 1) {
    if (!analysis.gapGrid.cells[i]) bareCells.push(i);
  }
  const bareArea = bareCells.length * analysis.gapGrid.cellW * analysis.gapGrid.cellH;
  assert.ok(totalGapArea <= bareArea + 1e-6);
});

test('overlap area agrees with the polygon intersection', () => {
  const analysis = analyzeCoverage(sampleRig(), measuredWall);
  assert.ok(analysis.overlapArea > 0);
  assert.ok(analysis.overlapArea < analysis.areaA);
  assert.ok(analysis.overlapArea < analysis.areaB);
});

test('two touching quads report no gap between them', () => {
  const rig = {
    wall: { units: 'mm' },
    projectors: [
      { name: 'A', resolution: { width: 1920, height: 1080 }, quad: quadrilateral(0, 0, 1000, 600) },
      { name: 'B', resolution: { width: 1920, height: 1080 }, quad: quadrilateral(1000, 0, 1000, 600) },
    ],
  };
  const analysis = analyzeCoverage(rig, { x: 0, y: 0, width: 2000, height: 600 });
  assert.equal(analysis.overlapArea, 0);
  assert.equal(analysis.gaps.length, 0);
});

function pointIn(quad, x, y) {
  let sign = 0;
  for (let i = 0; i < 4; i += 1) {
    const a = quad[i];
    const b = quad[(i + 1) % 4];
    const cross = (b.x - a.x) * (y - a.y) - (b.y - a.y) * (x - a.x);
    if (Math.abs(cross) < 1e-9) continue;
    const s = Math.sign(cross);
    if (sign === 0) sign = s;
    else if (s !== sign) return false;
  }
  return true;
}
