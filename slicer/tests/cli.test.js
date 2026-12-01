import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runCli } from '../scripts/cli.js';
import { makeObliqueLayers } from '../src/synthetic.js';

function workdir() {
  return mkdtempSync(join(tmpdir(), 'slice-cli-'));
}

function writeCsv(dir, name, points) {
  const csv = [
    'x,y,z,r,g,b',
    ...points.map((point) => [point.x, point.y, point.z, point.r, point.g, point.b].join(',')),
  ].join('\n');
  const path = join(dir, name);
  writeFileSync(path, `${csv}\n`);
  return path;
}

test('CLI writes a report and a PPM and reports a stable hash', () => {
  const dir = workdir();
  try {
    const dataset = makeObliqueLayers({ layerCount: 2, gridSide: 4, noisePoints: 3 });
    writeCsv(dir, 'scan.csv', dataset.allPoints);

    const { reportPath, ppmPath, report } = runCli(
      ['scan.csv', '--thickness', '2', '--mode', 'accumulate', '--boundary', 'half-open'],
      { cwd: dir },
    );

    assert.ok(reportPath.endsWith('scan.report.json'));
    assert.ok(ppmPath.endsWith('scan.ppm'));
    const onDisk = JSON.parse(readFileSync(reportPath, 'utf8'));
    assert.equal(onDisk.contentHash, report.contentHash);
    assert.equal(onDisk.source, 'scan.csv');
    const ppm = readFileSync(ppmPath);
    assert.ok(ppm.subarray(0, 2).toString() === 'P6');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CLI output is identical when the same rows are given in a different order', () => {
  const dir = workdir();
  try {
    const dataset = makeObliqueLayers({ layerCount: 2, gridSide: 4, noisePoints: 3 });
    writeCsv(dir, 'order-a.csv', dataset.allPoints);
    writeCsv(dir, 'order-b.csv', [...dataset.allPoints].reverse());

    const args = ['--thickness', '1.5', '--cell-size', '1', '--normal', '0.2,0.1,1'];
    const a = runCli(['order-a.csv', ...args, '--out', 'a'], { cwd: dir });
    const b = runCli(['order-b.csv', ...args, '--out', 'b'], { cwd: dir });

    assert.equal(a.report.contentHash, b.report.contentHash);
    const ppmA = readFileSync(join(dir, 'a', 'order-a.ppm'));
    const ppmB = readFileSync(join(dir, 'b', 'order-b.ppm'));
    assert.ok(ppmA.equals(ppmB));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CLI accepts absolute input and output paths', () => {
  const dir = workdir();
  try {
    const dataset = makeObliqueLayers({ layerCount: 1, gridSide: 3, noisePoints: 0 });
    const input = writeCsv(dir, 'abs.csv', dataset.allPoints);
    const out = join(dir, 'nested', 'out');
    const { reportPath } = runCli([input, '--out', out, '--thickness', '3'], { cwd: dir });
    assert.equal(reportPath, join(out, 'abs.report.json'));
    assert.ok(readFileSync(reportPath, 'utf8').length > 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CLI rejects a missing input with a readable error', () => {
  const dir = workdir();
  try {
    assert.throws(() => runCli(['missing.csv'], { cwd: dir }), /missing\.csv|ENOENT/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
