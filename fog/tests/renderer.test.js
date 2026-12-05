import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { OrbitCamera } from '../src/camera.js';
import { createScene } from '../src/scene.js';
import { uniformDensities, DensityGrid } from '../src/density-grid.js';
import { probePixel, renderScene } from '../src/renderer.js';

function uniformScene(density = 0.5, depth = 8) {
  const dimensions = [4, 4, 8];
  const grid = new DensityGrid({
    name: 'fog',
    origin: [-4, -2, -4],
    size: [8, 4, depth],
    dimensions,
    densities: uniformDensities(dimensions, density),
    color: [0.8, 0.8, 0.85],
  });
  return createScene({ grids: [grid], solids: [] });
}

function recordingContext(width, height) {
  return {
    width,
    height,
    putImageData(imageData) {
      this.lastImageData = imageData;
    },
  };
}

// Node has no global ImageData; the renderer only touches width/height/data.
function makeImageData(width, height) {
  if (typeof globalThis.ImageData === 'function') {
    return new globalThis.ImageData(width, height);
  }
  return {
    width,
    height,
    data: new Uint8ClampedArray(width * height * 4),
  };
}

describe('OrbitCamera', () => {
  it('builds a normalized ray through the screen center toward the target', () => {
    const camera = new OrbitCamera({
      position: [0, 0, 8],
      target: [0, 0, 0],
      fovDegrees: 60,
      aspect: 1,
    });
    const { origin, dir } = camera.rayAt(0, 0);
    assert.deepEqual(origin, [0, 0, 8]);
    assert.ok(Math.abs(dir[2] + 1) < 1e-12);
    assert.ok(Math.abs(dir[0]) < 1e-12);
    assert.ok(Math.abs(dir[1]) < 1e-12);
  });

  it('moves the eye position under yaw and pitch while keeping distance', () => {
    const camera = new OrbitCamera({
      position: [0, 0, 8],
      target: [0, 0, 0],
    });
    const before = camera.position;
    camera.rotate(Math.PI / 2, 0.3);
    const after = camera.position;
    const distanceBefore = Math.hypot(...before);
    const distanceAfter = Math.hypot(...after);
    assert.ok(Math.abs(distanceAfter - distanceBefore) < 1e-12);
    assert.ok(after[0] > 7);
    assert.ok(after[1] > 2);
  });

  it('dollies toward and away from the target', () => {
    const camera = new OrbitCamera({ position: [0, 0, 8], target: [0, 0, 0] });
    camera.dolly(0.5);
    assert.ok(Math.abs(camera.distance - 4) < 1e-12);
    camera.dolly(3);
    assert.ok(Math.abs(camera.distance - 12) < 1e-12);
  });

  it('restores a saved view through toJSON/setView', () => {
    const camera = new OrbitCamera({ position: [3, 2, 7], target: [0, 1, 0] });
    const saved = camera.toJSON();
    const restored = new OrbitCamera({
      position: saved.position,
      target: saved.target,
      fovDegrees: saved.fovDegrees,
      aspect: saved.aspect,
    });
    const a = camera.rayAt(0.4, -0.3);
    const b = restored.rayAt(0.4, -0.3);
    assert.deepEqual(a.dir, b.dir);
    assert.deepEqual(a.origin, b.origin);
  });
});

describe('renderer', () => {
  it('writes one RGBA value per pixel and keeps empty pixels transparent', () => {
    const width = 8;
    const height = 6;
    const camera = new OrbitCamera({
      position: [0, 0, 8],
      target: [0, 0, 0],
      aspect: width / height,
    });
    const imageData = makeImageData(width, height);
    const context = recordingContext(width, height);
    renderScene(context, imageData, camera, createScene(), {
      stepSize: 0.2,
      extinction: 1,
    });
    assert.equal(context.lastImageData.data.length, width * height * 4);
    // Corner rays miss the centered fog box, so their alpha is zero.
    const cornerOffset = ((height - 1) * width) * 4;
    assert.equal(imageData.data[cornerOffset + 3], 0);
  });

  it('matches the probe ray for the same pixel and options', () => {
    const width = 12;
    const height = 10;
    const camera = new OrbitCamera({
      position: [0, 0, 8],
      target: [0, 0, 0],
      aspect: width / height,
    });
    const scene = uniformScene();
    const options = { stepSize: 0.25, extinction: 1.1, maxDistance: 60 };
    const imageData = makeImageData(width, height);
    renderScene(recordingContext(width, height), imageData, camera, scene, options);
    const probe = probePixel(6, 5, width, height, camera, scene, options);
    const offset = (5 * width + 6) * 4;
    assert.ok(Math.abs(imageData.data[offset] / 255 - probe.color[0]) <= 1);
    assert.ok(Math.abs(imageData.data[offset + 3] / 255 - probe.alpha) <= 1);
    assert.ok(probe.totalFogLength > 0);
  });

  it('gives the same center-pixel transmittance at two step sizes', () => {
    const width = 10;
    const height = 10;
    const camera = new OrbitCamera({
      position: [0, 0, 8],
      target: [0, 0, 0],
      aspect: 1,
    });
    const scene = uniformScene();
    const coarse = probePixel(5, 5, width, height, camera, scene,
      { stepSize: 0.5, extinction: 1, maxDistance: 60 });
    const fine = probePixel(5, 5, width, height, camera, scene,
      { stepSize: 0.125, extinction: 1, maxDistance: 60 });
    assert.ok(Math.abs(coarse.transmittance - fine.transmittance) < 1e-9);
    assert.ok(Math.abs(coarse.totalFogLength - fine.totalFogLength) < 1e-6);
  });
});
