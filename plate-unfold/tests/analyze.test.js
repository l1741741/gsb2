import test from 'node:test';
import assert from 'node:assert/strict';
import { analyze } from '../src/analyze.js';
import { sampleObjText, sampleExpectations } from '../src/sample.js';
import { dimensionTableCsv, dimensionRows, plateToSvg, reportJson } from '../src/exporters.js';
import { polygonArea } from './helpers.js';
import { projectPoint } from '../src/plates.js';

const text = sampleObjText();
const expected = sampleExpectations();
const TOLERANCE = 1e-3;

function near(actual, target, tolerance = TOLERANCE) {
  return Math.abs(actual - target) <= tolerance;
}

function expectNear(actual, target, label, tolerance = TOLERANCE) {
  assert.ok(near(actual, target, tolerance), `${label}: ${actual} vs ${target}`);
}

test('sample: the duplicated-numbering vault halves join into ONE coplanar plate', () => {
  const analysis = analyze(text);
  const vault = analysis.plates.find((item) => item.rawFaceNumbers.includes(1));
  assert.ok(vault, 'vault plate exists');
  assert.equal(vault.rawFaceNumbers.length, expected.vault.faceCount);
  expectNear(vault.width, 100, 'vault width');
  expectNear(vault.height, 60, 'vault height');
  expectNear(vault.area, expected.vault.netArea, 'vault net area');
  assert.equal(vault.contour.holes.length, 1);
  // Outer ring area already excludes the concave L-notch; net area excludes the hole.
  expectNear(vault.outerArea, expected.vault.outerArea, 'vault outer area');
});

test('sample: the rectangular hole survives as an inner contour of the right size', () => {
  const analysis = analyze(text);
  const vault = analysis.plates.find((item) => item.rawFaceNumbers.includes(1));
  const hole = vault.contour.holes[0];
  // Four edges per side; each edge is subdivided once at the duplicated seam
  // row, so the traced hole ring has 8 collinear points and the same area.
  assert.equal(hole.length, 8);
  expectNear(polygonArea(hole), expected.vault.holeArea, 'hole area');
  // Hole centroid in the plate frame must line up with the generated hole centre.
  const centroid = vault.holeCentroids[0];
  for (const axis of [0, 1, 2]) {
    expectNear(centroid.xyz[axis], expected.vault.holeCentroid3D[axis], `hole centroid axis ${axis}`);
  }
});

test('sample: the concave L-notch is present and the outer contour has no internal seams', () => {
  const analysis = analyze(text);
  const vault = analysis.plates.find((item) => item.rawFaceNumbers.includes(1));
  // The perimeter is a 4 x 8 rectangle minus the 3-cell L notch. Every edge
  // crossing the duplicated seam row adds one collinear point; the traced
  // outline keeps those points but has no triangulation diagonals.
  assert.equal(vault.contour.outer.length, 24);
  expectNear(vault.area, expected.vault.netArea, 'notched net area');
  // Concave corner present: some outer vertex has an interior angle > 180°.
  assert.ok(hasReflexVertex(vault.contour.outer), 'L-notch corner is concave');
});

test('sample: the 3° fold plate outside the angle tolerance stays a separate plate', () => {
  const analysis = analyze(text);
  const fold = analysis.plates.find((item) => item.rawFaceNumbers.includes(expected.fold.firstFace));
  assert.ok(fold);
  expectNear(fold.width, 100, 'fold width');
  expectNear(fold.height, 15, 'fold height');
  expectNear(fold.area, expected.fold.area, 'fold area');
  const angleIssue = analysis.report.issues.find((issue) => issue.type === 'angle-split');
  assert.ok(angleIssue, 'angle split reported');
  const reported = parseFloat(angleIssue.detail.match(/最大\s*(\d+(?:\.\d+)?)/)?.[1] ?? '0');
  expectNear(reported, expected.fold.bendDeg, 'reported fold angle', 0.01);
});

test('sample: each non-manifold fin triangle is its own plate and the edge is reported', () => {
  const analysis = analyze(text);
  const finFaces = expected.fin.faces;
  const finPlates = analysis.plates.filter((item) => item.rawFaceNumbers.some((number) => finFaces.includes(number)));
  assert.equal(finPlates.length, 3);
  for (const [index, item] of finPlates.entries()) {
    assert.equal(item.triangleCount, 1);
    expectNear(item.area, expected.fin.areas[index], `fin triangle ${index} area`);
  }
  const issue = analysis.report.issues.find((entry) => entry.type === 'non-manifold-edge');
  assert.ok(issue, 'non-manifold edge reported');
  assert.deepEqual(issue.faces, finFaces);
  assert.equal(issue.edges.length, 1);
  assert.equal(issue.edges[0].faceNumbers.length, 3);
});

