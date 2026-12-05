import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DensityGrid, emptyDensities, uniformDensities } from '../src/density-grid.js';

const dims = [4, 4, 4];

function grid(densities, overrides = {}) {
  return new DensityGrid({
    name: 'g',
    origin: [0, 0, 0],
    size: [4, 4, 4],
    dimensions: dims,
    densities,
    color: [0.5, 0.5, 0.5],
    ...overrides,
  });
}

describe('DensityGrid', () => {
  it('treats every cell of an empty grid as fully transparent', () => {
    const g = grid(emptyDensities(dims));
    assert.equal(g.sampleWorld([0.5, 0.5, 0.5]), 0);
    assert.equal(g.sampleWorld([2.1, 1.3, 3.2]), 0);
  });

  it('returns zero density outside the grid box', () => {
    const g = grid(uniformDensities(dims, 0.7));
    assert.equal(g.sampleWorld([-0.01, 1, 1]), 0);
    assert.equal(g.sampleWorld([4.01, 1, 1]), 0);
    assert.equal(g.sampleWorld([1, 5, 1]), 0);
  });

  it('keeps a uniform grid constant at interior points', () => {
    const g = grid(uniformDensities(dims, 0.63));
    // Densities are stored as Float32, so tolerance matches float32 precision.
    for (const point of [[0.5, 0.5, 0.5], [1.5, 2.5, 3.5], [2.2, 1.7, 0.9]]) {
      assert.ok(Math.abs(g.sampleWorld(point) - 0.63) < 1e-6);
    }
  });

  it('interpolates trilinearly between cell values', () => {
    const densities = uniformDensities(dims, 0);
    // First voxel center (0.5, 0.5, 0.5) is 1.
    densities[0] = 1;
    const g = grid(densities);
    const atCenter = g.sampleWorld([0.5, 0.5, 0.5]);
    assert.ok(Math.abs(atCenter - 1) < 1e-6);
    const halfway = g.sampleWorld([1.0, 0.5, 0.5]);
    assert.ok(Math.abs(halfway - 0.5) < 1e-6);
    // World 1.0 sits halfway between voxel centers 0.5 and 1.5 on every axis.
    const corner = g.sampleWorld([1.0, 1.0, 1.0]);
    assert.ok(Math.abs(corner - 0.125) < 1e-6);
  });

  it('rejects malformed construction input', () => {
    assert.throws(() => grid([0, 1]), /densities/);
    assert.throws(() => grid(uniformDensities(dims, 0.5), { color: [2, 0, 0] }),
      /between 0 and 1/);
    assert.throws(() => grid(uniformDensities(dims, 0.5), { size: [1, 0, 1] }),
      /positive/);
  });

  it('clamps negative densities to zero', () => {
    const g = grid(uniformDensities(dims, -0.4));
    assert.equal(g.sampleWorld([1, 1, 1]), 0);
  });

  it('round-trips through JSON', () => {
    const g = grid(uniformDensities(dims, 0.4), { name: 'roundtrip' });
    const copy = DensityGrid.fromJSON(g.toJSON());
    assert.equal(copy.name, 'roundtrip');
    assert.ok(Math.abs(copy.sampleWorld([1.2, 2.3, 3.1]) - 0.4) < 1e-6);
  });
});
