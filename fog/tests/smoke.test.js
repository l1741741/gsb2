import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { OrbitCamera } from '../src/camera.js';
import { renderScene } from '../src/renderer.js';
import {
  BUILTIN_SAMPLES,
  CAMERA_PRESETS,
  createScene,
  sampleOverlapColumn,
  sceneFromJSON,
} from '../src/scene.js';

const here = dirname(fileURLToPath(import.meta.url));

const WIDTH = 48;
const HEIGHT = 36;

function makeImageData(width, height) {
  if (typeof globalThis.ImageData === 'function') {
    return new globalThis.ImageData(width, height);
  }
  return { width, height, data: new Uint8ClampedArray(width * height * 4) };
}

const context = { putImageData() {} };

function renderFrame(scene, options) {
  const camera = new OrbitCamera({
    position: CAMERA_PRESETS.outside.position,
    target: CAMERA_PRESETS.outside.target,
    aspect: WIDTH / HEIGHT,
  });
  const imageData = makeImageData(WIDTH, HEIGHT);
  renderScene(context, imageData, camera, scene, options);
  return imageData;
}

const baseOptions = { extinction: 1.2, maxDistance: 120 };

describe('full-frame smoke render of every built-in sample', () => {
  for (const sample of BUILTIN_SAMPLES) {
    it(`renders ${sample.key} with transparent and opaque pixels`, () => {
      const frame = renderFrame(sample.build(), { ...baseOptions, stepSize: 0.25 });
      const alphas = frame.data.filter((_, i) => i % 4 === 3);
      assert.ok(alphas.some((a) => a === 0), 'expected fully transparent pixels');
      assert.ok(alphas.some((a) => a === 255), 'expected opaque solid pixels');
      assert.ok(alphas.some((a) => a > 0 && a < 255), 'expected partial fog pixels');
    });
  }
});

describe('whole-image invariance requirements', () => {
  it('doubling the step count does not change the frame beyond byte rounding', () => {
    const scene = sampleOverlapColumn();
    const coarse = renderFrame(scene, { ...baseOptions, stepSize: 0.5 });
    const fine = renderFrame(scene, { ...baseOptions, stepSize: 0.125 });
    let maxDiff = 0;
    for (let i = 0; i < coarse.data.length; i += 1) {
      maxDiff = Math.max(maxDiff, Math.abs(coarse.data[i] - fine.data[i]));
    }
    // Beer-Lambert steps and boundary alignment keep frames identical apart
    // from 8-bit quantization.
    assert.ok(maxDiff <= 1, `max channel difference was ${maxDiff}`);
  });

  it('swapping the two fog grids leaves every pixel unchanged', () => {
    const scene = sampleOverlapColumn();
    const swapped = createScene({
      name: scene.name,
      grids: [...scene.grids].reverse(),
      solids: scene.solids,
    });
    const a = renderFrame(scene, { ...baseOptions, stepSize: 0.2 });
    const b = renderFrame(swapped, { ...baseOptions, stepSize: 0.2 });
    for (let i = 0; i < a.data.length; i += 1) {
      assert.equal(a.data[i], b.data[i]);
    }
  });

  it('the clip plane removes content on the cut-away side', () => {
    const scene = sampleOverlapColumn();
    const full = renderFrame(scene, { ...baseOptions, stepSize: 0.25 });
    const clipped = renderFrame(scene, {
      ...baseOptions,
      stepSize: 0.25,
      clipPlane: { axis: 2, position: 2 },
    });
    const opaqueCount = (frame) =>
      frame.data.filter((_, i) => i % 4 === 3 && frame.data[i] === 255).length;
    assert.ok(opaqueCount(clipped) < opaqueCount(full));
    // Nothing behind the plane contributes: clipped alpha never exceeds full.
    for (let i = 3; i < full.data.length; i += 4) {
      assert.ok(clipped.data[i] <= full.data[i]);
    }
  });

  it('an opaque background eliminates all transparent pixels', () => {
    const frame = renderFrame(sampleOverlapColumn(), {
      ...baseOptions,
      stepSize: 0.25,
      background: [0.05, 0.06, 0.08],
    });
    const alphas = frame.data.filter((_, i) => i % 4 === 3);
    assert.ok(alphas.every((a) => a === 255));
  });

  it('loads the importable demo JSON and renders an identical frame', async () => {
    const raw = await readFile(join(here, '..', 'demo', 'sample-scene.json'), 'utf8');
    const imported = sceneFromJSON(JSON.parse(raw));
    const frame = renderFrame(imported, { ...baseOptions, stepSize: 0.25 });
    const reference = renderFrame(sampleOverlapColumn(),
      { ...baseOptions, stepSize: 0.25 });
    // The shipped file is the serialized overlap sample; frames must match.
    for (let i = 0; i < frame.data.length; i += 1) {
      assert.equal(frame.data[i], reference.data[i]);
    }
  });
});
