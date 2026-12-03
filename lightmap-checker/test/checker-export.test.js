import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

import { runSample, loadSampleRaw, PACKAGE_ROOT } from './helpers.js';
import { buildUvExport } from '../src/checker.js';
import { renderCsv, renderMarkdown } from '../src/report.js';
import { buildPreviewHtml } from '../src/preview-html.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const CLI = resolve(PACKAGE_ROOT, 'src', 'cli.js');

test('示例结果汇总符合演示设计', async () => {
  const r = await runSample();
  assert.equal(r.summary.moduleCount, 9);
  assert.equal(r.summary.validModuleCount, 7);
  assert.equal(r.summary.instanceCount, 17);
  assert.equal(r.summary.placedCount, 13);
  assert.equal(r.summary.unplacedCount, 2);
  assert.equal(r.summary.blockedCount, 2);
  assert.equal(r.summary.sheetUsedCount, 2);
  assert.equal(r.summary.densityFailCount, 1);
  assert.equal(r.summary.errorIssueCount, 4);

  const unplacedIds = r.unplaced.map((u) => u.instanceId).sort();
  assert.deepEqual(unplacedIds, ['inst-hall-07', 'inst-hall-08']);
  assert.ok(r.unplaced.every((u) => u.reason === 'sheet-capacity'));

  const fail = r.density.find((d) => d.status === 'fail');
  assert.equal(fail.instanceId, 'inst-trim-detail');
  assert.equal(fail.measuredTpm, 60);
  assert.ok(Math.abs(fail.deviationPct - -6.25) < 0.01);
  assert.ok(fail.cause && fail.suggestion);
});

test('两个同源实例分别有图幅编号与独立新 UV，原始 UV 原值保留', async () => {
  const r = await runSample();
  const raw = await loadSampleRaw();
  const wideModule = raw.modules.find((m) => m.id === 'bevel-wall-wide');
  const expectedOrig = wideModule.vertices.map((v) => v.uv);

  const south = r.instances.find((i) => i.instanceId === 'inst-twin-south');
  const north = r.instances.find((i) => i.instanceId === 'inst-twin-north');
  assert.equal(south.status, 'placed');
  assert.equal(north.status, 'placed');
  assert.ok(Number.isInteger(south.sheetNumber) && south.sheetNumber >= 1);
  assert.ok(Number.isInteger(north.sheetNumber) && north.sheetNumber >= 1);

  for (const rec of [south, north]) {
    assert.equal(rec.vertices.length, 4);
    rec.vertices.forEach((v, k) => {
      assert.deepEqual(v.originalUv, expectedOrig[k]); // 原始 UV 逐值未改
      assert.ok(Array.isArray(v.lightmapUv) && v.lightmapUv.length === 2);
      assert.ok(v.lightmapUv[0] >= 0 && v.lightmapUv[0] <= 1);
      assert.ok(v.lightmapUv[1] >= 0 && v.lightmapUv[1] <= 1);
      assert.ok(Array.isArray(v.atlasPixel));
    });
  }
  // 不同摆放位置 → 新 UV 不相同（可分别烘焙）
  const uvKey = (rec) => rec.vertices.map((v) => v.lightmapUv.join(',')).join('|');
  assert.notEqual(uvKey(south), uvKey(north));
});

test('旋转实例的顶点与轮廓顺序一一对应且变换正确', async () => {
  const r = await runSample();
  const gate = r.sheets[0].islands.find((i) => i.instanceId === 'inst-gate-entry');
  assert.equal(gate.packRotationDeg, 90);
  assert.equal(gate.vertices.length, 5);
  assert.equal(gate.contour.length, 5);
  // v0 规范角点 (0,0) 经 90° 旋转到旋转盒右上角 (384,0)，再加 placement (520,4)
  assert.deepEqual(gate.contour[0], [904, 4]);
  // 每个导出顶点的 atlasPixel 与 contour 同序同源
  gate.vertices.forEach((v, k) => assert.deepEqual(v.atlasPixel, gate.contour[k]));
  // 顶点 id 顺序与输入轮廓一致
  assert.deepEqual(gate.vertices.map((v) => v.vertexId), ['v0', 'v1', 'v2', 'v3', 'v4']);
});

