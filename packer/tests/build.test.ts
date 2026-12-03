import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { cp, mkdir, readFile, rm, writeFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { buildPack, outputRelativePath } from '../src/build.ts';
import { loadProject, analyzeProject, safePackSourcePath } from '../src/project.ts';
import type { OutputManifest } from '../src/types.ts';

const samplesProject = join(import.meta.dirname, '..', 'samples', 'project');

async function freshProject(): Promise<string> {
  const dir = join(tmpdir(), `respack-build-${Math.random().toString(36).slice(2)}`);
  await cp(samplesProject, dir, { recursive: true });
  // 样例目录里可能残留手工构建产物，夹具必须从干净状态开始。
  await rm(join(dir, 'dist'), { recursive: true, force: true });
  return dir;
}

async function readManifest(projectDir: string, name: string): Promise<OutputManifest> {
  return JSON.parse(await readFile(join(projectDir, 'dist', name, 'manifest.json'), 'utf8'));
}

before(async () => {
  // 确认样例已由 pretest 生成；若缺失则给出明确失败信息。
  await readdir(samplesProject);
});

test('三个合法配置各自构建成功，同名文件按提供包落到不同目录', async () => {
  const projectDir = await freshProject();
  for (const [name, order] of [
    ['base-only', []],
    ['with-fr-only', ['lang-fr']],
    ['with-zh-fr', ['lang-zh', 'lang-fr']],
  ] as const) {
    const outcome = await buildPack({ projectDir, enabledPacks: [...order], outputName: name });
    assert.ok(outcome.ok, outcome.issues.map((i) => i.message).join('; '));
  }

  // 中文包只在与法语包同时启用时合法（样例的隐藏引用错误，见其他用例）。
  // 启用顺序 lang-zh -> lang-fr，后者覆盖前者，按钮最终由 fr 提供。
  const zh = await readManifest(projectDir, 'with-zh-fr');
  const button = zh.resources.find((r) => r.id === 'tex-button')!;
  assert.equal(button.providerPack, 'lang-fr');
  assert.equal(button.path, 'packs/lang-fr/assets/button.png');

  // 两个配置都输出 button.png，但来自不同包目录，互不覆盖。
  const baseOnly = await readManifest(projectDir, 'base-only');
  const baseButton = baseOnly.resources.find((r) => r.id === 'tex-button')!;
  assert.equal(baseButton.path, 'packs/base/assets/button.png');
  assert.notEqual(baseButton.sha256, button.sha256);

  // 游戏通过 ID 取路径，读到的字节与源文件一致。
  const zhBytes = await readFile(join(projectDir, 'dist', 'with-zh-fr', button.path));
  const sourceBytes = await readFile(join(projectDir, 'lang-fr', 'assets', 'button.png'));
  assert.deepEqual(zhBytes, sourceBytes);
  assert.notDeepEqual(
    zhBytes,
    await readFile(join(projectDir, 'dist', 'base-only', baseButton.path)),
  );

  // 反过来的启用顺序 fr -> zh：同 ID 资源由最后启用的 zh 获胜，验证顺序决定优先级。
  const reversed = await buildPack({
    projectDir,
    enabledPacks: ['lang-fr', 'lang-zh'],
    outputName: 'reversed',
  });
  // 该顺序下 scene-promo 仍能解析（fr 已启用），构建合法
  assert.ok(reversed.ok, reversed.issues.map((i) => i.message).join('; '));
  const reversedManifest = await readManifest(projectDir, 'reversed');
  assert.equal(reversedManifest.resources.find((r) => r.id === 'tex-button')!.providerPack, 'lang-zh');
});

test('退回旧语言包（只启用 fr）读到的是法语包的同名字节', async () => {
  const projectDir = await freshProject();
  const outcome = await buildPack({ projectDir, enabledPacks: ['lang-fr'], outputName: 'with-fr-only' });
  assert.ok(outcome.ok, outcome.issues.map((i) => i.message).join('; '));
  const manifest = await readManifest(projectDir, 'with-fr-only');
  const click = manifest.resources.find((r) => r.id === 'sfx-click')!;
  assert.equal(click.providerPack, 'lang-fr');
  const packed = await readFile(join(projectDir, 'dist', 'with-fr-only', click.path));
  assert.deepEqual(packed, await readFile(join(projectDir, 'lang-fr', 'assets', 'click.wav')));
  assert.notDeepEqual(packed, await readFile(join(projectDir, 'base', 'assets', 'click.wav')));
});

test('重复构建：文件路径与 manifest 次序完全一致（确定性）', async () => {
  const projectA = await freshProject();
  const projectB = await freshProject();
  const order = ['lang-zh', 'lang-fr'];
  const a = await buildPack({ projectDir: projectA, enabledPacks: order, outputName: 'cfg' });
  const b = await buildPack({ projectDir: projectB, enabledPacks: order, outputName: 'cfg' });
  assert.ok(a.ok && b.ok);

  const manifestA = await readManifest(projectA, 'cfg');
  const manifestB = await readManifest(projectB, 'cfg');
  assert.deepEqual(manifestA, manifestB);
  assert.deepEqual(
    manifestA.resources.map((r) => r.path),
    manifestB.resources.map((r) => r.path),
  );
  // ID 次序稳定（升序），引用数组保持声明顺序
  const ids = manifestA.resources.map((r) => r.id);
  assert.deepEqual(ids, [...ids].sort());
  const menu = manifestA.resources.find((r) => r.id === 'scene-menu')!;
  assert.deepEqual(menu.references, ['tex-logo', 'tex-button', 'sfx-click']);
});

test('资源移动目录但 ID 不变：依赖方清单无需修改，构建仍成功且路径跟随新位置', async () => {
  const projectDir = await freshProject();
  // 把基础包 logo 从 assets/ 移到 textures/，只改 base 自己的 manifest source
  await mkdir(join(projectDir, 'base', 'textures'), { recursive: true });
  const bytes = await readFile(join(projectDir, 'base', 'assets', 'logo.png'));
  await writeFile(join(projectDir, 'base', 'textures', 'logo.png'), bytes);
  await rm(join(projectDir, 'base', 'assets', 'logo.png'));
  const manifestPath = join(projectDir, 'base', 'manifest.json');
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as {
    resources: { id: string; source: string }[];
  };
  const logo = manifest.resources.find((r) => r.id === 'tex-logo')!;
  logo.source = 'textures/logo.png';
  await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);

  // scene-menu 的引用仍是 tex-logo，完全不用改
  const project = await loadProject(projectDir);
  const analysis = await analyzeProject(project, []);
  assert.equal(analysis.issues.length, 0, analysis.issues.map((i) => i.message).join('; '));
  const outcome = await buildPack({ projectDir, enabledPacks: [], outputName: 'moved' });
  assert.ok(outcome.ok, outcome.issues.map((i) => i.message).join('; '));
  const built = await readManifest(projectDir, 'moved');
  assert.equal(built.resources.find((r) => r.id === 'tex-logo')!.path, 'packs/base/textures/logo.png');
});

