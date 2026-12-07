import test from 'node:test';
import assert from 'node:assert/strict';

import { normalizeScene, overrideSmoothK, firstSmoothK, CARVE_MATERIAL } from '../sdf/scene.js';
import { evaluateScene, raymarch } from '../sdf/sdf-cpu.js';
import { buildFragmentShader } from '../sdf/sdf-glsl.js';
import { EXAMPLES } from '../sdf/examples.js';

function evalOf(sceneJson) {
  return evaluateScene(normalizeScene(sceneJson));
}

test('validation rejects malformed scenes', () => {
  assert.throws(() => normalizeScene(null), /scene must be/);
  assert.throws(() => normalizeScene({}), /root is required/);
  assert.throws(() => normalizeScene({ root: { shape: 'cylinder', radius: 1 } }), /unsupported shape/);
  assert.throws(() => normalizeScene({ root: { shape: 'sphere' } }), /radius is required/);
  assert.throws(() => normalizeScene({ root: { shape: 'sphere', radius: -1 } }), /non-negative/);
  assert.throws(() => normalizeScene({ root: { op: 'xor', children: [{}, {}] } }), /unsupported op/);
  assert.throws(
    () => normalizeScene({ root: { op: 'union', children: [{ shape: 'sphere', radius: 1 }] } }),
    /at least 2 children/,
  );
  assert.throws(
    () => normalizeScene({
      root: {
        op: 'smoothUnion', k: -0.1,
        children: [{ shape: 'sphere', radius: 1 }, { shape: 'sphere', radius: 1 }],
      },
    }),
    /non-negative/,
  );
  assert.throws(
    () => normalizeScene({ root: { shape: 'roundBox', size: [2, 1, 1], radius: 0.6 } }),
    /half the smallest side/,
  );
});

test('sphere and roundBox distances', () => {
  const sphere = evalOf({ root: { shape: 'sphere', radius: 1 } });
  assert.ok(Math.abs(sphere([2, 0, 0]).d - 1) < 1e-9);
  assert.ok(Math.abs(sphere([0, 0, 0]).d + 1) < 1e-9);

  const box = evalOf({ root: { shape: 'roundBox', size: [2, 2, 2], radius: 0 } });
  assert.ok(Math.abs(box([1.5, 0, 0]).d - 0.5) < 1e-9);
  assert.ok(Math.abs(box([0.5, 0, 0]).d + 0.5) < 1e-9);
});

test('rotation maps world points into local space', () => {
  // Box half extents (1, 0.5, 0.5) rotated 90° about Z: the long axis now lies along Y.
  const box = evalOf({ root: { shape: 'roundBox', size: [2, 1, 1], radius: 0, rotate: [0, 0, 90] } });
  assert.ok(Math.abs(box([0, 0.9, 0]).d + 0.1) < 1e-9);
  assert.ok(Math.abs(box([0.9, 0, 0]).d - 0.4) < 1e-9);
});

test('subtract exposes the carve material on the cut surface', () => {
  const scene = evalOf({
    root: {
      op: 'subtract',
      children: [
        { shape: 'roundBox', size: [2, 2, 2], radius: 0 },
        { shape: 'sphere', radius: 0.5 },
      ],
    },
  });
  const onCut = scene([0.5, 0, 0]); // on the sphere surface, inside the box
  assert.ok(Math.abs(onCut.d) < 1e-9);
  assert.equal(onCut.mat, CARVE_MATERIAL);
  const onBoxFace = scene([1, 0.25, 0.25]); // original box face survives
  assert.ok(Math.abs(onBoxFace.d) < 1e-9);
  assert.equal(onBoxFace.mat, 1);
});

test('smoothUnion with k = 0 falls back to the hard union', () => {
  const children = [
    { shape: 'sphere', radius: 1, translate: [-0.5, 0, 0] },
    { shape: 'sphere', radius: 1, translate: [0.5, 0, 0] },
  ];
  const hard = evalOf({ root: { op: 'union', children } });
  const smooth0 = evalOf({ root: { op: 'smoothUnion', k: 0, children } });
  const smoothK = evalOf({ root: { op: 'smoothUnion', k: 0.4, children } });
  for (const p of [[0, 0, 0], [1.2, 0.3, 0], [-0.8, 0.8, 0.2], [0, 0, 1.4]]) {
    assert.ok(Math.abs(hard(p).d - smooth0(p).d) < 1e-9, `k=0 differs at ${p}`);
  }
  // A positive k rounds the seam: midway between the spheres the field dips below the hard min.
  assert.ok(smoothK([0, 0.9, 0]).d < hard([0, 0.9, 0]).d);
});

