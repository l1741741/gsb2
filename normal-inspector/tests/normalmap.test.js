import test from 'node:test';
import assert from 'node:assert/strict';
import { parseOBJ } from '../src/obj.js';
import { computeTangentFrames } from '../src/tangents.js';
import {
  createFlatNormalMap,
  heightToNormalMap,
  ridgeHeightField,
  sampleNormalMap,
} from '../src/normalmap.js';
import { lambert, lightDirection, perturbNormal } from '../src/shading.js';
import { mirroredStripOBJ } from '../src/sample-mesh.js';
import * as v from '../src/vec3.js';

const STRIP = mirroredStripOBJ();
const RIDGES = heightToNormalMap(128, ridgeHeightField(), 2.5);
const FLAT = createFlatNormalMap(64);
const LIGHT = lightDirection(40, 55);

function stripFrames() {
  const mesh = parseOBJ(STRIP);
  return { mesh, ...computeTangentFrames(mesh) };
}

// Frames of the two faces adjacent to the mirror seam (x = 0), one per side.
function seamFrames() {
  const { mesh, cornerFrames } = stripFrames();
  const seamFaces = mesh.faces
    .map((face, fi) => ({ face, fi }))
    .filter(({ face }) => face.corners.some((c) => {
      const p = mesh.positions[c.p];
      return Math.abs(p[0]) < 1e-9;
    }));
  const left = seamFaces.find(({ face }) => face.corners.some((c) => mesh.positions[c.p][0] < 0));
  const right = seamFaces.find(({ face }) => face.corners.every((c) => mesh.positions[c.p][0] >= 0));
  return { mesh, left: cornerFrames[left.fi], right: cornerFrames[right.fi] };
}

test('flat map samples to ~(0,0,1) and is effectively immune to the green toggle', () => {
  // 8-bit (128,128,255) decodes to ~(0.004, 0.004, 0.992): no 8-bit value is
  // exactly 0.5, so assertions use a tolerance one step above the quanta.
  for (const [u, vv] of [[0.1, 0.2], [0.5, 0.5], [0.9, 0.7]]) {
    const a = sampleNormalMap(FLAT, u, vv, { flipGreen: false });
    const b = sampleNormalMap(FLAT, u, vv, { flipGreen: true });
    assert.ok(v.almostEqual(a, [0, 0, 1], 1e-2));
    assert.ok(v.almostEqual(a, b, 1e-2));
    assert.ok(Math.abs(lambert(a, LIGHT) - lambert(b, LIGHT)) < 1e-2);
  }
});

test('flat map shading matches plain vertex normals across the seam', () => {
  const { left, right } = seamFrames();
  for (const frames of [left, right]) {
    for (const frame of frames) {
      const viaMap = perturbNormal(frame, sampleNormalMap(FLAT, 0.9, 0.5));
      assert.ok(v.almostEqual(viaMap, frame.N, 1.5e-2));
      assert.ok(Math.abs(lambert(viaMap, LIGHT) - lambert(frame.N, LIGHT)) < 1.5e-2);
    }
  }
});

test('mirrored side carries opposite handedness but matching world bitangent', () => {
  const { left, right } = seamFrames();
  const lw = left.map((f) => f.w);
  const rw = right.map((f) => f.w);
  assert.ok(lw.every((w) => w === 1));
  assert.ok(rw.every((w) => w === -1));
  // Both halves are the same flat sheet: world bitangent must agree.
  assert.ok(v.almostEqual(left[0].B, right[0].B, 1e-6));
  assert.ok(v.dot(left[0].T, right[0].T) < -0.99); // tangents oppose
});

test('sample distinguishes mirrored-bitangent error from green-channel error', () => {
  const { left, right } = seamFrames();
  const u = 0.8;
  const vv = 0.5;

  const shade = (frame, flipGreen, forceW) => {
    const ts = sampleNormalMap(RIDGES, u, vv, { flipGreen });
    const frameW = forceW ? { ...frame, B: v.scale(frame.B, frame.w) } : frame;
    return lambert(perturbNormal(frameW, ts), LIGHT);
  };

  // Mirrored-bitangent error (w forced to +1): changes ONLY the mirrored side.
  const leftCorrect = shade(left[0], false, false);
  const leftForced = shade(left[0], false, true);
  const rightCorrect = shade(right[0], false, false);
  const rightForced = shade(right[0], false, true);
  assert.ok(Math.abs(leftCorrect - leftForced) < 1e-9, 'left side unaffected');
  assert.ok(Math.abs(rightCorrect - rightForced) > 1e-3, 'right side changes');

  // Green-channel error: changes BOTH sides under identical lighting.
  assert.ok(Math.abs(shade(left[0], false, false) - shade(left[0], true, false)) > 1e-3);
  assert.ok(Math.abs(shade(right[0], false, false) - shade(right[0], true, false)) > 1e-3);
});

test('ridge map has slanted, non-trivial normals', () => {
  const samples = [
    sampleNormalMap(RIDGES, 0.13, 0.5),
    sampleNormalMap(RIDGES, 0.38, 0.5),
    sampleNormalMap(RIDGES, 0.63, 0.5),
    sampleNormalMap(RIDGES, 0.88, 0.5),
  ];
  assert.ok(samples.some((s) => Math.abs(s[0]) > 0.1 || Math.abs(s[1]) > 0.1));
});
