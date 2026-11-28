import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { decodePng } from '../src/png.js';

const CLI = fileURLToPath(new URL('../src/cli.js', import.meta.url));

function runCli(args) {
  return execFileSync(process.execPath, [CLI, ...args], { encoding: 'utf8' });
}

test('CLI makes samples, downscales, and writes all deliverables', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'linetool-'));
  const samplesDir = path.join(dir, 'samples');
  runCli(['--make-samples', '--out', samplesDir]);
  const sheet = path.join(samplesDir, 'sheet-64x64.png');
  assert.ok(existsSync(sheet), 'sample sheet not written');

  const regions = path.join(dir, 'regions.json');
  writeFileSync(regions, JSON.stringify({ protect: [[0, 8, 4, 48]], ignore: [] }));
  const outDir = path.join(dir, 'out');
  const log = runCli([sheet, '--size', '16x16', '--out', outDir, '--regions', regions]);
  assert.match(log, /16x16/);

  for (const name of ['result.png', 'plain.png', 'preview.png', 'diff.png', 'report.json']) {
    assert.ok(existsSync(path.join(outDir, name)), `missing ${name}`);
  }
  const result = decodePng(readFileSync(path.join(outDir, 'result.png')));
  assert.equal(result.width, 16);
  assert.equal(result.height, 16);
  // Fully transparent pixels must not carry an invisible base color.
  for (let i = 0; i < result.data.length; i += 4) {
    if (result.data[i + 3] === 0) {
      assert.deepEqual([result.data[i], result.data[i + 1], result.data[i + 2]], [0, 0, 0]);
    }
  }

  const report = JSON.parse(readFileSync(path.join(outDir, 'report.json'), 'utf8'));
  assert.equal(report.alignment.targetWidth, 16);
  assert.equal(report.alignment.targetHeight, 16);
  assert.equal(report.alignment.sourceWidth, 64);
  assert.match(report.alignment.convention, /target pixel/);
  assert.equal(report.regions.protect.length, 1);
  assert.ok(report.qualityControl.preserved.summary.componentsChecked > 0);
  assert.ok(Array.isArray(report.qualityControl.plain.breaks));

  const preview = decodePng(readFileSync(path.join(outDir, 'preview.png')));
  assert.ok(preview.width > 32 && preview.height > 16, 'preview should be magnified side-by-side');
});

test('CLI supports --scale and odd target sizes', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'linetool-'));
  const samplesDir = path.join(dir, 'samples');
  runCli(['--make-samples', '--out', samplesDir]);
  const outDir = path.join(dir, 'out');
  runCli([path.join(samplesDir, 'cross-63x65.png'), '--scale', '4', '--out', outDir]);
  const report = JSON.parse(readFileSync(path.join(outDir, 'report.json'), 'utf8'));
  assert.equal(report.alignment.targetWidth, 16); // round(63/4)
  assert.equal(report.alignment.targetHeight, 16); // round(65/4)
});
