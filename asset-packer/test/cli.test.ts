import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { Fixture } from './helpers.ts';

const TOOL_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SAMPLE_ROOT = path.join(TOOL_ROOT, 'examples', 'game-assets');
const CLI_PATH = path.join(TOOL_ROOT, 'src', 'cli.ts');

function runCli(args: string[], projectDir = SAMPLE_ROOT): { status: number; stdout: string; stderr: string } {
  try {
    const stdout = execFileSync(process.execPath, [CLI_PATH, '--project', projectDir, ...args], {
      encoding: 'utf8',
      maxBuffer: 1024 * 1024,
    });
    return { status: 0, stdout, stderr: '' };
  } catch (err) {
    const e = err as { status?: number; stdout?: string | Buffer; stderr?: string | Buffer };
    return {
      status: e.status ?? 1,
      stdout: typeof e.stdout === 'string' ? e.stdout : (e.stdout?.toString() ?? ''),
      stderr: typeof e.stderr === 'string' ? e.stderr : (e.stderr?.toString() ?? ''),
    };
  }
}

test('list 遇到结构非法的 profile 不中断：列出全部 profile 并以退出码 1 结束（B3）', () => {
  const fx = new Fixture('cli-list-');
  try {
    fx.setup({
      packages: {
        base: { resources: [{ id: 'tex.x', type: 'texture', source: 'x.png' }], files: { 'x.png': 'X' } },
      },
      profiles: { good: ['base'], bad: ['base', 'ghost-package'] },
    });
    const result = runCli(['list'], fx.root);
    assert.equal(result.status, 1, `应因坏 profile 返回 1；stderr=${result.stderr}`);
    assert.match(result.stdout, /good\s+\[base\]/);
    assert.match(result.stdout, /bad\s+✖ profile 无效/);
    assert.match(result.stdout, /PACKAGE_UNKNOWN/);
    // 好 profile 的包清单部分仍正常输出。
    assert.match(result.stdout, /已登记包/);
    assert.match(result.stdout, /base\s+packages\/base\/manifest\.json\s+\(1 资源\)/);
  } finally {
    fx.cleanup();
  }
});

test('样例 check --all：故意残缺组合使退出码 1，且聚合诊断中该根因只出现一次（B4）', () => {
  const result = runCli(['check', '--all']);
  assert.equal(result.status, 1);
  assert.match(result.stdout, /combo-broken\s+资源\s+5 个\s+诊断 1 错/);
  assert.match(result.stdout, /combo-complete\s+.*✔ 合法/);
  const occurrences = result.stdout.split('REFERENCE_TO_DISABLED_PACKAGE').length - 1;
  assert.equal(occurrences, 1, `同一根因不应在聚合输出中重复，实际出现 ${occurrences} 次`);
  assert.match(result.stdout, /references\[0\] = "tex\.event-bg"/);
});

test('build-all：合法配置全部构建，残缺组合被跳过且不影响其它配置，退出码 1', () => {
  const result = runCli(['build-all']);
  assert.equal(result.status, 1); // combo-broken 失败
  assert.match(result.stdout, /✔ "base-only"/);
  assert.match(result.stdout, /✔ "lang-zh"/);
  assert.match(result.stdout, /✔ "lang-legacy"/);
  assert.match(result.stdout, /✔ "combo-complete"/);
  assert.match(result.stdout, /✖ 跳过 "combo-broken"/);
  assert.match(result.stdout, /REFERENCE_TO_DISABLED_PACKAGE/);
});

test('check 单个合法 profile 退出码 0 且输出映射', () => {
  const result = runCli(['check', 'base-only']);
  assert.equal(result.status, 0, result.stderr + result.stdout);
  assert.match(result.stdout, /配置 "base-only"/);
  assert.match(result.stdout, /tex\.title/);
  assert.match(result.stdout, /✔ 未发现问题/);
});