test('sample: duplicated numbering does not change the result', () => {
  const a = analyze(text, { tolerance: 0.5 });
  const b = analyze(text, { tolerance: 0.0001 });
  assert.deepEqual(a.plates.map((item) => item.id), b.plates.map((item) => item.id));
  for (const item of a.plates) {
    const other = b.plates.find((entry) => entry.id === item.id);
    assert.ok(Math.abs(item.area - other.area) < 1e-6);
  }
});

test('sample: reference up parallel to a plate yields a fallback direction and a prompt', () => {
  // The fin triangles are not parallel to y in the sample, so build a flat plate
  // laid in the xz plane and use y as the reference.
  const flat = ['v 0 0 0', 'v 10 0 0', 'v 10 0 10', 'v 0 0 10', 'f 1 2 3', 'f 1 3 4'].join('\n');
  const analysis = analyze(flat, { referenceUp: [0, 1, 0] });
  const item = analysis.plates[0];
  assert.equal(item.frame.fallbackUsed, true);
  const issue = analysis.report.issues.find((entry) => entry.type === 'reference-up-parallel');
  assert.ok(issue, 'fallback prompt present');
  assert.deepEqual(issue.plates, [item.id]);
  // The exported SVG and CSV both carry the fallback flag and the same direction.
  const svg = plateToSvg(item);
  assert.match(svg, /fallback/);
  const rows = dimensionRows(analysis);
  assert.equal(rows[0].direction_fallback, 'yes');
  assert.match(rows[0].direction, /fallback/);
});

test('sample: changing the reference up rotates the unfolded frame but keeps area and hole', () => {
  const zUp = analyze(text, { referenceUp: [0, 0, 1] });
  const yUp = analyze(text);
  const vaultZ = zUp.plates.find((item) => item.rawFaceNumbers.includes(1));
  const vaultY = yUp.plates.find((item) => item.rawFaceNumbers.includes(1));
  expectNear(vaultZ.area, vaultY.area, 'area independent of reference up');
  expectNear(vaultZ.width, vaultY.height, 'width/height swap when up rotates 90°', 1e-3);
  expectNear(vaultZ.height, vaultY.width, 'width/height swap when up rotates 90°', 1e-3);
  assert.equal(vaultZ.contour.holes.length, vaultY.contour.holes.length);
  assert.ok(Math.abs(polygonArea(vaultZ.contour.holes[0]) - expected.vault.holeArea) < 1e-3);
});

test('3D contour anchors round-trip back to the exported 2D contour', () => {
  const analysis = analyze(text);
  const vault = analysis.plates.find((item) => item.rawFaceNumbers.includes(1));
  const frame = { ...vault.frame, shift: vault.frame.shift };
  let maxError = 0;
  for (let i = 0; i < vault.outer3D.length; i += 1) {
    // projectPoint works in unshifted plate coordinates; add the shift back.
    const raw = projectPoint(frame, vault.outer3D[i]);
    maxError = Math.max(
      maxError,
      Math.abs(raw[0] - frame.shift[0] - vault.contour.outer[i][0]),
      Math.abs(raw[1] - frame.shift[1] - vault.contour.outer[i][1]),
    );
  }
  assert.ok(maxError < 1e-9, `max 3D/2D round-trip error ${maxError}`);
});

test('SVG and dimension table agree on plate ids, units and direction', () => {
  const analysis = analyze(text);
  const rows = dimensionRows(analysis);
  assert.equal(rows.length, analysis.plates.length);
  for (const row of rows) {
    const item = analysis.plates.find((entry) => entry.id === row.plate);
    const svg = plateToSvg(item);
    assert.match(svg, new RegExp(`data-plate="${row.plate}"`));
    assert.match(svg, new RegExp(`data-units="${row.units}"`));
    assert.match(svg, new RegExp(`data-direction="${escapeRegExp(row.direction)}"`));
    assert.ok(svg.includes(`${item.width + 10}mm`), 'SVG physical width includes padding');
    assert.match(dimensionTableCsv(analysis), new RegExp(`${row.plate},${row.units}`));
  }
});

