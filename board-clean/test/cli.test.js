import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { decodePNG } from '../src/io/png.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const cliPath = path.resolve(here, '../src/cli.js');
const node = process.execPath;

function runCli(args) {
  return spawnSync(node, [cliPath, ...args], { encoding: 'utf8', timeout: 120000 });
}

function sha256(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex');
}

test('CLI gen-samples 生成全部样本、灰度图与四份配置', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'board-clean-cli-'));
  const out = path.join(dir, 'samples');
  const res = runCli(['gen-samples', '--out', out]);
  assert.equal(res.status, 0, res.stderr || res.stdout);
  for (const name of ['board.png', 'board-gray.png', 'edge.png', 'sample.config.json', 'sample-darkgap.config.json', 'sample-gray.config.json', 'edge.config.json']) {
    assert.ok(existsSync(path.join(out, name)), `应生成 ${name}`);
  }
  const gray = decodePNG(readFileSync(path.join(out, 'board-gray.png')));
  assert.equal(gray.channels, 1, '灰度样本应为单通道 PNG');
  const board = decodePNG(readFileSync(path.join(out, 'board.png')));
  assert.equal(board.channels, 3);
  assert.equal(board.width, 1400);
});

test('CLI process 产出四张输出与报告，且原图字节不被覆盖', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'board-clean-cli-'));
  const samples = path.join(dir, 'samples');
  let res = runCli(['gen-samples', '--out', samples]);
  assert.equal(res.status, 0, res.stderr);

  const boardPath = path.join(samples, 'board.png');
  const before = sha256(boardPath);

  res = runCli(['process', '--config', path.join(samples, 'sample.config.json')]);
  assert.equal(res.status, 0, res.stderr || res.stdout);

  const outDir = path.join(samples, 'out');
  for (const name of ['brightness-corrected.png', 'clean-master.png', 'uncertainty-map.png', 'compare-side-by-side.png', 'report.json', 'warnings.txt']) {
    assert.ok(existsSync(path.join(outDir, name)), `输出 ${name}`);
  }
  const report = JSON.parse(readFileSync(path.join(outDir, 'report.json'), 'utf8'));
  assert.equal(report.image.width, 1400);
  assert.equal(report.warningCount, 0);
  assert.ok(report.outputFiles.clean.endsWith('clean-master.png'));

  // 三张正式输出均可被自有解码器读回且尺寸与原图一致。
  for (const name of ['brightness-corrected.png', 'clean-master.png', 'uncertainty-map.png']) {
    const img = decodePNG(readFileSync(path.join(outDir, name)));
    assert.equal(img.width, 1400, `${name} 宽度对齐`);
    assert.equal(img.height, 1000, `${name} 高度对齐`);
  }

  const after = sha256(boardPath);
  assert.equal(after, before, '原图文件哈希必须保持不变');
});

test('CLI darkgap 报告警告；--strict-warnings 以退出码 2 结束', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'board-clean-cli-'));
  const samples = path.join(dir, 'samples');
  assert.equal(runCli(['gen-samples', '--out', samples]).status, 0);

  const cfg = path.join(samples, 'sample-darkgap.config.json');
  let res = runCli(['process', '--config', cfg]);
  assert.equal(res.status, 0, res.stderr);
  const report = JSON.parse(readFileSync(path.join(samples, 'out-darkgap', 'report.json'), 'utf8'));
  assert.ok(report.warningCount >= 1);
  const warningsText = readFileSync(path.join(samples, 'out-darkgap', 'warnings.txt'), 'utf8');
  assert.match(warningsText, /W1/);
  assert.match(warningsText, /空白采样/);

  res = runCli(['process', '--config', cfg, '--strict-warnings']);
  assert.equal(res.status, 2, `strict 模式应退出 2，实际 ${res.status}`);
});

test('CLI 灰度配置可处理灰度 PNG', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'board-clean-cli-'));
  const samples = path.join(dir, 'samples');
  assert.equal(runCli(['gen-samples', '--out', samples]).status, 0);
  const res = runCli(['process', '--config', path.join(samples, 'sample-gray.config.json')]);
  assert.equal(res.status, 0, res.stderr || res.stdout);
  assert.ok(existsSync(path.join(samples, 'out-gray', 'clean-master.png')));
});

test('CLI 缺少配置文件时退出码 1', () => {
  const res = runCli(['process', '--config', path.join(os.tmpdir(), 'no-such-config.json')]);
  assert.equal(res.status, 1);
});
