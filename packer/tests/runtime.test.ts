import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { cp, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { buildPack } from '../src/build.ts';
import { PackReader } from '../src/runtime.ts';

const samplesProject = join(import.meta.dirname, '..', 'samples', 'project');

before(async () => {
  await readdir(samplesProject);
});

test('游戏侧只凭 ID 读取：两个配置同名文件拿到各自正确的字节', async () => {
  const projectDir = join(tmpdir(), `respack-runtime-${Math.random().toString(36).slice(2)}`);
  await cp(samplesProject, projectDir, { recursive: true });
  await rm(join(projectDir, 'dist'), { recursive: true, force: true });

  const base = await buildPack({ projectDir, enabledPacks: [], outputName: 'base-only' });
  const fr = await buildPack({ projectDir, enabledPacks: ['lang-fr'], outputName: 'with-fr-only' });
  assert.ok(base.ok && fr.ok);

  const baseReader = await PackReader.load(join(projectDir, 'dist', 'base-only'));
  const frReader = await PackReader.load(join(projectDir, 'dist', 'with-fr-only'));

  // 同一个 ID，两边清单指向各自包目录下的同名文件
  assert.equal(baseReader.entry('tex-button').path, 'packs/base/assets/button.png');
  assert.equal(frReader.entry('tex-button').path, 'packs/lang-fr/assets/button.png');

  const baseBytes = await baseReader.readBytes('tex-button');
  const frBytes = await frReader.readBytes('tex-button');
  assert.notDeepEqual(baseBytes, frBytes);
  // 清单中的 sha256 与实际字节一致
  const { createHash } = await import('node:crypto');
  const hash = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');
  assert.equal(hash(baseBytes), baseReader.entry('tex-button').sha256);
  assert.equal(hash(frBytes), frReader.entry('tex-button').sha256);

  // 法语包独有 ID 在基础包里不可见
  assert.equal(baseReader.has('tex-flag-fr'), false);
  assert.equal(frReader.has('tex-flag-fr'), true);
  assert.throws(() => baseReader.entry('tex-flag-fr'), /不在当前包的加载映射中/);
});
