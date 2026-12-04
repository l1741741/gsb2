import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { Fixture, snapshotTree } from './helpers.ts';
import { ToolError } from '../src/diagnostics.ts';
import { buildPackage, verifyPackage } from '../src/build.ts';
import { diffProfilesById } from '../src/diff.ts';
import { resolveProfile } from '../src/resolve.ts';
import { loadProfile } from '../src/project.ts';

function codes(diags: { code: string }[]): string[] {
  return diags.map((d) => d.code);
}

test('基础配置：生成按 ID 派生的确定性输出路径与哈希映射', () => {
  const fx = new Fixture();
  try {
    fx.setup({
      packages: {
        base: {
          resources: [
            { id: 'tex.title', type: 'texture', source: 'assets/textures/title.png' },
            { id: 'scene.main', type: 'scene', source: 'assets/scenes/main.json', references: ['tex.title'] },
          ],
          files: { 'assets/textures/title.png': Buffer.from('BASE-TITLE-BYTES'), 'assets/scenes/main.json': '{}' },
        },
      },
      profiles: { only: ['base'] },
    });
    const r = fx.resolve('only');
    assert.equal(r.ok, true, JSON.stringify(r.diagnostics, null, 2));
    assert.equal(r.entries.length, 2);
    const tex = r.byId.get('tex.title')!;
    assert.equal(tex.outputPath, 'files/tex/title.png');
    assert.equal(tex.providerPackageId, 'base');
    assert.equal(tex.replaced, false);
    assert.match(tex.sha256, /^[0-9a-f]{64}$/);
    const scene = r.byId.get('scene.main')!;
    assert.deepEqual(scene.references, ['tex.title']);

    const result = buildPackage(r);
    const manifest = JSON.parse(fs.readFileSync(path.join(result.outDir, 'manifest.json'), 'utf8'));
    assert.deepEqual(manifest.resources.map((x: { id: string }) => x.id), ['scene.main', 'tex.title']); // ID 排序
    assert.ok(fs.existsSync(path.join(result.outDir, 'files/tex/title.png')));
    assert.equal(verifyPackage(result.outDir).ok, true);
  } finally {
    fx.cleanup();
  }
});

test('启用顺序决定优先级：最后启用的同 ID 候选成为胜者', () => {
  const fx = new Fixture();
  try {
    fx.setup({
      packages: {
        base: { resources: [{ id: 'tex.x', type: 'texture', source: 'x.png' }], files: { 'x.png': 'BASE' } },
        a: { resources: [{ id: 'tex.x', type: 'texture', source: 'x.png' }], files: { 'x.png': 'PACK-A' } },
        b: { resources: [{ id: 'tex.x', type: 'texture', source: 'x.png' }], files: { 'x.png': 'PACK-B' } },
      },
      profiles: { order: ['base', 'a', 'b'], reverseish: ['base', 'b', 'a'] },
    });
    const r1 = fx.resolve('order');
    assert.equal(r1.byId.get('tex.x')!.providerPackageId, 'b');
    assert.equal(fs.readFileSync(r1.byId.get('tex.x')!.sourceAbs, 'utf8'), 'PACK-B');
    assert.equal(r1.byId.get('tex.x')!.candidates.length, 3);
    const r2 = fx.resolve('reverseish');
    assert.equal(r2.byId.get('tex.x')!.providerPackageId, 'a');
  } finally {
    fx.cleanup();
  }
});

test('同名文件在两个合法配置中经各自映射拿到不同正确字节', () => {
  const fx = new Fixture();
  try {
    fx.setup({
      packages: {
        base: { resources: [{ id: 'tex.title', type: 'texture', source: 'assets/title.png' }], files: { 'assets/title.png': 'BASE-SAME-NAME' } },
        zh: { resources: [{ id: 'tex.title', type: 'texture', source: 'assets/title.png' }], files: { 'assets/title.png': 'ZH-SAME-NAME' } },
        old: { resources: [{ id: 'tex.title', type: 'texture', source: 'assets/title.png' }], files: { 'assets/title.png': 'OLD-SAME-NAME' } },
      },
      profiles: { pBase: ['base'], pZh: ['base', 'zh'], pOld: ['base', 'old'] },
    });
    const dirs = new Map<string, string>();
    for (const p of ['pBase', 'pZh', 'pOld']) {
      const r = fx.resolve(p);
      assert.equal(r.ok, true);
      const out = buildPackage(r, path.join(fx.root, 'out', p)).outDir;
      dirs.set(p, out);
      const manifest = JSON.parse(fs.readFileSync(path.join(out, 'manifest.json'), 'utf8'));
      const entry = manifest.resources.find((x: { id: string }) => x.id === 'tex.title');
      const bytes = fs.readFileSync(path.join(out, entry.path), 'utf8');
      assert.equal(bytes, { pBase: 'BASE-SAME-NAME', pZh: 'ZH-SAME-NAME', pOld: 'OLD-SAME-NAME' }[p]);
    }
    // 三个输出目录里的相对路径完全相同（files/tex/title.png），但内容互不相同。
    for (const p of ['pBase', 'pZh', 'pOld']) {
      assert.ok(fs.existsSync(path.join(dirs.get(p)!, 'files/tex/title.png')));
    }
  } finally {
    fx.cleanup();
  }
});