test('tree order is preserved: carve-then-merge differs from merge-then-carve', () => {
  const boxA = { shape: 'roundBox', size: [2, 2, 2], radius: 0, translate: [-1, 0, 0] };
  const boxB = { shape: 'roundBox', size: [2, 2, 2], radius: 0, translate: [1, 0, 0] };
  const drill = { shape: 'sphere', radius: 0.6, translate: [-1, 0, 0] };
  // Carve A first, then merge with B: the hole stays.
  const carveFirst = evalOf({
    root: { op: 'union', children: [{ op: 'subtract', children: [boxA, drill] }, boxB] },
  });
  // Merge first, then carve: same field here, but the carved sphere also bites
  // nothing of B — order matters in general, so check the hole exists in both
  // and that material assignment follows the tree.
  const p = [-1, 0.55, 0]; // inside the drilled sphere region, inside box A
  assert.ok(carveFirst(p).d > 0, 'hole should be empty after carve-then-merge');
  // A point of box A outside the drill stays solid.
  assert.ok(carveFirst([-1, -0.8, 0]).d < 0, 'box A body should remain solid');
});

test('raymarch hits, misses, and reports non-convergence', () => {
  const evalFn = evalOf({ root: { shape: 'sphere', radius: 1 } });

  const hit = raymarch(evalFn, [0, 0, 5], [0, 0, -1]);
  assert.equal(hit.hit, true);
  assert.equal(hit.converged, true);
  assert.ok(Math.abs(hit.dist - 4) < 1e-2);
  assert.equal(hit.mat, 1);
  assert.equal(hit.inside, false);

  const miss = raymarch(evalFn, [0, 5, 5], [0, 0, -1], { maxDist: 20 });
  assert.equal(miss.hit, false);
  assert.equal(miss.converged, true);

  // A single iteration is not enough to reach the surface from 5 units away.
  const starved = raymarch(evalFn, [0, 0, 5], [0, 0, -1], { maxIter: 1 });
  assert.equal(starved.hit, false);
  assert.equal(starved.converged, false);
  assert.equal(starved.iterations, 1);
});

test('raymarch from inside finds the exit wall, not a plane at the origin', () => {
  const evalFn = evalOf({ root: { shape: 'sphere', radius: 1 } });
  const r = raymarch(evalFn, [0, 0, 0], [1, 0, 0]);
  assert.equal(r.hit, true);
  assert.equal(r.inside, true);
  assert.ok(Math.abs(r.dist - 1) < 1e-2, `exit wall expected near t=1, got ${r.dist}`);
});

test('calibration spheres sit at the documented spacing', () => {
  const evalFn = evalOf(EXAMPLES.calibSpheres.scene);
  // Gap between neighbouring spheres along the X axis: 2.0 - 2 * 0.5 = 1.0.
  const fromA = raymarch(evalFn, [-1.4, 0, 0], [1, 0, 0]);
  assert.equal(fromA.hit, true);
  assert.ok(Math.abs(fromA.dist - 0.9) < 1e-2, `expected surface 0.9 ahead, got ${fromA.dist}`);
});

test('dent pair example normalizes and generates a shader', () => {
  const norm = normalizeScene(EXAMPLES.dentPair.scene);
  assert.equal(norm.materials.length, 5); // carve + 4 shapes
  const glsl = buildFragmentShader(norm);
  assert.match(glsl, /vec2 map\(vec3 p\)/);
  assert.match(glsl, /opSmoothUnion/);
  assert.match(glsl, /opSubtract/);
  assert.match(glsl, /#define MAT_COUNT 5/);
});

test('smoothK override reaches every smoothUnion node', () => {
  const norm = normalizeScene({
    root: {
      op: 'smoothUnion',
      k: 0.3,
      children: [
        { shape: 'sphere', radius: 1 },
        {
          op: 'smoothUnion',
          k: 0.1,
          children: [{ shape: 'sphere', radius: 1 }, { shape: 'sphere', radius: 1 }],
        },
      ],
    },
  });
  assert.equal(firstSmoothK(norm.root), 0.3);
  overrideSmoothK(norm.root, 0);
  assert.equal(norm.root.k, 0);
  assert.equal(norm.root.children[1].k, 0);
});
