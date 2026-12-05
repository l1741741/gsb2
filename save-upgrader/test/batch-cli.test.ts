import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { runBatch } from '../src/index.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const pkgRoot = path.resolve(here, '..');
const fixtures = path.join(pkgRoot, 'samples', 'fixtures');
const cli = path.join(pkgRoot, 'src', 'cli.ts');
const tmp = await mkdtemp(path.join(process.env.TMPDIR || os.tmpdir(), 'save-upgrader-batch-test-'));

async function listJsonFiles(dir: string): Promise<string[]> {
  const out: string[] = [];
  const walk = async (d: string, prefix: string) => {
    for (const name of await readdir(d)) {
      const full = path.join(d, name);
      const rel = prefix ? `${prefix}/${name}` : name;
      const st = await (await import('node:fs/promises')).stat(full);
      if (st.isDirectory()) await walk(full, rel);
      else if (name.endsWith('.json')) out.push(rel);
    }
  };
  await walk(dir, '');
  return out.sort();
}

function runCli(args: string[]) {
  return spawnSync(process.execPath, [cli, ...args], {
    cwd: pkgRoot,
    encoding: 'utf8',
    timeout: 60_000,
  });
}

test('预览批次：7 份样张状态计数正确且不写任何文件', async () => {
  const before = await listJsonFiles(fixtures);
  const outcome = await runBatch([fixtures], { confirm: false });
  const s = outcome.summary;
  assert.equal(s.total, 7);
  assert.equal(s.migrated, 3);
  assert.equal(s.latest, 1);
  assert.equal(s.reviewRequired, 1);
  assert.equal(s.invalid, 2);

  const after = await listJsonFiles(fixtures);
  assert.deepEqual(after, before, '预览不得在输入目录新增/改动 JSON 文件');
});

test('确认导出批次：干净档进 saves/，全部报告进 reports/，待核对档不进 saves/', async () => {
  const outDir = path.join(tmp, 'export-api');
  const outcome = await runBatch([fixtures], { confirm: true, outDir });
  const s = outcome.summary;
  assert.equal(s.savesWritten, 4);
  assert.equal(s.reportsWritten, 7);

  const saves = (await readdir(path.join(outDir, 'saves'))).sort();
  const reports = (await readdir(path.join(outDir, 'reports'))).sort();
  assert.equal(saves.length, 4);
  assert.equal(reports.length, 7);
  assert.ok(!saves.some((f) => f.includes('unresolved')));
  assert.ok(saves.some((f) => f.includes('scenario-normal__save-v1')));
  assert.ok(saves.some((f) => f.includes('scenario-merge-overflow')));

  const summary = JSON.parse(await readFile(path.join(outDir, 'summary.json'), 'utf8'));
  assert.equal(summary.summary.total, 7);

  // 坏档报告可读且标注 invalid 与具体原因。
  const broken = JSON.parse(
    await readFile(path.join(outDir, 'reports', 'bad__save-broken.report.json'), 'utf8'),
  );
  assert.equal(broken.status, 'invalid');
  assert.match(broken.error, /JSON|Unexpected|解析/i);
  const schemaBad = JSON.parse(
    await readFile(path.join(outDir, 'reports', 'bad__save-bad-schema.report.json'), 'utf8'),
  );
  assert.equal(schemaBad.status, 'invalid');
  assert.match(schemaBad.error, /inventory|checkpoints/);

  // 待核对报告包含多条缺口明细。
  const review = JSON.parse(
    await readFile(path.join(outDir, 'reports', 'scenario-unresolved__save-v1.report.json'), 'utf8'),
  );
  assert.equal(review.status, 'review_required');
  assert.ok(review.gaps.length >= 8);
});

test('CLI preview 默认退出 0 并打印批次表；--strict 对含问题批次退出 3', () => {
  const preview = runCli(['preview', fixtures]);
  assert.equal(preview.status, 0, preview.stderr);
  assert.match(preview.stdout, /存档升版批次预览/);
  assert.match(preview.stdout, /REVIEW/);
  assert.match(preview.stdout, /INVALID/);
  assert.match(preview.stdout, /TEST-UNRESOLVED|scenario-unresolved/);

  const strict = runCli(['preview', '--strict', fixtures]);
  assert.equal(strict.status, 3, strict.stdout + strict.stderr);

  // 单跑无解样张 + strict 也返回 3，且报告正文含影响说明。
  const single = runCli([
    'preview', '--strict',
    path.join(fixtures, 'scenario-unresolved', 'save-v1.json'),
  ]);
  assert.equal(single.status, 3);
  assert.match(single.stdout, /多种可能映射/);
  assert.match(single.stdout, /不会把它作为成功升版档导出/);

  // 单跑正常样张退出 0。
  const normal = runCli(['preview', path.join(fixtures, 'scenario-normal', 'save-v1.json')]);
  assert.equal(normal.status, 0, normal.stderr);
  assert.match(normal.stdout, /升版成功/);
});

test('CLI --json 预览输出可解析的报告数组', () => {
  const res = runCli(['preview', '--json', path.join(fixtures, 'scenario-merge-overflow', 'save-v1.json')]);
  assert.equal(res.status, 0, res.stderr);
  const docs = JSON.parse(res.stdout);
  assert.equal(docs.length, 1);
  assert.equal(docs[0].report.status, 'migrated');
  assert.equal(docs[0].report.summary.quantityPending, 6);
  assert.equal(docs[0].report.inventory.quantityOverflowPending, 6);
});

test('CLI export 端到端：写出产物，且对导出的 v3 目录再跑不重复发奖、内容不变', async () => {
  const out1 = path.join(tmp, 'cli-export-1');
  const r1 = runCli(['export', '--out', out1, fixtures]);
  assert.equal(r1.status, 0, r1.stderr + r1.stdout);
  assert.match(r1.stdout, /导出完成/);

  const savesDir = path.join(out1, 'saves');
  const exportedSaves = (await readdir(savesDir)).filter((f) => f.endsWith('.json')).sort();
  assert.equal(exportedSaves.length, 4);

  // 把第一次导出的 saves/ 当作输入再导出一次：全部已是最新，数量与内容不变。
  const out2 = path.join(tmp, 'cli-export-2');
  const r2 = runCli(['export', '--out', out2, savesDir, '--strict']);
  // 全部 latest → strict 也应退出 0。
  assert.equal(r2.status, 0, r2.stderr + r2.stdout);
  const summary2 = JSON.parse(await readFile(path.join(out2, 'summary.json'), 'utf8'));
  assert.equal(summary2.summary.latest, 4);
  assert.equal(summary2.summary.migrated, 0);

  for (const name of exportedSaves) {
    const original = JSON.parse(await readFile(path.join(savesDir, name), 'utf8'));
    const secondFiles = await readdir(path.join(out2, 'saves'));
    assert.equal(secondFiles.length, 4);
    const secondContents = await Promise.all(
      secondFiles.map((f) => readFile(path.join(out2, 'saves', f), 'utf8').then((t) => JSON.parse(t))),
    );
    assert.ok(
      secondContents.some((c) => JSON.stringify(c) === JSON.stringify(original)),
      `二次导出应包含与 ${name} 完全一致的最新档`,
    );
  }

  await rm(tmp, { recursive: true, force: true });
});