test('包内重复 ID：报 DUPLICATE_RESOURCE_ID 并指出两处下标', () => {
  const fx = new Fixture();
  try {
    fx.addPackage('base', {
      manifest: {
        schemaVersion: 1,
        id: 'base',
        resources: [
          { id: 'tex.dup', type: 'texture', source: 'a.png' },
          { id: 'tex.other', type: 'texture', source: 'b.png' },
          { id: 'tex.dup', type: 'texture', source: 'c.png' },
        ],
      },
      files: { 'a.png': 'a', 'b.png': 'b', 'c.png': 'c' },
    });
    fx.writeProjectConfig();
    fx.addProfile('p', ['base']);
    const r = fx.resolve('p');
    const d = r.diagnostics.find((x) => x.code === 'DUPLICATE_RESOURCE_ID')!;
    assert.ok(d, '应有重复 ID 诊断');
    assert.match(d.message, /resources\[0\].*resources\[2\]/);
    assert.equal(d.resourceId, 'tex.dup');
    assert.equal(r.ok, false);
  } finally {
    fx.cleanup();
  }
});

test('跨包同 ID 类型不同：TYPE_MISMATCH 列出每个提供包与类型', () => {
  const fx = new Fixture();
  try {
    fx.setup({
      packages: {
        base: { resources: [{ id: 'thing', type: 'texture', source: 'a.png' }], files: { 'a.png': 'x' } },
        pack: { resources: [{ id: 'thing', type: 'audio', source: 'b.wav' }], files: { 'b.wav': 'y' } },
      },
      profiles: { p: ['base', 'pack'] },
    });
    const r = fx.resolve('p');
    const d = r.diagnostics.find((x) => x.code === 'TYPE_MISMATCH')!;
    assert.ok(d);
    assert.match(d.message, /base@order0=texture/);
    assert.match(d.message, /pack@order1=audio/);
    assert.equal(r.ok, false);
  } finally {
    fx.cleanup();
  }
});

test('启用列表引用未登记包：loadProfile 抛 ToolError 且带 PACKAGE_UNKNOWN', () => {
  const fx = new Fixture();
  try {
    fx.setup({ packages: { base: { resources: [] } }, profiles: { p: ['base', 'ghost'] } });
    assert.throws(
      () => fx.resolve('p'),
      (err: unknown) => err instanceof ToolError && codes(err.diagnostics).includes('PACKAGE_UNKNOWN'),
    );
  } finally {
    fx.cleanup();
  }
});

test('基础包缺失或不在第一位：分别报 BASE_NOT_ENABLED / BASE_NOT_FIRST', () => {
  const fx = new Fixture();
  try {
    fx.setup({
      packages: {
        base: { resources: [] },
        opt: { resources: [] },
      },
      profiles: { noBase: ['opt'], baseLast: ['opt', 'base'] },
    });
    const r1 = fx.resolve('noBase');
    assert.ok(r1.diagnostics.some((d) => d.code === 'BASE_NOT_ENABLED'));
    const r2 = fx.resolve('baseLast');
    assert.ok(r2.diagnostics.some((d) => d.code === 'BASE_NOT_FIRST'));
  } finally {
    fx.cleanup();
  }
});

test('声明的源文件不存在：SOURCE_MISSING 定位到资源与路径', () => {
  const fx = new Fixture();
  try {
    fx.setup({
      packages: {
        base: { resources: [{ id: 'tex.missing', type: 'texture', source: 'never.png' }], ensureSources: false }, // 故意不写文件
      },
      profiles: { p: ['base'] },
    });
    const r = fx.resolve('p');
    const d = r.diagnostics.find((x) => x.code === 'SOURCE_MISSING')!;
    assert.ok(d);
    assert.equal(d.resourceId, 'tex.missing');
    assert.match(d.message, /never\.png/);
    assert.equal(r.ok, false);
  } finally {
    fx.cleanup();
  }
});

