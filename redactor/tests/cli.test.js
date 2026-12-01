import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { writeFixture } from '../src/fixtures.js';
import { decodeWav } from '../src/wav.js';

const CLI = resolve(fileURLToPath(new URL('../src/cli.js', import.meta.url)));

function workspace() {
  return mkdtempSync(join(tmpdir(), 'redactor-cli-'));
}

function runCli(args) {
  try {
    const stdout = execFileSync(process.execPath, [CLI, ...args], { encoding: 'utf8' });
    return { status: 0, stdout, stderr: '' };
  } catch (error) {
    return { status: error.status ?? 1, stdout: error.stdout ?? '', stderr: error.stderr ?? '' };
  }
}

test('CLI redacts a meeting file and prints a per-marker summary', () => {
  const dir = workspace();
  const input = join(dir, 'meeting.wav');
  const markersPath = join(dir, 'markers.json');
  const outDir = join(dir, 'out');
  writeFixture(input, { frequencies: [440, 880], durationMs: 1000 });
  writeFileSync(markersPath, JSON.stringify([
    { id: 'name', startMs: 100, endMs: 250, replacement: 'silence' },
    { id: 'aside', startMs: 400, endMs: 500, replacement: 'tone' },
    { id: 'reversed', startMs: 700, endMs: 600 },
    { id: 'offscreen', startMs: 2000, endMs: 3000 },
  ]));

  const result = runCli(['--input', input, '--markers', markersPath, '--out', outDir]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /name: samples/);
  assert.match(result.stdout, /reversed: INVALID/);
  assert.match(result.stdout, /offscreen: INVALID/);
  assert.match(result.stdout, /2 applied, 2 invalid/);

  const report = JSON.parse(readFileSync(join(outDir, 'report.json'), 'utf8'));
  assert.equal(report.ok, true);
  const archive = decodeWav(readFileSync(join(outDir, 'meeting.redacted.wav')));
  assert.equal(archive.durationMs, 1000);
});

test('CLI reads the { "markers": [...] } envelope and accepts a prefix', () => {
  const dir = workspace();
  const input = join(dir, 'rec.wav');
  const markersPath = join(dir, 'markers.json');
  writeFixture(input, { frequencies: [440], durationMs: 500 });
  writeFileSync(markersPath, JSON.stringify({ markers: [{ id: 'x', startMs: 50, endMs: 100 }] }));

  const result = runCli(['--input', input, '--markers', markersPath, '--out', join(dir, 'o'), '--prefix', 'ep-12']);
  assert.equal(result.status, 0, result.stderr);
  assert.ok(existsSync(join(dir, 'o', 'ep-12.redacted.wav')));
  assert.ok(existsSync(join(dir, 'o', 'ep-12.preview.wav')));
});

test('CLI can skip boundary clips', () => {
  const dir = workspace();
  const input = join(dir, 'rec.wav');
  const markersPath = join(dir, 'markers.json');
  writeFixture(input, { frequencies: [440], durationMs: 300 });
  writeFileSync(markersPath, JSON.stringify([{ startMs: 10, endMs: 20 }]));

  const result = runCli(['--input', input, '--markers', markersPath, '--out', join(dir, 'o'), '--no-boundary-clips']);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(existsSync(join(dir, 'o', 'boundary')), false);
  const report = JSON.parse(readFileSync(join(dir, 'o', 'report.json'), 'utf8'));
  // Checks remain in the report; only the exported listening files are skipped.
  assert.equal(report.boundaryClips.length, 2);
  assert.ok(report.boundaryClips.every((clip) => clip.files === null));
  assert.equal(report.files.boundaryDir, null);
});

test('CLI exits non-zero on a bad marker file, an unknown mode and missing arguments', () => {
  const dir = workspace();
  const input = join(dir, 'rec.wav');
  writeFixture(input, { frequencies: [440], durationMs: 100 });
  const badJson = join(dir, 'bad.json');
  writeFileSync(badJson, '{ not json');
  const badJsonRun = runCli(['--input', input, '--markers', badJson, '--out', join(dir, 'o')]);
  assert.equal(badJsonRun.status, 1);

  const badMode = join(dir, 'mode.json');
  writeFileSync(badMode, JSON.stringify([{ startMs: 0, endMs: 10, replacement: 'tape-stop' }]));
  const badModeRun = runCli(['--input', input, '--markers', badMode, '--out', join(dir, 'o')]);
  assert.equal(badModeRun.status, 1);
  assert.match(badModeRun.stderr, /unknown replacement/);

  const missing = runCli(['--input', input]);
  assert.equal(missing.status, 2);
  assert.match(missing.stderr, /--input, --markers and --out are required/);

  const help = runCli(['--help']);
  assert.equal(help.status, 0);
  assert.match(help.stdout, /Usage:/);
});

test('CLI does not rewrite the source file', () => {
  const dir = workspace();
  const input = join(dir, 'original.wav');
  const markersPath = join(dir, 'markers.json');
  writeFixture(input, { frequencies: [440, 880], durationMs: 300 });
  const before = readFileSync(input);
  writeFileSync(markersPath, JSON.stringify([{ startMs: 100, endMs: 200 }]));

  runCli(['--input', input, '--markers', markersPath, '--out', join(dir, 'out')]);
  assert.deepEqual(readFileSync(input), before);
});