test('SVG contains exactly one path with the outer ring and hole rings, no triangulation edges', () => {
  const analysis = analyze(text);
  const vault = analysis.plates.find((item) => item.rawFaceNumbers.includes(1));
  const svg = plateToSvg(vault);
  assert.equal((svg.match(/<path/g) ?? []).length, 1);
  assert.equal((svg.match(/fill-rule="evenodd"/) ?? []).length, 1);
  // Outer (10 pts) + hole (4 pts): the path has two "M" commands.
  assert.equal((svg.match(/M /g) ?? []).length, 2);
  // No line that is the triangulation diagonal: a plate with 50 source faces
  // can only be drawn as one outer loop plus one hole loop.
  assert.ok(!svg.includes('L 50 30 L 50 55'), 'no internal diagonal');
});

test('report lists duplicate face numbers and their resolution', () => {
  const duplicated = [
    'v 0 0 0', 'v 10 0 0', 'v 10 10 0', 'v 0 10 0',
    'f 1 2 3', 'f 1 3 4',
    'f 1 2 3', // same face, same winding
    'f 1 4 3', // same face, reversed winding — still a duplicate
  ].join('\n');
  const analysis = analyze(duplicated);
  const issues = analysis.report.issues.filter((entry) => entry.type === 'duplicate-face');
  assert.equal(issues.length, 2);
  assert.deepEqual(issues.map((entry) => entry.faces), [[1, 3], [2, 4]]);
  assert.match(issues[0].resolution, /保留面 1/);
  assert.equal(analysis.plates.length, 1);
  assert.equal(analysis.plates[0].area, 100);
});

test('zero-area face is reported with its raw number and skipped', () => {
  const textWithZero = [
    'v 0 0 0', 'v 10 0 0', 'v 10 10 0', 'v 0 10 0',
    'v 20 20 0', 'v 20 20 0', 'v 20 20 0',
    'f 1 2 3', 'f 1 3 4', 'f 5 6 7',
  ].join('\n');
  const analysis = analyze(textWithZero);
  const issue = analysis.report.issues.find((entry) => entry.type === 'zero-area');
  assert.ok(issue);
  assert.deepEqual(issue.faces, [3]);
  assert.equal(analysis.plates.length, 1);
});

test('a plate with an undetermined outer boundary is skipped while others still export', () => {
  // Good plate plus a group whose boundary is open on one side (a triangle
  // missing its third edge). Open boundaries are never crossed by grouping, so
  // the bad triangle is reported and skipped; the good plate is unaffected.
  const text = [
    // good plate (two triangles, closed boundary)
    'v 0 0 0', 'v 10 0 0', 'v 10 10 0', 'v 0 10 0',
    'f 1 2 3', 'f 1 3 4',
    // overlapping pair: the inner triangle splits the outer one's interior,
    // so directed-edge cancellation leaves a non-closing boundary.
    'v 20 0 0', 'v 30 0 0', 'v 20 10 0', 'v 22 2 0',
    'f 5 6 7', 'f 7 6 8',
  ].join('\n');
  const analysis = analyze(text);
  assert.equal(analysis.plates.length, 1, 'only the valid plate is exported');
  assert.deepEqual(analysis.plates[0].rawFaceNumbers, [1, 2]);
  const skipped = analysis.report.issues.find((issue) => issue.type === 'plate-skipped');
  assert.ok(skipped, 'skipped plate reported');
  assert.deepEqual(skipped.faces, [3, 4]);
  assert.equal(analysis.report.skippedFaces.length, 2);
  assert.match(skipped.detail, /外边界/);
});

test('report is JSON-safe and stable to serialise', () => {
  const analysis = analyze(text);
  const json = reportJson(analysis);
  assert.equal(json.tool, 'plate-unfold');
  assert.equal(json.units, 'mm');
  assert.equal(json.plates.length, analysis.plates.length);
  assert.equal(json.plates[0].plate, analysis.plates[0].id);
  assert.doesNotThrow(() => JSON.parse(JSON.stringify(json)));
});

function hasReflexVertex(points) {
  for (let i = 0; i < points.length; i += 1) {
    const previous = points[(i - 1 + points.length) % points.length];
    const current = points[i];
    const next = points[(i + 1) % points.length];
    const incoming = [current[0] - previous[0], current[1] - previous[1]];
    const outgoing = [next[0] - current[0], next[1] - current[1]];
    const cross = incoming[0] * outgoing[1] - incoming[1] * outgoing[0];
    if (cross < -1e-9) return true; // counter-clockwise ring: right turn is a reflex corner
  }
  return false;
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