test('引用了项目中不存在的 ID：MISSING_REFERENCE 说明是哪条引用', () => {
  const fx = new Fixture();
  try {
    fx.setup({
      packages: {
        base: {
          resources: [
            { id: 'scene.a', type: 'scene', source: 'a.json', references: ['tex.ok', 'tex.nope'] },
            { id: 'tex.ok', type: 'texture', source: 'ok.png' },
          ],
          files: { 'a.json': '{}', 'ok.png': 'ok' },
        },
      },
      profiles: { p: ['base'] },
    });
    const r = fx.resolve('p');
    const d = r.diagnostics.find((x) => x.code === 'MISSING_REFERENCE')!;
    assert.ok(d);
    assert.equal(d.resourceId, 'scene.a');
    assert.equal(d.reference, 'tex.nope');
    assert.equal(d.referenceIndex, 1); // references[1]
    assert.match(d.message, /references\[1\] = "tex\.nope"/);
  } finally {
    fx.cleanup();
  }
});

test('引用仅由未启用包提供的 ID：REFERENCE_TO_DISABLED_PACKAGE 点名提供包与引用下标', () => {
  const fx = new Fixture();
  try {
    fx.setup({
      packages: {
        base: { resources: [{ id: 'scene.main', type: 'scene', source: 'm.json', references: ['tex.secret'] }], files: { 'm.json': '{}' } },
        art: { resources: [{ id: 'tex.secret', type: 'texture', source: 'secret.png' }], files: { 'secret.png': 's' } },
      },
      profiles: { withoutArt: ['base'], withArt: ['base', 'art'] },
    });
    const bad = fx.resolve('withoutArt');
    const d = bad.diagnostics.find((x) => x.code === 'REFERENCE_TO_DISABLED_PACKAGE')!;
    assert.ok(d);
    assert.equal(d.referenceIndex, 0);
    assert.equal(d.reference, 'tex.secret');
    assert.equal(d.related?.[0]?.packageId, 'art');
    assert.match(d.message, /未启用包提供："art"/);

    const good = fx.resolve('withArt');
    assert.equal(good.ok, true, JSON.stringify(good.diagnostics));
    assert.equal(good.byId.get('tex.secret')!.providerPackageId, 'art');
  } finally {
    fx.cleanup();
  }
});

test('循环引用：CYCLE_REFERENCE 给出链路与闭合边下标（双向环与自环）', () => {
  const fx = new Fixture();
  try {
    fx.setup({
      packages: {
        base: {
          resources: [
            { id: 'scene.a', type: 'scene', source: 'a.json', references: ['scene.b'] },
            { id: 'scene.b', type: 'scene', source: 'b.json', references: ['scene.c', 'scene.a'] },
            { id: 'scene.c', type: 'scene', source: 'c.json', references: ['scene.c'] },
          ],
          files: { 'a.json': '{}', 'b.json': '{}', 'c.json': '{}' },
        },
      },
      profiles: { p: ['base'] },
    });
    const r = fx.resolve('p');
    const cycles = r.diagnostics.filter((d) => d.code === 'CYCLE_REFERENCE');
    // 双向环由 scene.b 的 references[1] 闭合；自环由 scene.c 的 references[0] 闭合。
    const twoWay = cycles.find((d) => d.resourceId === 'scene.b')!;
    assert.ok(twoWay);
    assert.deepEqual(twoWay.chain, ['scene.a', 'scene.b', 'scene.a']);
    assert.equal(twoWay.referenceIndex, 1);
    assert.equal(twoWay.reference, 'scene.a');
    const self = cycles.find((d) => d.resourceId === 'scene.c')!;
    assert.ok(self);
    assert.deepEqual(self.chain, ['scene.c', 'scene.c']);
    assert.equal(self.referenceIndex, 0);
    assert.equal(r.ok, false);
  } finally {
    fx.cleanup();
  }
});

test('profile 内重复启用同一包：PROFILE_DUPLICATE_PACKAGE', () => {
  const fx = new Fixture();
  try {
    fx.setup({ packages: { base: { resources: [] } }, profiles: { p: ['base', 'base'] } });
    const project = fx.load();
    assert.throws(
      () => loadProfile(project, 'p'),
      (err: unknown) => err instanceof ToolError && codes(err.diagnostics).includes('PROFILE_DUPLICATE_PACKAGE'),
    );
  } finally {
    fx.cleanup();
  }
});