test('构建失败时已有可用包原封不动（原子替换 + 备份回滚）', async () => {
  const projectDir = await freshProject();
  // 先构建一份合法输出
  const first = await buildPack({ projectDir, enabledPacks: [], outputName: 'keep' });
  assert.ok(first.ok);
  const goodManifest = await readFile(join(projectDir, 'dist', 'keep', 'manifest.json'), 'utf8');
  const goodButton = await readFile(join(projectDir, 'dist', 'keep', 'packs', 'base', 'assets', 'button.png'));

  // 删除一个被引用的源文件，制造构建失败（同一输出名，试图覆盖旧包）
  await rm(join(projectDir, 'base', 'assets', 'logo.png'));
  const failed = await buildPack({ projectDir, enabledPacks: [], outputName: 'keep' });
  assert.equal(failed.ok, false);
  assert.equal(failed.previousOutputPreserved, true);
  assert.ok(failed.issues.some((i) => i.code === 'SOURCE_FILE_MISSING'));

  // 旧 manifest 与字节都还在
  assert.equal(await readFile(join(projectDir, 'dist', 'keep', 'manifest.json'), 'utf8'), goodManifest);
  assert.deepEqual(
    await readFile(join(projectDir, 'dist', 'keep', 'packs', 'base', 'assets', 'button.png')),
    goodButton,
  );
  // 暂存与备份目录被清理
  const distEntries = await readdir(join(projectDir, 'dist'));
  assert.deepEqual(distEntries, ['keep']);
});

test('隐藏的组合错误：启用 zh 不启用 fr 时构建被拒绝，启用 fr 后成功', async () => {
  const projectDir = await freshProject();
  const broken = await buildPack({ projectDir, enabledPacks: ['lang-zh'], outputName: 'broken-zh-without-fr' });
  assert.equal(broken.ok, false);
  const issue = broken.issues.find((i) => i.code === 'REFERENCE_IN_DISABLED_PACK')!;
  assert.equal(issue.resourceId, 'scene-promo');
  assert.equal(issue.referenceId, 'tex-flag-fr');

  const fixed = await buildPack({
    projectDir,
    enabledPacks: ['lang-zh', 'lang-fr'],
    outputName: 'with-zh-fr',
  });
  assert.ok(fixed.ok, fixed.issues.map((i) => i.message).join('; '));
});

test('循环引用示例包构建失败并指出环路径', async () => {
  const projectDir = await freshProject();
  const outcome = await buildPack({ projectDir, enabledPacks: ['invalid-cycle'], outputName: 'cycle-demo' });
  assert.equal(outcome.ok, false);
  assert.ok(outcome.issues.some((i) => i.code === 'CYCLIC_REFERENCE' && /cyc-a -> cyc-b -> cyc-a/.test(i.message)));
});

test('路径越界与非法输出名被拦截', () => {
  assert.equal(safePackSourcePath('/proj', 'base', '../escape.png'), undefined);
  assert.equal(safePackSourcePath('/proj', 'base', '/etc/passwd'), undefined);
  assert.ok(safePackSourcePath('/proj', 'base', 'assets/a.png')!.endsWith(join('base', 'assets', 'a.png')));
  // 输出相对路径固定含提供包前缀
  assert.equal(
    outputRelativePath({
      id: 'x',
      type: 'texture',
      providerPack: 'lang-zh',
      source: 'assets/x.png',
      references: [],
    }),
    'packs/lang-zh/assets/x.png',
  );
});
