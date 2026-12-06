import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const cliPath = resolve(here, '../src/cli.ts');
const fixture = resolve(here, '../fixtures/hand-timeline.json');
const invalidFixture = resolve(here, '../fixtures/invalid.json');

interface CliRun {
  status: number;
  stdout: string;
  stderr: string;
}

function runCli(args: string[]): CliRun {
  try {
    const stdout = execFileSync(process.execPath, [cliPath, ...args], { encoding: 'utf8' });
    return { status: 0, stdout, stderr: '' };
  } catch (error) {
    const failure = error as { status?: number; stdout?: string; stderr?: string };
    return {
      status: failure.status ?? -1,
      stdout: failure.stdout ?? '',
      stderr: failure.stderr ?? '',
    };
  }
}

// ---------------------------------------------------------------------------
// CLI: valid scenario
// ---------------------------------------------------------------------------

test('cli runs a valid scenario directly and prints both sheets', () => {
  const result = runCli([fixture, '--at', '0,450,1500']);
  assert.equal(result.status, 0);
  assert.match(result.stdout, /state-effect event report/);
  assert.match(result.stdout, /state-effect time-point report/);
  assert.match(result.stdout, /-- t=1500ms --/);
  assert.match(result.stdout, /expired cloak\[L1\]/);
});

test('cli --events and --points narrow the output', () => {
  const events = runCli([fixture, '--events']);
  assert.equal(events.status, 0);
  assert.match(events.stdout, /state-effect event report/);
  assert.doesNotMatch(events.stdout, /state-effect time-point report/);

  const points = runCli([fixture, '--points', '--at', '0']);
  assert.equal(points.status, 0);
  assert.match(points.stdout, /state-effect time-point report/);
  assert.doesNotMatch(points.stdout, /state-effect event report/);
});

test('cli emits a machine readable report with --json', () => {
  const result = runCli([fixture, '--json', '--at', '1500']);
  assert.equal(result.status, 0);
  const parsed = JSON.parse(result.stdout) as {
    diagnostics: unknown[];
    events: Array<{ at: number; phase: string }>;
    timePoints: Array<{ at: number; attributes: Record<string, number> }>;
  };
  assert.equal(parsed.events.length > 0, true);
  assert.deepEqual(parsed.timePoints.map((point) => point.at), [1500]);
  assert.equal(parsed.timePoints[0]!.attributes['moveSpeed'], 115);
});

test('cli --export writes events.txt, points.txt and report.json', () => {
  const dir = mkdtempSync(join(tmpdir(), 'state-effects-export-'));
  const result = runCli([fixture, '--at', '1000', '--export', dir]);
  assert.equal(result.status, 0);
  for (const name of ['events.txt', 'points.txt', 'report.json']) {
    assert.equal(existsSync(join(dir, name)), true, name);
  }
  const report = JSON.parse(readFileSync(join(dir, 'report.json'), 'utf8')) as {
    events: unknown[];
  };
  assert.equal(Array.isArray(report.events), true);
  assert.match(readFileSync(join(dir, 'events.txt'), 'utf8'), /\[  1\]/);
});

// ---------------------------------------------------------------------------
// CLI: failures are diagnosable, not crashes
// ---------------------------------------------------------------------------

test('cli exits 1 and explains an unknown effect reference', () => {
  const result = runCli([invalidFixture]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /EVENT_EFFECT_UNKNOWN/);
  assert.match(result.stderr, /events\[2\]\.effectId/);
  assert.equal(result.stdout, '', 'nothing is simulated when validation fails');
});

test('cli rejects a bad --at value with exit code 2', () => {
  const result = runCli([fixture, '--at', 'abc']);
  assert.equal(result.status, 2);
  assert.match(result.stderr, /integer milliseconds/);
});

test('cli rejects a missing scenario path with exit code 2', () => {
  const result = runCli([]);
  assert.equal(result.status, 2);
  assert.match(result.stderr, /scenario JSON path is required/);
});

test('cli rejects an unknown option and --json combined with --events', () => {
  assert.equal(runCli([fixture, '--nope']).status, 2);
  assert.equal(runCli([fixture, '--json', '--events']).status, 2);
});

test('cli prints help on --help', () => {
  const result = runCli(['--help']);
  assert.equal(result.status, 0);
  assert.match(result.stdout, /Usage:/);
});
