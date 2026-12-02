import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const CLI = join(ROOT, 'bin', 'lineart-shrink.js');
const GALLERY = join(ROOT, 'bin', 'make-gallery.js');

test('CLI writes files, prints markdown, and exits 0 on a passing run', () => {
  const out = mkdtempSync(join(tmpdir(), 'lineart-cli-'));
  try {
    const result = spawnSync(process.execPath, [CLI, join(ROOT, 'samples', 'diagonal.png'), '113', '75', '--out', out], {
      encoding: 'utf8',
    });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Verdict: \*\*PASS\*\*/);
    assert.match(result.stdout, /# Line-art shrink report/);
    for (const suffix of ['.source.png', '.average.png', '.protected.png', '.diff.png', '.report.json', '.preview.html', '.report.md']) {
      assert.ok(existsSync(join(out, `diagonal${suffix}`)), `missing diagonal${suffix}`);
    }
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});

test('CLI --json emits machine-readable output without markdown', () => {
  const out = mkdtempSync(join(tmpdir(), 'lineart-cli-json-'));
  try {
    const result = spawnSync(process.execPath, [CLI, join(ROOT, 'samples', 'crossing.png'), '90', '60', '--out', out, '--json'], {
      encoding: 'utf8',
    });
    assert.equal(result.status, 0, result.stderr);
    const report = JSON.parse(result.stdout);
    assert.equal(report.target.width, 90);
    assert.equal(report.verdict.ok, true);
    assert.equal(report.alignment.landmarks.length, 4);
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});

test('CLI --quiet prints only file paths', () => {
  const out = mkdtempSync(join(tmpdir(), 'lineart-cli-quiet-'));
  try {
    const result = spawnSync(process.execPath, [CLI, join(ROOT, 'samples', 'soft.png'), '100', '65', '--out', out, '--quiet'], {
      encoding: 'utf8',
    });
    assert.equal(result.status, 0, result.stderr);
    const lines = result.stdout.trim().split('\n');
    assert.ok(lines.length >= 6);
    for (const line of lines) {
      const [, path] = line.split('\t');
      assert.ok(path && existsSync(path), `expected an existing path in: ${line}`);
    }
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});

test('CLI applies a mask file and reports the resolved regions', () => {
  const out = mkdtempSync(join(tmpdir(), 'lineart-cli-mask-'));
  const maskPath = join(out, 'mask.json');
  try {
    mkdirSync(out, { recursive: true });
    writeFileSync(maskPath, JSON.stringify({
      protect: [{ x: 20, y: 90, width: 80, height: 70, label: 'crossing' }],
      ignore: [{ x: 0.8, y: 0.0, width: 0.2, height: 0.2, unit: 'normalized' }],
    }));
    const result = spawnSync(process.execPath, [
      CLI, join(ROOT, 'samples', 'diagonal.png'), '113', '75', '--out', out, '--mask', maskPath, '--json',
    ], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    const report = JSON.parse(result.stdout);
    assert.equal(report.mask.protect.length, 1);
    assert.equal(report.mask.ignore.length, 1);
    assert.equal(report.mask.protect[0].label, 'crossing');
    assert.ok(report.mask.protectPixels > 0);
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});

test('CLI rejects bad arguments with a non-zero exit and a message', () => {
  const cases = [
    [[], /usage/],
    [[join(ROOT, 'samples', 'diagonal.png'), '0', '75'], /width/],
    [[join(ROOT, 'samples', 'diagonal.png'), '113', '75', '--visibility', '2'], /visibility/],
    [[join(ROOT, 'samples', 'missing.png'), '113', '75'], /not found/],
    [[join(ROOT, 'samples', 'diagonal.png'), '113', '75', '--nope'], /unknown option/],
  ];
  for (const [args, pattern] of cases) {
    const result = spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8' });
    assert.notEqual(result.status, 0, `expected failure for ${args.join(' ')}`);
    assert.match(result.stderr, pattern);
  }
});

test('gallery links every report and image without needing a server', () => {
  const out = mkdtempSync(join(tmpdir(), 'lineart-gallery-'));
  try {
    const runDirs = [];
    for (const [sample, w, h] of [['diagonal', 113, 75], ['crossing', 90, 60], ['soft', 100, 65]]) {
      const dir = join(out, `${sample}-${w}x${h}`);
      runDirs.push(dir);
      const result = spawnSync(process.execPath, [
        CLI, join(ROOT, 'samples', `${sample}.png`), String(w), String(h), '--out', dir, '--quiet',
      ], { encoding: 'utf8' });
      assert.equal(result.status, 0, result.stderr);
    }
    const galleryPath = join(out, 'index.html');
    const result = spawnSync(process.execPath, [GALLERY, ...runDirs, '--out', galleryPath], { encoding: 'utf8' });
    // The CLI form derives the output path; accept either invocation shape.
    if (result.status !== 0) {
      const fallback = spawnSync(process.execPath, [GALLERY, ...runDirs], { encoding: 'utf8' });
      assert.equal(fallback.status, 0, fallback.stderr);
    }
    const htmlPath = existsSync(galleryPath) ? galleryPath : join(out, 'index.html');
    const html = readFileSync(htmlPath, 'utf8');
    assert.match(html, /Line-art shrink gallery/);
    assert.equal((html.match(/<tr>/g) ?? []).length, 4, 'header row + three samples');
    for (const sample of ['diagonal', 'crossing', 'soft']) {
      assert.match(html, new RegExp(`<strong>${sample}</strong>`));
    }
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});
