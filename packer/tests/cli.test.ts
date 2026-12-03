import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cp, readdir, rm, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const cli = join(import.meta.dirname, '..', 'src', 'cli.ts');
const samplesProject = join(import.meta.dirname, '..', 'samples', 'project');
const nodeArgs = ['--experimental-strip-types'];

function respack(args: string[], cwd: string): { stdout: string; code: number } {
  try {
    const stdout = execFileSync('node', [...nodeArgs, cli, ...args], { cwd, encoding: 'utf8' });
    return { stdout, code: 0 };
  } catch (err) {
    const e = err as { stdout: string; status: number; stderr: string };
    if (e.status === undefined) {
      throw err;
    }
    return { stdout: e.stdout + e.stderr, code: e.status };
  }
}

let projectDir: string;

before(async () => {
  await readdir(samplesProject);
  projectDir = join(tmpdir(), `respack-cli-${Math.random().toString(36).slice(2)}`);
  await cp(samplesProject, projectDir, { recursive: true });
  // 不复制样例目录里可能残留的手工构建产物。
  await rm(join(projectDir, 'dist'), { recursive: true, force: true });
});

test('validate 合法配置退出码 0，非法配置退出码 1 且说明具体引用', () => {
  const ok = respack(['validate', projectDir, '--name', 'with-zh-fr'], projectDir);
  assert.equal(ok.code, 0);
  assert.match(ok.stdout, /校验通过/);

  const broken = respack(['validate', projectDir, '--name', 'broken-zh-without-fr'], projectDir);
  assert.equal(broken.code, 1);
  assert.match(broken.stdout, /REFERENCE_IN_DISABLED_PACK/);
  assert.match(broken.stdout, /scene-promo/);
  assert.match(broken.stdout, /tex-flag-fr/);
});

test('build --all：合法配置产出包，非法配置不产出且报告保留旧包；随后 diff 正确', async () => {
  const built = respack(['build', projectDir, '--all'], projectDir);
  // with-zh/broken-zh-without-fr 顺序里有一个失败配置，整体退出码为 1
  assert.equal(built.code, 1);
  assert.match(built.stdout, /构建失败/);

  // 合法配置的目录都存在，非法配置没有留下任何输出
  const dist = await readdir(join(projectDir, 'dist'));
  for (const name of ['base-only', 'with-zh-fr', 'with-fr-only']) {
    assert.ok(dist.includes(name), `${name} 应产出`);
  }
  for (const name of ['with-zh', 'broken-zh-without-fr', 'cycle-demo']) {
    assert.ok(!dist.includes(name), `${name} 不应产出`);
  }
  assert.ok(!dist.some((name) => name.startsWith('.stage')));

  const diffOut = respack(['diff', projectDir, 'base-only', 'with-zh-fr'], projectDir);
  assert.equal(diffOut.code, 0);
  assert.match(diffOut.stdout, /新增 scene-promo/);
  assert.match(diffOut.stdout, /换包 tex-button/);
  assert.match(diffOut.stdout, /不变 tex-logo/);

  const json = respack(['diff', projectDir, 'base-only', 'with-zh-fr', '--json'], projectDir);
  const parsed = JSON.parse(json.stdout) as { sameContentIds: string[] };
  assert.ok(parsed.sameContentIds.includes('tex-logo'));
});

test('重复 build 幂等：再次构建后 manifest 字节不变', async () => {
  const manifestPath = join(projectDir, 'dist', 'base-only', 'manifest.json');
  const before = await readFile(manifestPath, 'utf8');
  const second = respack(['build', projectDir, '--name', 'base-only'], projectDir);
  assert.equal(second.code, 0);
  const after = await readFile(manifestPath, 'utf8');
  assert.equal(after, before);
  await rm(projectDir, { recursive: true, force: true });
});
