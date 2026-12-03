import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { dirname } from 'node:path';
import { parseSheet } from '../src/sheet.js';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');
const cli = join(root, 'cli.js');
const srt = join(root, 'samples/demo.srt');
const config = join(root, 'samples/zones.config.json');

function run(args) {
  return execFileSync(process.execPath, [cli, ...args], { encoding: 'utf8' });
}

test('CLI 生成的位置单包含两个画幅且条目齐全', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sub-layout-'));
  const out = join(dir, 'sheet.json');
  const report = run(['--srt', srt, '--config', config, '--out', out]);
  assert.match(report, /landscape/);
  assert.match(report, /portrait/);

  const sheet = parseSheet(readFileSync(out, 'utf8'));
  for (const name of ['landscape', 'portrait']) {
    const block = sheet.aspects[name];
    assert.equal(block.entries.length, 6);
    for (const entry of block.entries) {
      assert.ok(entry.displayLines.length >= 1);
      for (const placement of entry.placements) {
        assert.match(placement.startTc, /^\d{2}:\d{2}:\d{2},\d{3}$/);
        if (placement.rect !== null) {
          for (const key of ['x', 'y', 'width', 'height']) {
            assert.equal(Number.isInteger(placement.rect[key]), true);
          }
        }
      }
    }
  }
});

test('--aspect landscape --update 只覆盖横屏，竖屏字节级保留', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sub-layout-'));
  const full = join(dir, 'full.json');
  run(['--srt', srt, '--config', config, '--out', full]);
  const before = parseSheet(readFileSync(full, 'utf8'));
  const portraitSnapshot = JSON.stringify(before.aspects.portrait);

  const updated = join(dir, 'updated.json');
  run(['--srt', srt, '--config', config, '--aspect', 'landscape',
    '--update', full, '--out', updated]);

  const after = parseSheet(readFileSync(updated, 'utf8'));
  assert.equal(JSON.stringify(after.aspects.portrait), portraitSnapshot);
  assert.ok(after.aspects.landscape);
});

test('缺少必选参数时退出码为 2', () => {
  assert.throws(
    () => run(['--srt', srt]),
    (error) => error.status === 2,
  );
});

test('坏配置文件直接报错而不是吞掉', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sub-layout-'));
  const badConfig = join(dir, 'bad.json');
  writeFileSync(badConfig, '{"aspects":{}}', 'utf8');
  assert.throws(
    () => run(['--srt', srt, '--config', badConfig]),
    /至少需要/,
  );
});
