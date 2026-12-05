import test from 'node:test';
import assert from 'node:assert/strict';
import {
  FACES, BASIS, EDGES, CORNERS,
  faceUVToDir, dirToFaceUV, imageUVToFaceUV, faceUVToImageUV,
  edgePoint, neighborAcross, dot,
} from '../src/cube.js';

test('face uv -> dir -> face uv round-trips on every face', () => {
  for (const face of FACES) {
    for (const [s, t] of [[0.1, 0.2], [0.5, 0.5], [0.9, 0.05], [0.3, 0.95]]) {
      const d = faceUVToDir(face, s, t);
      const back = dirToFaceUV(d);
      assert.equal(back.face, face);
      assert.ok(Math.abs(back.s - s) < 1e-12, `${face} s`);
      assert.ok(Math.abs(back.t - t) < 1e-12, `${face} t`);
    }
  }
});

test('out-of-range face uv reprojects onto the neighbor across that side', () => {
  for (const face of FACES) {
    const cases = [
      [[-0.1, 0.5], neighborAcross(face, 'left')],
      [[1.1, 0.5], neighborAcross(face, 'right')],
      [[0.5, -0.1], neighborAcross(face, 'top')],
      [[0.5, 1.1], neighborAcross(face, 'bottom')],
    ];
    for (const [[s, t], expected] of cases) {
      const proj = dirToFaceUV(faceUVToDir(face, s, t));
      assert.equal(proj.face, expected, `${face} (${s},${t})`);
    }
  }
});

test('rotation mappings are inverse and rotate clockwise', () => {
  for (let r = 0; r < 4; r += 1) {
    for (const [s, t] of [[0.2, 0.7], [0, 0], [1, 0.4]]) {
      const [fs, ft] = imageUVToFaceUV(s, t, r);
      const [bs, bt] = faceUVToImageUV(fs, ft, r);
      assert.ok(Math.abs(bs - s) < 1e-12 && Math.abs(bt - t) < 1e-12);
    }
  }
  // 顺时针 90°：图像左上角 (0,0) 应出现在面的右上角 (1,0)。
  assert.deepEqual(imageUVToFaceUV(0, 0, 1), [1, 0]);
});

test('there are exactly 12 edges, each joining perpendicular faces', () => {
  assert.equal(EDGES.length, 12);
  const seen = new Set();
  for (const edge of EDGES) {
    const [A, B] = edge.faces;
    assert.equal(dot(BASIS[A].n, BASIS[B].n), 0);
    const pairKey = [...edge.faces].sort().join('|');
    assert.ok(!seen.has(pairKey));
    seen.add(pairKey);
  }
});

test('edge endpoints are the two shared corners of its faces', () => {
  for (const edge of EDGES) {
    for (const corner of [edge.cornerFrom, edge.cornerTo]) {
      for (const face of edge.faces) {
        assert.equal(dot(BASIS[face].n, corner), 1, `${edge.key} corner on ${face}`);
      }
    }
    // 中点法线方向 = 两面法线之和
    const mid = edgePoint(edge, 0);
    const expect = edge.faces.map((f) => BASIS[f].n).reduce((a, b) => a.map((v, i) => v + b[i]));
    assert.deepEqual(mid, expect);
  }
});

test('edge walk covers texel centers along the canonical direction', () => {
  const n = 8;
  for (const edge of EDGES) {
    const first = edgePoint(edge, -1 + 1 / n);
    const last = edgePoint(edge, 1 - 1 / n);
    for (let i = 0; i < 3; i += 1) {
      const span = last[i] - first[i];
      assert.ok(Math.abs(span) <= 2 - 2 / n + 1e-12);
    }
  }
});

test('there are 8 corners, each touched by exactly 3 faces', () => {
  assert.equal(CORNERS.length, 8);
  for (const corner of CORNERS) {
    assert.equal(corner.faces.length, 3);
  }
});

test('neighborAcross returns the face whose normal lies across that side', () => {
  for (const face of FACES) {
    const { u, v } = BASIS[face];
    const expect = {
      right: u,
      left: u.map((x) => -x),
      bottom: v,
      top: v.map((x) => -x),
    };
    for (const [side, dir] of Object.entries(expect)) {
      const next = neighborAcross(face, side);
      assert.equal(dot(BASIS[next].n, dir), 1, `${face} ${side}`);
    }
  }
});
