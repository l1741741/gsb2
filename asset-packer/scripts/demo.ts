#!/usr/bin/env node
/**
 * 端到端演示：用 examples/game-assets 样例项目走完需求的完整故事线。
 *
 *   1. （重新）生成确定性小样例素材；
 *   2. 检查全部 profile，展示预留的 combo-broken 如何精确报“引用停用包”；
 *   3. 打包玩家三种处境：仅基础包 / 新语言包 / 退回旧语言包（外加完整活动组合）；
 *   4. 模拟游戏按各自 manifest 读取同名 title.png，证明拿到正确字节；
 *   5. 重复生成的文件路径与清单次序/字节一致；
 *   6. 输出两组差异查询；
 *   7. 在临时副本里移动贴图目录，证明依赖方（场景清单）无需改动；
 *   8. 用临时夹具现场演示重复 ID / 类型冲突 / 缺失引用 / 循环引用诊断。
 *
 * 任何断言失败都会以非零码退出。`--build-only` 只执行 1–4 的打包部分。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  loadProject,
  resolveProfileById,
  buildPackage,
  verifyPackage,
  diffProfilesById,
  renderDiff,
  formatDiagnostics,
} from '../src/index.ts';
import { generateSampleAssets, DEFAULT_SAMPLE_PROJECT } from './generate-assets.ts';
import { Fixture, snapshotTree } from '../test/helpers.ts';

const BUILD_ONLY = process.argv.includes('--build-only');
const SAMPLE_ROOT = DEFAULT_SAMPLE_PROJECT;

function section(title: string): void {
  console.log(`\n${'='.repeat(72)}\n${title}\n${'='.repeat(72)}`);
}

function assert(cond: unknown, message: string): asserts cond {
  if (!cond) throw new Error(`演示断言失败：${message}`);
  console.log(`  ✔ ${message}`);
}

function sha256(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function pngSize(buf: Buffer): string {
  if (!buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return '非 PNG';
  return `${buf.readUInt32BE(16)}x${buf.readUInt32BE(20)}`;
}

function main(): void {
  section('0. 生成确定性样例素材（PNG 贴图 / WAV 音效）');
  const assets = generateSampleAssets(SAMPLE_ROOT);
  console.log(`  生成 ${assets.length} 个素材，例如：`);
  for (const a of assets.slice(0, 3)) console.log(`    ${a.relPath}  ${a.bytes}B  ${a.sha256.slice(0, 16)}…`);
  // 再生成一次，逐字节比对，证明生成器自身确定性。
  const again = generateSampleAssets(SAMPLE_ROOT);
  assert(
    JSON.stringify(again.map((a) => a.sha256)) === JSON.stringify(assets.map((a) => a.sha256)),
    '素材生成器重复运行产出逐字节相同文件',
  );

  const project = loadProject(SAMPLE_ROOT);
  console.log(`\n项目 ${project.config.id}，根目录 ${project.rootDir}`);

  section('1. 检查全部启用配置（含故意残缺的 combo-broken）');
  const statuses = new Map<string, boolean>();
  for (const id of project.profileIds) {
    const r = resolveProfileById(project, id);
    statuses.set(id, r.ok);
    const errors = r.diagnostics.filter((d) => d.severity === 'error').length;
    console.log(`  ${id.padEnd(16)} 资源 ${String(r.entries.length).padStart(2)} 个  错误 ${errors}  ${r.ok ? '✔ 合法' : '✖ 不合法'}`);
    if (id === 'combo-broken') {
      assert(!r.ok, 'combo-broken 必须被判定为不合法');
      console.log('\n' + formatDiagnostics(r.diagnostics));
      const d = r.diagnostics.find((x) => x.code === 'REFERENCE_TO_DISABLED_PACKAGE')!;
      assert(d.referenceIndex === 0 && d.reference === 'tex.event-bg', '残缺组合的错误精确定位到 scene.event 的 references[0]');
      assert(d.related?.[0]?.packageId === 'event-art', '诊断点名未启用的提供包 event-art');
    }
  }
  for (const id of ['base-only', 'lang-zh', 'lang-legacy', 'combo-complete']) {
    assert(statuses.get(id) === true, `合法配置 ${id} 检查通过`);
  }

  section('2. 打包玩家的三种处境 + 完整活动组合（原子输出到 examples/game-assets/dist）');
  const playerProfiles = ['base-only', 'lang-zh', 'lang-legacy'] as const;
  for (const id of [...playerProfiles, 'combo-complete']) {
    const resolved = resolveProfileById(project, id);
    const result = buildPackage(resolved);
    const verify = verifyPackage(result.outDir);
    assert(verify.ok, `打包 ${id} 且输出哈希校验通过（${verify.checked} 资源）`);
    console.log(`    -> ${path.relative(SAMPLE_ROOT, result.outDir)}/  (${result.entryCount} 资源, ${result.files.length} 文件)`);
  }

  section('3. 模拟游戏读包：三个配置里同名 files/tex/title.png 各自拿到正确字节');
  const expectedLabel: Record<string, string> = {
    'base-only': 'BASE',
    'lang-zh': 'ZH-CN',
    'lang-legacy': 'ZH-OLD',
  };
  const titleHashes = new Map<string, string>();
  for (const id of playerProfiles) {
    const outDir = path.join(project.outRoot, id);
    const manifest = JSON.parse(fs.readFileSync(path.join(outDir, 'manifest.json'), 'utf8')) as {
      resources: { id: string; path: string; sha256: string; sourcePackage: string }[];
    };
    const title = manifest.resources.find((r) => r.id === 'tex.title')!;
    const bytes = fs.readFileSync(path.join(outDir, title.path));
    const hash = sha256(bytes);
    titleHashes.set(id, hash);
    assert(hash === title.sha256, `${id} 映射 ${title.path} 的字节哈希与清单一致`);
    console.log(`  [${id.padEnd(11)}] provider=${title.sourcePackage.padEnd(14)} path=${title.path} ` +
      `png=${pngSize(bytes)} sha=${hash.slice(0, 20)}…  画面标签=${expectedLabel[id]}`);
  }
  assert(titleHashes.get('base-only') !== titleHashes.get('lang-zh'), '基础包与新语言包的同名贴图字节不同');
  assert(titleHashes.get('lang-zh') !== titleHashes.get('lang-legacy'), '新语言包与旧语言包的同名贴图字节不同');
  console.log('  结论：三个输出配置目录各自有 manifest 映射，同名文件不会串包，游戏按映射读取即可得到正确字节。');

  section('4. 重复生成确定性：路径集合、清单次序与全部文件哈希一致');
  for (const id of ['lang-zh', 'base-only'] as const) {
    const resolved = resolveProfileById(project, id);
    const first = buildPackage(resolved);
    const snap1 = snapshotTree(first.outDir);
    const manifestBytes1 = fs.readFileSync(first.manifestPath, 'utf8');
    const second = buildPackage(resolved); // 原地再打一次（原子交换）
    const snap2 = snapshotTree(second.outDir);
    const manifestBytes2 = fs.readFileSync(second.manifestPath, 'utf8');
    assert([...snap1.keys()].join('|') === [...snap2.keys()].join('|'), `${id} 两次生成的文件路径集合一致`);
    let same = true;
    for (const [rel, h] of snap1) if (snap2.get(rel) !== h) same = false;
    assert(same && manifestBytes1 === manifestBytes2, `${id} 两次生成的全部字节（含 manifest 次序/内容）完全一致`);
  }

  if (BUILD_ONLY) {
    console.log('\n--build-only 模式结束。');
    return;
  }

  section('5. 差异查询：base-only → lang-zh（加装新语言包）');
  console.log(renderDiff(diffProfilesById(project, 'base-only', 'lang-zh')));

  section('6. 差异查询：lang-zh → lang-legacy（退回旧语言包）');
  console.log(renderDiff(diffProfilesById(project, 'lang-zh', 'lang-legacy')));

  section('7. 资源文件移动目录但 ID 不变：临时副本中移动 title.png，依赖方零改动');
  const copyRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ap-move-demo-'));
  try {
    fs.cpSync(SAMPLE_ROOT, copyRoot, {
      recursive: true,
      filter: (src) => !src.split(path.sep).includes('dist'),
    });
    const oldTitle = path.join(copyRoot, 'packages/base/assets/textures/title.png');
    const newDir = path.join(copyRoot, 'packages/base/assets/ui');
    fs.mkdirSync(newDir, { recursive: true });
    fs.renameSync(oldTitle, path.join(newDir, 'title.png'));
    fs.rmdirSync(path.join(copyRoot, 'packages/base/assets/textures'));

    const baseManifestPath = path.join(copyRoot, 'packages/base/manifest.json');
    const baseManifest = JSON.parse(fs.readFileSync(baseManifestPath, 'utf8')) as {
      resources: { id: string; source: string }[];
    };
    const titleEntry = baseManifest.resources.find((r) => r.id === 'tex.title')!;
    titleEntry.source = 'assets/ui/title.png'; // 只改资源自己的 source
    fs.writeFileSync(baseManifestPath, JSON.stringify(baseManifest, null, 2) + '\n');
    // 注意：场景清单 packages/base/assets/scenes/main.scene.json 与包 manifest 中 scene.main.references 均未改动。

    const movedProject = loadProject(copyRoot);
    const moved = resolveProfileById(movedProject, 'base-only');
    assert(moved.ok, `移动后 base-only 仍合法：${formatDiagnostics(moved.diagnostics)}`);
    const tex = moved.byId.get('tex.title')!;
    assert(tex.sourceRel === 'assets/ui/title.png', '解析器读到新的 source 目录');
    assert(tex.outputPath === 'files/tex/title.png', '输出路径仍由稳定 ID 派生，保持不变');
    assert(
      JSON.stringify(moved.byId.get('scene.main')!.references) === JSON.stringify(['tex.title', 'sfx.click']),
      '场景对 tex.title 的引用关系一字未改',
    );
    const movedBuild = buildPackage(moved);
    const movedBytes = fs.readFileSync(path.join(movedBuild.outDir, 'files/tex/title.png'));
    // 副本中移动后的文件字节应与映射产出一致（证明字节随文件走、映射随 ID 走）。
    assert(sha256(movedBytes) === sha256(fs.readFileSync(path.join(newDir, 'title.png'))), '移动后的文件字节经映射原样产出');
    assert(verifyPackage(movedBuild.outDir).ok, '移动后打包校验通过');
    console.log('  结论：依赖方（scene.main）只引用 ID，文件目录迁移仅需更新提供方自己的 source。');
  } finally {
    fs.rmSync(copyRoot, { recursive: true, force: true });
  }

  section('8. 错误诊断全景：重复 ID / 类型冲突 / 引用停用包 / 循环引用');
  const fx = new Fixture('ap-adversarial-');
  try {
    fx.setup({
      packages: {
        base: {
          manifest: {
            schemaVersion: 1,
            id: 'base',
            resources: [
              { id: 'tex.dup', type: 'texture', source: 'd1.png' },
              { id: 'tex.dup', type: 'texture', source: 'd2.png' },
              { id: 'scene.cyc-a', type: 'scene', source: 'a.json', references: ['scene.cyc-b'] },
              { id: 'scene.cyc-b', type: 'scene', source: 'b.json', references: ['scene.cyc-a'] },
              { id: 'scene.ref-bad', type: 'scene', source: 'r.json', references: ['tex.disabled-only'] },
            ],
          },
          files: { 'd1.png': '1', 'd2.png': '2', 'a.json': '{}', 'b.json': '{}', 'r.json': '{}' },
        },
        extra: {
          resources: [{ id: 'tex.dup', type: 'audio', source: 'dup.wav' }],
          files: { 'dup.wav': 'audio' },
        },
        art: {
          resources: [{ id: 'tex.disabled-only', type: 'texture', source: 'x.png' }],
          files: { 'x.png': 'art' },
        },
      },
      profiles: { bad: ['base', 'extra'] }, // art 登记了但不启用
    });
    const r = fx.resolve('bad');
    console.log(formatDiagnostics(r.diagnostics));
    const codes = r.diagnostics.map((d) => d.code);
    for (const expected of ['DUPLICATE_RESOURCE_ID', 'TYPE_MISMATCH', 'CYCLE_REFERENCE', 'REFERENCE_TO_DISABLED_PACKAGE']) {
      assert(codes.includes(expected), `错误类型 ${expected} 被检出并给出归因`);
    }
    const cycle = r.diagnostics.find((d) => d.code === 'CYCLE_REFERENCE')!;
    assert(JSON.stringify(cycle.chain) === JSON.stringify(['scene.cyc-a', 'scene.cyc-b', 'scene.cyc-a']), '循环链路完整');
  } finally {
    fx.cleanup();
  }

  section('DEMO 完成：全部断言通过 ✔');
  console.log(`产物目录：${path.join(SAMPLE_ROOT, 'dist')}`);
  console.log('常用命令：');
  console.log('  npm test            运行 24 个 node:test 用例');
  console.log('  npm run typecheck   TypeScript 严格类型检查');
  console.log('  node src/cli.ts check --all');
  console.log('  node src/cli.ts diff lang-zh lang-legacy --json');
}

main();
