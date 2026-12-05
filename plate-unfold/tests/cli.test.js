import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs, run } from '../tools/unfold.mjs';
import { analyze } from '../src/analyze.js';

const samplePath = new URL('../samples/vault-fold.obj', import.meta.url);
const expectedPath = new URL('../samples/vault-fold.expect.json', import.meta.url);

test('CLI writes SVG per plate, the CSV table and the JSON report', () => {
  const dir = mkdtempSync(join(tmpdir(), 'plate-unfold-'));
  try {
    const logs = [];
    const result = run([samplePath.pathname, '--out', dir], { log: (line) => logs.push(line) });
    assert.equal(result.analysis.plates.length, 5);
    assert.deepEqual(result.written.map((file) => file.split('/').at(-1)).sort(), [
      'P01.svg', 'P51.svg', 'P67.svg', 'P68.svg', 'P69.svg', 'dimensions.csv', 'report.json',
    ]);
    const csv = readFileSync(join(dir, 'dimensions.csv'), 'utf8');
    const lines = csv.trim().split('\n');
    assert.equal(lines.length, 6);
    assert.match(lines[1], /^P01,mm,/);
    assert.match(lines[2], /^P51,mm,/);
    const report = JSON.parse(readFileSync(join(dir, 'report.json'), 'utf8'));
    assert.equal(report.plates.length, 5);
    assert.equal(report.issues.some((issue) => issue.type === 'non-manifold-edge'), true);
    assert.ok(logs.some((line) => line.includes('plates:')));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CLI accepts custom tolerance, angle, up direction and units', () => {
  assert.deepEqual(parseArgs(['model.obj', '--tolerance', '0.2', '--angle', '2', '--up', '0,0,1', '--units', 'cm']), {
    input: 'model.obj',
    out: null,
    tolerance: 0.2,
    angle: 2,
    up: [0, 0, 1],
    units: 'cm',
    svg: true,
  });
  assert.throws(() => parseArgs(['model.obj', '--up', '0,1']), /x,y,z/);
  assert.throws(() => parseArgs(['model.obj', '--bogus']), /unknown option/);
});

test('CLI can skip SVG output', () => {
  const dir = mkdtempSync(join(tmpdir(), 'plate-unfold-'));
  try {
    const result = run([samplePath.pathname, '--out', dir, '--no-svg'], { log: () => {} });
    assert.deepEqual(result.written.map((file) => file.split('/').at(-1)).sort(), ['dimensions.csv', 'report.json']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('checked-in expected output matches the committed sample expectations', () => {
  const text = readFileSync(samplePath, 'utf8');
  const expected = JSON.parse(readFileSync(expectedPath, 'utf8'));
  const analysis = analyze(text);
  const vault = analysis.plates.find((plate) => plate.rawFaceNumbers.includes(1));
  assert.ok(Math.abs(vault.area - expected.vault.netArea) < 1e-3);
  assert.ok(Math.abs(vault.contour.holes.length - 1) === 0);
  const fold = analysis.plates.find((plate) => plate.rawFaceNumbers.includes(expected.fold.firstFace));
  assert.ok(Math.abs(fold.area - expected.fold.area) < 1e-2);
  const fin = analysis.plates.filter((plate) => expected.fin.faces.includes(plate.rawFaceNumbers[0]));
  assert.equal(fin.length, 3);
});