test('差异查询：新增/移除/换提供包/同内容/引用变化', () => {
  const fx = new Fixture();
  try {
    fx.setup({
      packages: {
        base: {
          resources: [
            { id: 'tex.shared', type: 'texture', source: 'shared.png' },
            { id: 'scene.main', type: 'scene', source: 'm.json', references: ['tex.shared'] },
            { id: 'tex.base-only', type: 'texture', source: 'bo.png' },
          ],
          files: { 'shared.png': 'SAME-CONTENT', 'm.json': '{}', 'bo.png': 'bo' },
        },
        zh: {
          resources: [
            { id: 'tex.shared', type: 'texture', source: 'shared.png' }, // 同字节 -> sameContent
            { id: 'tex.zh-only', type: 'texture', source: 'zh.png' },
          ],
          files: { 'shared.png': 'SAME-CONTENT', 'zh.png': 'zh' },
        },
        old: {
          resources: [{ id: 'tex.shared', type: 'texture', source: 'shared.png' }],
          files: { 'shared.png': 'OLD-CONTENT' },
        },
      },
      profiles: { a: ['base'], b: ['base', 'zh'], c: ['base', 'old'] },
    });
    const project = fx.load();
    const report = diffProfilesById(project, 'a', 'b');
    assert.equal(report.summary.added, 1);
    assert.equal(report.items.find((i) => i.id === 'tex.zh-only')!.status, 'added');
    const shared = report.items.find((i) => i.id === 'tex.shared')!;
    assert.equal(shared.providerChanged, true); // base -> zh（虽然字节相同）
    assert.equal(shared.sameContent, true);
    const scene = report.items.find((i) => i.id === 'scene.main')!;
    assert.equal(scene.sameContent, true);
    // tex.base-only 由 base 提供，a=['base'] 与 b=['base','zh'] 都启用 base，故两边都在。
    const baseOnly = report.items.find((i) => i.id === 'tex.base-only')!;
    assert.equal(baseOnly.status, 'unchanged');
    assert.equal(baseOnly.sameContent, true);
    assert.equal(report.summary.removed, 0);

    const rollback = diffProfilesById(project, 'b', 'c');
    assert.equal(rollback.items.find((i) => i.id === 'tex.zh-only')!.status, 'removed');
    assert.equal(rollback.items.find((i) => i.id === 'tex.shared')!.sameContent, false);
    assert.equal(rollback.summary.providerChanged, 1);
  } finally {
    fx.cleanup();
  }
});

test('确定性：同一解析结果两次打包，文件路径与全部字节一致；manifest 次序固定', () => {
  const fx = new Fixture();
  try {
    fx.setup({
      packages: {
        base: {
          resources: [
            { id: 'tex.z', type: 'texture', source: 'z.png' },
            { id: 'tex.a', type: 'texture', source: 'a.png' },
            { id: 'scene.m', type: 'scene', source: 'm.json', references: ['tex.a', 'tex.z'] },
          ],
          files: { 'z.png': 'Z', 'a.png': 'A', 'm.json': '{}' },
        },
      },
      profiles: { p: ['base'] },
    });
    const r = fx.resolve('p');
    const out1 = buildPackage(r, path.join(fx.root, 'out1'));
    const out2 = buildPackage(r, path.join(fx.root, 'out2'));
    const snap1 = snapshotTree(out1.outDir);
    const snap2 = snapshotTree(out2.outDir);
    assert.deepEqual([...snap1.keys()].sort(), [...snap2.keys()].sort());
    for (const [rel, hash] of snap1) assert.equal(snap2.get(rel), hash, `文件 ${rel} 两次生成字节不一致`);

    const manifest1 = fs.readFileSync(path.join(out1.outDir, 'manifest.json'), 'utf8');
    const manifest2 = fs.readFileSync(path.join(out2.outDir, 'manifest.json'), 'utf8');
    assert.equal(manifest1, manifest2);
    const parsed = JSON.parse(manifest1);
    assert.deepEqual(parsed.resources.map((x: { id: string }) => x.id), ['scene.m', 'tex.a', 'tex.z']);
    // 不含时间戳/随机字段。
    assert.ok(!/generatedAt|timestamp|mtime/i.test(manifest1));
  } finally {
    fx.cleanup();
  }
});

