import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { simulate } from '../src/engine.ts';
import { renderMarkdown, renderOrderTrace, renderMaterialTrace } from '../src/report.ts';
import type { SimInput } from '../src/types.ts';

const here = fileURLToPath(new URL('.', import.meta.url));
const cliPath = join(here, '..', 'src', 'cli.ts');
const samplePath = join(here, '..', 'samples', 'workshop-two-stations.json');
const deadlockPath = join(here, '..', 'samples', 'deadlock-cycle.json');

function runCli(args: string[]): { stdout: string; stderr: string; status: number } {
  try {
    const stdout = execFileSync(process.execPath, [cliPath, ...args], { encoding: 'utf8' });
    return { stdout, stderr: '', status: 0 };
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string; status?: number };
    return { stdout: e.stdout ?? '', stderr: e.stderr ?? '', status: e.status ?? 1 };
  }
}

test('Markdown 账表包含处理契约、逐事件账、物料/订单/工位/死锁各节', () => {
  const input = JSON.parse(readFileSync(samplePath, 'utf8')) as SimInput;
  const report = simulate(input);
  const md = renderMarkdown('workshop-two-stations.json', report);
  for (const heading of [
    '同一时刻处理顺序（稳定契约）',
    '逐事件账（按台账序号逐步核对）',
    '按物料反查台账',
    '按订单反查（原因 / 工位 / 实际起止）',
    '工位台账',
    '配方依赖与死锁分析',
    '不变量自检',
  ]) {
    assert.ok(md.includes(heading), `账表应包含章节：${heading}`);
  }
  // 关键因果叙事出现在账表中。
  assert.ok(md.includes('O5') && md.includes('O6') && md.includes('O4'));
  assert.ok(md.includes('台账序号 1..'));
  assert.ok(md.includes('✅ 全部通过'));
});

test('订单反查文本与物料台账文本可直接回答“为什么没开始/余额多少”', () => {
  const input = JSON.parse(readFileSync(samplePath, 'utf8')) as SimInput;
  const report = simulate(input);
  const o6 = renderOrderTrace(report, 'O6');
  assert.ok(o6.includes('订单 O6'));
  assert.ok(o6.includes('从未开工'));
  assert.ok(o6.includes('O5'));
  assert.ok(o6.includes('plank'));
  const plank = renderMaterialTrace(report, 'plank');
  assert.ok(plank.includes('物料台账：plank'));
  assert.ok(plank.includes('期初 0'));
  assert.ok(plank.includes('期末实存 1'));
  const missing = renderOrderTrace(report, 'NOT-EXIST');
  assert.ok(missing.includes('未找到订单 NOT-EXIST'));
  const badMat = renderMaterialTrace(report, 'ghost');
  assert.ok(badMat.includes('未找到物料 ghost'));
});

test('死锁报告 Markdown 列出相关配方编号 R_A、R_B', () => {
  const input = JSON.parse(readFileSync(deadlockPath, 'utf8')) as SimInput;
  const md = renderMarkdown('deadlock-cycle.json', simulate(input));
  assert.ok(md.includes('R_A') && md.includes('R_B'));
  assert.ok(md.includes('判定死锁'));
});

test('CLI check：主小样退出码 0 且输出全部 PASS', () => {
  const res = runCli(['check', samplePath]);
  assert.equal(res.status, 0, res.stderr);
  assert.ok(res.stdout.includes('[PASS] 余额非负且预留≤实存'));
  assert.ok(res.stdout.includes('O6（R_BENCH）'));
});

test('CLI order/material 子命令输出反查结果', () => {
  const order = runCli(['order', samplePath, 'O6']);
  assert.equal(order.status, 0, order.stderr);
  assert.ok(order.stdout.includes('订单 O6'));
  assert.ok(order.stdout.includes('争料'));

  const mat = runCli(['material', samplePath, 'plank']);
  assert.equal(mat.status, 0, mat.stderr);
  assert.ok(mat.stdout.includes('物料台账：plank'));
  assert.ok(mat.stdout.includes('预留退回'), 'plank 台账应包含 O4 取消退回行');
});

test('CLI run --out：写出 ledger.md 与 report.json，JSON 可解析且不变量通过', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wsim-'));
  const res = runCli(['run', samplePath, '--out', dir]);
  assert.equal(res.status, 0, res.stderr);
  const mdPath = join(dir, 'workshop-two-stations.ledger.md');
  const jsonPath = join(dir, 'workshop-two-stations.report.json');
  assert.ok(existsSync(mdPath));
  assert.ok(existsSync(jsonPath));
  const report = JSON.parse(readFileSync(jsonPath, 'utf8'));
  assert.equal(report.invariants.ok, true);
  assert.ok(readFileSync(mdPath, 'utf8').includes('逐事件账'));
});

test('CLI 对坏输入返回退出码 2 并给出中文校验错误', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wsim-bad-'));
  const bad = join(dir, 'bad.json');
  writeFileSync(bad, JSON.stringify({ initialStock: {}, stations: 1, recipes: [], events: [] }), 'utf8');
  const res = runCli(['check', bad]);
  assert.equal(res.status, 2);
  assert.ok(res.stderr.includes('输入校验失败') || res.stdout.includes('输入校验失败'));
});
