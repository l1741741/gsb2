import test from 'node:test';
import assert from 'node:assert/strict';
import { makeObliqueLayers } from '../src/synthetic.js';

test('synthetic dataset is deterministic and contains layers, duplicates and noise', () => {
  const a = makeObliqueLayers();
  const b = makeObliqueLayers();
  assert.deepEqual(a.allPoints, b.allPoints);
  assert.equal(a.allPoints.length, a.meta.baseCount + a.meta.duplicateCount);
  assert.ok(a.meta.duplicateCount > 0);
  assert.ok(a.meta.noisePoints > 0);

  // Every duplicate is an exact copy (position and color) of a base point.
  for (const duplicate of a.duplicates) {
    assert.ok(a.points.some((point) =>
      point.x === duplicate.x && point.y === duplicate.y && point.z === duplicate.z
      && point.r === duplicate.r && point.g === duplicate.g && point.b === duplicate.b));
  }

  // Colors are valid 8-bit channels.
  assert.ok(a.allPoints.every((point) =>
    [point.r, point.g, point.b].every((channel) =>
      Number.isInteger(channel) && channel >= 0 && channel <= 255)));
});

test('duplicateEvery zero disables duplicates and layer counts are honored', () => {
  const dataset = makeObliqueLayers({ layerCount: 3, gridSide: 5, duplicateEvery: 0, noisePoints: 0 });
  assert.equal(dataset.duplicates.length, 0);
  assert.equal(dataset.points.length, 3 * 5 * 5);
});
