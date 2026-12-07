import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const pkgRoot = join(here, '..');
const cli = join(pkgRoot, 'src', 'cli.ts');

function runCli(args: string[]): { status: number | null; stdout: string; stderr: string } {
  const r = spawnSync(process.execPath, ['--experimental-strip-types', cli, ...args], {
    cwd: pkgRoot,
    encoding: 'utf8',
    timeout: 60_000,
  });
  return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}

test('CLI graph：输出两条路线并以 0 退出', () => {
  const r = runCli(['graph', 'fixtures/demo-level.json']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /DAG=true/);
  assert.match(r.stdout, /左岔·林径/);
  assert.match(r.stdout, /右岔·商道/);
});

test('CLI reproduce：同种子两次输出相同安排 JSON', () => {
  const a = runCli(['reproduce', 'fixtures/demo-solvable.json', '--seed', '64']);
  const b = runCli(['reproduce', 'fixtures/demo-solvable.json', '--seed', '64']);
  assert.equal(a.status, 0, a.stderr);
  assert.equal(a.stdout, b.stdout);
  const json = JSON.parse(a.stdout);
  assert.equal(json.seedHash, 64);
  assert.equal(json.assignment.merge, 'supply');
});

test('CLI orchestrate 无解夹具：退出码 3 且报告写入 reports/', () => {
  const r = runCli(['orchestrate', 'fixtures/demo-unsat.json', '--out', 'reports-test']);
  assert.equal(r.status, 3);
  assert.match(r.stdout, /状态: infeasible/);
  assert.match(r.stdout, /demo-unsat-locked\.report\.md/);
});

test('CLI orchestrate 可解夹具：退出码 0 并写出 published.json，verify 通过', () => {
  const r = runCli(['orchestrate', 'fixtures/demo-solvable.json', '--out', 'reports-test']);
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.match(r.stdout, /状态: publishable/);
  assert.match(r.stdout, /demo-solvable\.published\.json/);

  const v = runCli(['verify', 'reports-test/demo-solvable.published.json']);
  assert.equal(v.status, 0, v.stderr + v.stdout);
  assert.match(v.stdout, /全部路线约束通过/);
});

test('CLI find-seed：在小范围内命中种子 64', () => {
  const r = runCli(['find-seed', 'fixtures/demo-solvable.json', '--from', '1', '--count', '100']);
  assert.equal(r.status, 0, r.stderr);
  const json = JSON.parse(r.stdout);
  assert.equal(json.seed, 64);
});