test('lightmap-uv 导出对象结构完整', async () => {
  const r = await runSample();
  const exp = buildUvExport(r);
  assert.equal(exp.format, 'lightmap-uv-export/v1');
  assert.equal(exp.atlases.length, 2);
  assert.equal(exp.atlases[0].sheetNumber, 1);
  assert.equal(exp.instances.length, 15); // 13 排下 + 2 未排下（坏实例不在内）
  const placed = exp.instances.filter((i) => i.status === 'placed');
  assert.equal(placed.length, 13);
  assert.ok(placed.every((i) => i.sheetNumber >= 1 && i.vertices.every((v) => v.lightmapUv)));
  assert.equal(exp.unplaced.length, 2);
});

test('CSV 带 BOM、表头齐全且逐顶点行数正确', async () => {
  const r = await runSample();
  const csv = renderCsv(r);
  assert.equal(csv.charCodeAt(0), 0xfeff); // UTF-8 BOM
  const lines = csv.slice(1).split('\r\n').filter((l) => l.length > 0); // 去掉首字符 BOM
  assert.ok(lines[0].startsWith('instanceId,moduleId,label,instanceStatus,sheetNumber'));
  const expectedRows = r.instances.reduce((n, rec) => n + rec.vertices.length, 0);
  assert.equal(lines.length - 1, expectedRows); // 表头 + 每顶点一行
  assert.ok(csv.includes('inst-twin-south'));
  assert.ok(csv.includes('inst-twin-north'));
  assert.ok(csv.includes('60')); // 密度实测列
});

test('Markdown 报告包含结论、密度定位、未排下与输入问题章节', async () => {
  const r = await runSample();
  const md = renderMarkdown(r);
  for (const token of [
    '# 光照图 UV 排布检查报告',
    '## 1. 检查结论',
    '## 5. 密度检查',
    '## 6. 未排下图块',
    '## 7. 输入校验问题',
    '## 8. 顶点新 UV 明细',
    'inst-hall-07', 'inst-hall-08',
    'zero-area', 'unresolved-vertex',
    'inst-trim-detail', 'inst-gate-entry',
    'inst-twin-south', 'inst-twin-north',
    '原始 UV',
  ]) {
    assert.ok(md.includes(token), `报告缺少 ${token}`);
  }
});

test('preview.html 自包含内嵌结果与查看器代码', async () => {
  const r = await runSample();
  const { readFile: rf } = await import('node:fs/promises');
  const css = await rf(resolve(PACKAGE_ROOT, 'web', 'styles.css'), 'utf8');
  const viewerJs = await rf(resolve(PACKAGE_ROOT, 'web', 'viewer.js'), 'utf8');
  const html = buildPreviewHtml(r, { css, viewerJs });
  assert.ok(html.startsWith('<!doctype html>'));
  assert.ok(html.includes('window.__PACK_RESULT__'));
  assert.ok(html.includes('mountViewer'));
  assert.ok(html.includes('inst-gate-entry'));
  assert.ok(html.includes('lm-canvas'));
  // 内联脚本不应残留 ESM export 关键字
  const inline = html.match(/<script type="module">([\s\S]*?)<\/script>/)?.[1] ?? '';
  assert.ok(!/^export\s+/m.test(inline));
});

test('CLI 端到端：写出全部交付文件；--strict 对演示数据返回 2；--help 返回 0', async () => {
  const dir = await mkdtemp(join(process.env.TMPDIR || tmpdir(), 'lm-checker-e2e-'));
  const out = join(dir, 'out');
  const sample = resolve(PACKAGE_ROOT, 'examples', 'sample-input.json');

  const run = (extra = []) => spawnSync(process.execPath, [CLI, '--input', sample, '--out', out, ...extra], {
    encoding: 'utf8',
  });

  const ok = run();
  assert.equal(ok.status, 0, `CLI 应成功:\n${ok.stderr}\n${ok.stdout}`);
  for (const name of ['preview.html', 'pack-result.json', 'lightmap-uv.json', 'lightmap-uv.csv', 'report.md']) {
    const st = await stat(join(out, name));
    assert.ok(st.size > 100, `${name} 应非空`);
  }
  const exported = JSON.parse(await readFile(join(out, 'lightmap-uv.json'), 'utf8'));
  assert.equal(exported.format, 'lightmap-uv-export/v1');
  const html = await readFile(join(out, 'preview.html'), 'utf8');
  assert.ok(html.includes('window.__PACK_RESULT__') && html.includes('inst-hall-07'));

  const strict = run(['--strict']);
  assert.equal(strict.status, 2, '演示数据含未排下/错误/超差，strict 应返回 2');
  assert.match(strict.stderr, /--strict/);

  const help = spawnSync(process.execPath, [CLI, '--help'], { encoding: 'utf8' });
  assert.equal(help.status, 0);
  assert.ok(help.stdout.includes('--input'));
});