test('失败保全已有可用包：非法配置打包抛错且旧输出字节不变', () => {
  const fx = new Fixture();
  try {
    fx.setup({
      packages: {
        base: { resources: [{ id: 'tex.ok', type: 'texture', source: 'ok.png' }], files: { 'ok.png': 'GOOD' } },
      },
      profiles: { p: ['base'] },
    });
    const good = fx.resolve('p');
    const out = buildPackage(good, path.join(fx.root, 'dist', 'p'));
    const before = snapshotTree(out.outDir);
    const manifestBefore = fs.readFileSync(out.manifestPath, 'utf8');

    // 把 profile 改成引用一个不存在的包组合（清单本身仍登记 base；新增一个坏包场景）。
    fx.addPackage('bad', {
      resources: [{ id: 'scene.bad', type: 'scene', source: 'bad.json', references: ['tex.ghost'] }],
      files: { 'bad.json': '{}' },
    });
    fx.writeProjectConfig(); // 重新登记（Fixture.registry 已含 base 与 bad）
    fx.addProfile('p', ['base', 'bad']);

    const broken = fx.resolve('p');
    assert.equal(broken.ok, false);
    assert.throws(() => buildPackage(broken, out.outDir), ToolError);

    const after = snapshotTree(out.outDir);
    assert.deepEqual([...after.keys()].sort(), [...before.keys()].sort());
    for (const [rel, hash] of before) assert.equal(after.get(rel), hash, `失败后旧包文件 ${rel} 被改动`);
    assert.equal(fs.readFileSync(out.manifestPath, 'utf8'), manifestBefore);
    assert.equal(verifyPackage(out.outDir).ok, true);
  } finally {
    fx.cleanup();
  }
});

test('源文件移动目录但 ID 不变：依赖方清单不改，输出映射路径与引用不变', () => {
  const fx = new Fixture();
  try {
    fx.setup({
      packages: {
        base: {
          resources: [
            { id: 'tex.title', type: 'texture', source: 'assets/old-dir/title.png' },
            { id: 'scene.main', type: 'scene', source: 'assets/scene/main.json', references: ['tex.title'] },
          ],
          files: {
            'assets/old-dir/title.png': 'MOVABLE-TITLE-BYTES',
            'assets/scene/main.json': JSON.stringify({ id: 'scene.main', resourceRefs: ['tex.title'] }),
          },
        },
      },
      profiles: { p: ['base'] },
    });

    const r1 = fx.resolve('p');
    const out1 = buildPackage(r1, path.join(fx.root, 'out-before'));
    const texBefore = r1.byId.get('tex.title')!;
    assert.equal(texBefore.outputPath, 'files/tex/title.png');
    const sceneManifestBefore = JSON.parse(
      fs.readFileSync(path.join(out1.outDir, 'files/scene/main.json'), 'utf8'),
    );
    assert.deepEqual(sceneManifestBefore.resourceRefs, ['tex.title']);

    // 移动源文件到新目录，并只更新资源自己的 source 字段；场景清单（references）不动。
    const oldAbs = fx.abs('packages/base/assets/old-dir/title.png');
    const newRel = 'packages/base/assets/ui/title.png';
    const newAbs = fx.abs(newRel);
    fs.mkdirSync(path.dirname(newAbs), { recursive: true });
    fs.renameSync(oldAbs, newAbs);
    fs.rmdirSync(path.dirname(oldAbs));

    const movedManifest = {
      schemaVersion: 1,
      id: 'base',
      resources: [
        { id: 'tex.title', type: 'texture', source: 'assets/ui/title.png' },
        { id: 'scene.main', type: 'scene', source: 'assets/scene/main.json', references: ['tex.title'] },
      ],
    };
    fx.rewritePackageManifest('base', movedManifest);

    const project2 = fx.load();
    const profile2 = loadProfile(project2, 'p');
    const r2 = resolveProfile(project2, profile2);
    assert.equal(r2.ok, true, JSON.stringify(r2.diagnostics, null, 2));
    const texAfter = r2.byId.get('tex.title')!;
    assert.equal(texAfter.sourceRel, 'assets/ui/title.png'); // 提供方自己的 source 更新了
    assert.equal(texAfter.outputPath, 'files/tex/title.png'); // 输出路径由 ID 决定，不变
    assert.deepEqual(r2.byId.get('scene.main')!.references, ['tex.title']); // 依赖方零改动

    const out2 = buildPackage(r2, path.join(fx.root, 'out-after'));
    const movedBytes = fs.readFileSync(path.join(out2.outDir, 'files/tex/title.png'), 'utf8');
    assert.equal(movedBytes, 'MOVABLE-TITLE-BYTES');
    assert.equal(verifyPackage(out2.outDir).ok, true);
  } finally {
    fx.cleanup();
  }
});

