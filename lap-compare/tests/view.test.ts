import test from 'node:test';
import assert from 'node:assert/strict';

import { chooseScaleBar, fitCamera, nearestOnPolyline, screenToWorld, worldToScreen, zoomAt } from '../src/view.js';

test('camera fits a track into the canvas and round-trips coordinates', () => {
  const bounds = { minX: -100, minY: -200, maxX: 300, maxY: 50 };
  const camera = fitCamera(bounds, 800, 600);
  const centre = { x: (bounds.minX + bounds.maxX) / 2, y: (bounds.minY + bounds.maxY) / 2 };
  const screen = worldToScreen(camera, centre);
  assert.ok(Math.abs(screen.x - 400) < 1e-6);
  assert.ok(Math.abs(screen.y - 300) < 1e-6);
  const back = screenToWorld(camera, screen.x, screen.y);
  assert.ok(Math.abs(back.x - centre.x) < 1e-6);
  assert.ok(Math.abs(back.y - centre.y) < 1e-6);
  // Track coordinates are y-up, canvas is y-down.
  assert.ok(worldToScreen(camera, { x: 0, y: bounds.maxY }).y < worldToScreen(camera, { x: 0, y: bounds.minY }).y);
});

test('zooming keeps the point under the cursor fixed', () => {
  const camera = fitCamera({ minX: 0, minY: 0, maxX: 100, maxY: 100 }, 500, 500);
  const before = screenToWorld(camera, 250, 250);
  const zoomed = zoomAt(camera, 250, 250, 2);
  const after = screenToWorld(zoomed, 250, 250);
  assert.ok(Math.abs(before.x - after.x) < 1e-6);
  assert.ok(Math.abs(before.y - after.y) < 1e-6);
  assert.ok(Math.abs(zoomed.scale - camera.scale * 2) < 1e-6);
});

test('scale bar uses 1-2-5 lengths close to the requested pixel target', () => {
  for (const scale of [0.05, 0.2, 1, 3, 12]) {
    const bar = chooseScaleBar(scale, 100);
    assert.ok(bar.pixels >= 40 && bar.pixels <= 250, `${scale} -> ${bar.pixels}px`);
    assert.ok([1, 2, 5, 10, 20, 50].some((digit) => Math.abs(bar.world % digit) < 1e-9 || (bar.world / digit >= 1 && Math.abs(Math.log10(bar.world / digit)) < 1e-9)));
  }
});

test('hover finds the nearest centre-line point within a pixel radius', () => {
  const points = [{ x: 0, y: 0 }, { x: 100, y: 0 }, { x: 100, y: 100 }];
  assert.ok(nearestOnPolyline(points, 40, 3, 10) !== null);
  assert.equal(nearestOnPolyline(points, 40, 30, 10), null);
  assert.equal(nearestOnPolyline(points, 40, 3, 10)!.index, 0);
});
