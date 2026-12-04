import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { loadProject } from '../src/project.ts';
import { resolveProfileById } from '../src/resolve.ts';
import { buildPackage, verifyPackage } from '../src/build.ts';
import { diffProfilesById } from '../src/diff.ts';
import { snapshotTree } from './helpers.ts';

const TOOL_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SAMPLE_ROOT = path.join(TOOL_ROOT, 'examples', 'game-assets');
const CLI_PATH = path.join(TOOL_ROOT, 'src', 'cli.ts');

function tmpDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function pngDimensions(buf: Buffer): { width: number; height: number } | null {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  if (!buf.subarray(0, 8).equals(sig)) return null;
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

test('样例项目可加载且 5 个 profile 齐全、排序确定', () => {
  const project = loadProject(SAMPLE_ROOT);
  assert.equal(project.config.basePackage, 'base');
  assert.deepEqual(project.profileIds, [
    'base-only',
    'combo-broken',
    'combo-complete',
    'lang-legacy',
    'lang-zh',
  ]);
  for (const record of project.packages.values()) {
    assert.deepEqual(record.diagnostics, [], `包 ${record.id} 不应有清单诊断：${JSON.stringify(record.diagnostics)}`);
  }
});

test('三个玩家配置与完整组合全部合法；预留的 combo-broken 精确报引用停用包', () => {
  const project = loadProject(SAMPLE_ROOT);
  for (const id of ['base-only', 'lang-zh', 'lang-legacy', 'combo-complete']) {
    const r = resolveProfileById(project, id);
    assert.equal(r.ok, true, `${id} 应合法：${JSON.stringify(r.diagnostics.map((d) => d.message), null, 2)}`);
  }

  const broken = resolveProfileById(project, 'combo-broken');
  assert.equal(broken.ok, false);
  const d = broken.diagnostics.find((x) => x.code === 'REFERENCE_TO_DISABLED_PACKAGE')!;
  assert.ok(d);
  assert.equal(d.resourceId, 'scene.event');
  assert.equal(d.packageId, 'event-2024');
  assert.equal(d.reference, 'tex.event-bg');
  assert.equal(d.referenceIndex, 0); // event.scene.json 的 resourceRefs[0]
  assert.equal(d.related?.[0]?.packageId, 'event-art');
  // 同一配置里 scene.event 的另一条引用 sfx.click 正常解析，不应产生诊断。
  assert.ok(!broken.diagnostics.some((x) => x.reference === 'sfx.click'));

  const complete = resolveProfileById(project, 'combo-complete');
  assert.ok(complete.byId.has('tex.event-bg'));
  assert.equal(complete.byId.get('tex.event-bg')!.providerPackageId, 'event-art');
});

test('三个配置打包后：同名 title.png 各走各的映射，字节与各自提供源一致且两两不同', () => {
  const project = loadProject(SAMPLE_ROOT);
  const work = tmpDir('ap-e2e-build-');
  try {
    const hashes = new Map<string, string>();
    for (const profileId of ['base-only', 'lang-zh', 'lang-legacy']) {
      const resolved = resolveProfileById(project, profileId);
      const outDir = path.join(work, profileId);
      const result = buildPackage(resolved, outDir);
      const verify = verifyPackage(outDir);
      assert.equal(verify.ok, true, JSON.stringify(verify.problems));

      const manifest = JSON.parse(fs.readFileSync(result.manifestPath, 'utf8')) as {
        resources: { id: string; path: string; sha256: string; sourcePackage: string }[];
      };
      const title = manifest.resources.find((r) => r.id === 'tex.title')!;
      const bytes = fs.readFileSync(path.join(outDir, title.path));
      const hash = crypto.createHash('sha256').update(bytes).digest('hex');
      assert.equal(hash, title.sha256);
      // 与解析器指向的提供包源文件字节一致（证明映射拿到的是该配置胜者的字节）。
      const entry = resolved.byId.get('tex.title')!;
      assert.equal(hash, entry.sha256);
      assert.equal(title.sourcePackage, entry.providerPackageId);
      const dims = pngDimensions(bytes);
      assert.deepEqual(dims, { width: 160, height: 72 });
      hashes.set(profileId, hash);
    }
    assert.notEqual(hashes.get('base-only'), hashes.get('lang-zh'));
    assert.notEqual(hashes.get('lang-zh'), hashes.get('lang-legacy'));
    assert.notEqual(hashes.get('base-only'), hashes.get('lang-legacy'));
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
});

test('游戏读取链：打包后的场景 JSON 按 ID 找到贴图，映射路径可读且哈希一致', () => {
  const project = loadProject(SAMPLE_ROOT);
  const work = tmpDir('ap-e2e-chain-');
  try {
    const resolved = resolveProfileById(project, 'lang-zh');
    const outDir = buildPackage(resolved, path.join(work, 'lang-zh')).outDir;
    const manifest = JSON.parse(fs.readFileSync(path.join(outDir, 'manifest.json'), 'utf8')) as {
      resources: { id: string; path: string; sha256: string; references: string[] }[];
    };
    const sceneEntry = manifest.resources.find((r) => r.id === 'scene.main')!;
    const scene = JSON.parse(fs.readFileSync(path.join(outDir, sceneEntry.path), 'utf8')) as {
      nodes: { type: string; textureId?: string; soundId?: string }[];
      resourceRefs: string[];
    };
    const sprite = scene.nodes.find((n) => n.type === 'sprite')!;
    assert.equal(sprite.textureId, 'tex.title');
    // 场景声明的依赖与清单 references 一致。
    assert.deepEqual(scene.resourceRefs, sceneEntry.references);
    for (const refId of sceneEntry.references) {
      const refEntry = manifest.resources.find((r) => r.id === refId)!;
      const abs = path.join(outDir, refEntry.path);
      assert.ok(fs.existsSync(abs), `依赖 ${refId} 的文件应存在：${refEntry.path}`);
      const hash = crypto.createHash('sha256').update(fs.readFileSync(abs)).digest('hex');
      assert.equal(hash, refEntry.sha256);
    }
    // 场景里按钮的音效同样能沿 ID 链读到 WAV。
    const button = scene.nodes.find((n) => n.type === 'button')!;
    assert.equal(button.soundId, 'sfx.click');
    const click = manifest.resources.find((r) => r.id === 'sfx.click')!;
    assert.ok(click.path.endsWith('.wav'));
    assert.equal(fs.readFileSync(path.join(outDir, click.path)).subarray(0, 4).toString('ascii'), 'RIFF');
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
});

test('样例重复打包确定性：两个输出目录文件清单与全部哈希一致', () => {
  const project = loadProject(SAMPLE_ROOT);
  const resolved = resolveProfileById(project, 'lang-zh');
  const work = tmpDir('ap-e2e-det-');
  try {
    const a = buildPackage(resolved, path.join(work, 'a'));
    const b = buildPackage(resolved, path.join(work, 'b'));
    const sa = snapshotTree(a.outDir);
    const sb = snapshotTree(b.outDir);
    assert.deepEqual([...sa.keys()].sort(), [...sb.keys()].sort());
    for (const [rel, hash] of sa) assert.equal(sb.get(rel), hash, rel);
    assert.equal(
      fs.readFileSync(path.join(a.outDir, 'manifest.json'), 'utf8'),
      fs.readFileSync(path.join(b.outDir, 'manifest.json'), 'utf8'),
    );
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
});

test('样例差异：base-only→lang-zh 与 lang-zh→lang-legacy 的新增/移除/换包/同内容', () => {
  const project = loadProject(SAMPLE_ROOT);
  const d1 = diffProfilesById(project, 'base-only', 'lang-zh');
  assert.equal(d1.summary.added, 1);
  assert.equal(d1.items.find((i) => i.id === 'tex.banner-zh')?.status, 'added');
  const title1 = d1.items.find((i) => i.id === 'tex.title')!;
  assert.equal(title1.providerChanged, true);
  assert.equal(title1.from?.packageId, 'base');
  assert.equal(title1.to?.packageId, 'lang-zh');
  assert.equal(title1.sameContent, false);
  assert.equal(d1.items.find((i) => i.id === 'scene.main')?.sameContent, true);

  const d2 = diffProfilesById(project, 'lang-zh', 'lang-legacy');
  assert.equal(d2.items.find((i) => i.id === 'tex.banner-zh')?.status, 'removed');
  assert.equal(d2.items.find((i) => i.id === 'tex.banner-legacy')?.status, 'added');
  const title2 = d2.items.find((i) => i.id === 'tex.title')!;
  assert.equal(title2.from?.packageId, 'lang-zh');
  assert.equal(title2.to?.packageId, 'lang-zh-legacy');
  assert.equal(title2.sameContent, false);
  assert.equal(d2.items.find((i) => i.id === 'scene.main')?.sameContent, true);
});

test('CLI 冒烟：list / check 残缺组合退出码与诊断 / diff / build --out', () => {
  const run = (args: string[]): { status: number; stdout: string; stderr: string } => {
    try {
      const stdout = execFileSync(process.execPath, [CLI_PATH, '--project', SAMPLE_ROOT, ...args], {
        encoding: 'utf8',
        maxBuffer: 1024 * 1024,
      });
      return { status: 0, stdout, stderr: '' };
    } catch (err) {
      const e = err as { status?: number; stdout?: string; stderr?: string };
      return { status: e.status ?? 1, stdout: e.stdout ?? '', stderr: e.stderr ?? '' };
    }
  };

  const list = run(['list']);
  assert.equal(list.status, 0, list.stderr);
  assert.match(list.stdout, /lang-zh/);
  assert.match(list.stdout, /combo-broken/);

  const broken = run(['check', 'combo-broken']);
  assert.equal(broken.status, 1);
  assert.match(broken.stdout, /REFERENCE_TO_DISABLED_PACKAGE/);
  assert.match(broken.stdout, /references\[0\] = "tex\.event-bg"/);
  assert.match(broken.stdout, /未启用包提供："event-art"/);

  const diff = run(['diff', 'base-only', 'lang-zh']);
  assert.equal(diff.status, 0, diff.stderr);
  assert.match(diff.stdout, /\+ tex\.banner-zh/);
  assert.match(diff.stdout, /提供包 base → lang-zh/);
  assert.match(diff.stdout, /scene\.main.*字节相同/s);

  const work = tmpDir('ap-e2e-cli-');
  try {
    const out = path.join(work, 'cli-built');
    const build = run(['build', 'base-only', '--out', out]);
    assert.equal(build.status, 0, build.stdout + build.stderr);
    assert.ok(fs.existsSync(path.join(out, 'manifest.json')));
    assert.ok(fs.existsSync(path.join(out, 'files', 'tex', 'title.png')));
    const verify = run(['verify', 'base-only', '--out', out]);
    assert.equal(verify.status, 0, verify.stdout + verify.stderr);
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
});