test('verifyPackage 能发现被篡改的字节', () => {
  const fx = new Fixture();
  try {
    fx.setup({
      packages: { base: { resources: [{ id: 'tex.x', type: 'texture', source: 'x.png' }], files: { 'x.png': 'ORIGINAL' } } },
      profiles: { p: ['base'] },
    });
    const out = buildPackage(fx.resolve('p'), path.join(fx.root, 'dist', 'p'));
    const target = path.join(out.outDir, 'files/tex/x.png');
    fs.writeFileSync(target, 'TAMPERED');
    const result = verifyPackage(out.outDir);
    assert.equal(result.ok, false);
    assert.ok(result.problems.some((p) => p.includes('sha256 不符')));
  } finally {
    fx.cleanup();
  }
});

test('B1 输出路径前缀冲突：多层点分 ID + 无扩展名源在解析期报 OUTPUT_PATH_CONFLICT', () => {
  const fx = new Fixture();
  try {
    fx.setup({
      packages: {
        base: {
          resources: [
            { id: 'data.foo', type: 'data', source: 'blob' },
            { id: 'data.foo.bar', type: 'data', source: 'bar.bin' },
          ],
          files: { blob: 'BLOB-BYTES', 'bar.bin': 'BAR-BYTES' },
        },
      },
      profiles: { p: ['base'] },
    });
    const r = fx.resolve('p');
    const d = r.diagnostics.find((x) => x.code === 'OUTPUT_PATH_CONFLICT')!;
    assert.ok(d, `应报输出路径冲突，实际诊断：${codes(r.diagnostics).join(',')}`);
    assert.match(d.message, /files\/data\/foo/);
    assert.equal(r.ok, false);
    assert.throws(() => buildPackage(r), ToolError); // build 在动输出前拒绝
  } finally {
    fx.cleanup();
  }
});

test('B2 非法引用 ID 只在清单校验阶段报一次 REFERENCE_ID_INVALID', () => {
  const fx = new Fixture();
  try {
    fx.addPackage('base', {
      manifest: {
        schemaVersion: 1,
        id: 'base',
        resources: [{ id: 'scene.a', type: 'scene', source: 'a.json', references: ['Bad-ID!'] }],
      },
      files: { 'a.json': '{}' },
    });
    fx.writeProjectConfig();
    fx.addProfile('p', ['base']);
    const r = fx.resolve('p');
    const invalid = r.diagnostics.filter((d) => d.code === 'REFERENCE_ID_INVALID');
    assert.equal(invalid.length, 1);
    assert.equal(invalid[0].reference, 'Bad-ID!');
    assert.equal(invalid[0].referenceIndex, 0);
    assert.equal(r.ok, false);
  } finally {
    fx.cleanup();
  }
});

test('profile 支持裸字符串数组写法', () => {
  const fx = new Fixture();
  try {
    fx.addPackage('base', {
      resources: [{ id: 'tex.x', type: 'texture', source: 'x.png' }],
      files: { 'x.png': 'X' },
    });
    fx.writeProjectConfig();
    fx.write('profiles/array-style.json', JSON.stringify(['base']));
    const project = fx.load();
    const profile = loadProfile(project, 'array-style');
    assert.deepEqual(profile.packages, ['base']);
    const r = resolveProfile(project, profile);
    assert.equal(r.ok, true, JSON.stringify(r.diagnostics));
  } finally {
    fx.cleanup();
  }
});

test('basePackage 未登记时 loadProject 直接报 PROJECT_CONFIG_INVALID', () => {
  const fx = new Fixture();
  try {
    fx.addPackage('base', { resources: [] });
    // 显式把 basePackage 指向不存在的登记键。
    fx.writeJson('asset-project.json', {
      schemaVersion: 1,
      id: 'fixture-project',
      basePackage: 'core',
      profilesDir: 'profiles',
      outDir: 'dist',
      packages: { base: { manifest: 'packages/base/manifest.json' } },
    });
    assert.throws(
      () => fx.load(),
      (err: unknown) => err instanceof ToolError && codes(err.diagnostics).includes('PROJECT_CONFIG_INVALID'),
    );
  } finally {
    fx.cleanup();
  }
});
