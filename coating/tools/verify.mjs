// 完整验证：
//   1) 运行浏览器/Node 共用的 runSelfCheck（已知面积、边界、拓扑、换视角、选区往返）；
//   2) 从磁盘 samples/*.castmesh.json 重新建模并复算每个场景（验证提交的样例文件本身）；
//   3) 输出 VERIFICATION.md 证据报告；任一失败则退出码 1。
// 运行：npm run verify
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runSelfCheck, selfCheckSummary } from '../src/core/selfcheck.js';
import { buildSampleDescriptors } from '../src/core/samples.js';
import { createModel, resolveSeed } from '../src/core/model.js';
import { Selection, floodRegion, computeStats, statsSignature } from '../src/core/selection.js';
import { createCamera, frameCamera, projectPoint, screenRay } from '../src/core/camera.js';
import { pickFace } from '../src/core/picking.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

function approx(got, expected) {
  return Number.isFinite(got) && Math.abs(got - expected) <= 1e-6 + 1e-7 * Math.max(1, Math.abs(expected));
}

// 与 selfcheck 相同的密集视角证据收集（报告用）。
function viewEvidence(model, seed, options) {
  const cam = createCamera();
  frameCamera(cam, model, 1280, 800);
  const node = model.nodeById.get(seed.nodeId);
  const c = [node.faceCentroid[seed.face * 3], node.faceCentroid[seed.face * 3 + 1], node.faceCentroid[seed.face * 3 + 2]];
  const sigs = new Set();
  let hits = 0;
  for (let iy = 0; iy < 32; iy++) {
    cam.yaw = (iy / 32) * Math.PI * 2 + 0.17;
    for (const pitch of [-1.15, -0.7, -0.3, 0.05, 0.4, 0.75, 1.05, 1.3]) {
      cam.pitch = pitch;
      const proj = projectPoint(cam, c, 1280, 800);
      if (!proj) continue;
      const ray = screenRay(cam, proj.x, proj.y, 1280, 800);
      const hit = pickFace(model, ray);
      if (!hit || hit.nodeId !== seed.nodeId || hit.face !== seed.face) continue;
      hits++;
      const keys = floodRegion(model, seed.nodeId, seed.face, options);
      sigs.add(statsSignature(computeStats(model, new Selection(model, keys))));
    }
  }
  return { hits, distinctSignatures: sigs.size };
}

const results = runSelfCheck();
const summary = selfCheckSummary(results);

const tableRows = [];
const fileRows = [];
let fileFailures = 0;

for (const sample of buildSampleDescriptors()) {
  // 内存描述符场景复算（报告表）。
  const model = createModel(sample.descriptor);
  for (const sc of sample.scenarios) {
    let measured;
    let view = null;
    if (sc.mode === 'all') {
      const sel = Selection.empty(model);
      sel.selectAll();
      measured = computeStats(model, sel);
    } else {
      const seed = resolveSeed(model, sc.seed);
      const keys = floodRegion(model, seed.nodeId, seed.face, sc.options);
      measured = computeStats(model, new Selection(model, keys));
      view = viewEvidence(model, seed, sc.options);
    }
    const areaOk = approx(measured.areaUnit2, sc.expected.area);
    const lenOk = approx(measured.boundaryLengthUnit, sc.expected.boundary ?? 0);
    const countOk = sc.expected.faceCount === undefined || measured.faceCount === sc.expected.faceCount;
    const ok = areaOk && lenOk && countOk && (!view || (view.hits >= 6 && view.distinctSignatures === 1));
    if (!ok) fileFailures++;
    tableRows.push({
      sample: sample.id, scenario: sc.id,
      faces: measured.faceCount, expFaces: sc.expected.faceCount ?? '—',
      areaExp: sc.expected.area, areaGot: measured.areaUnit2,
      lenExp: sc.expected.boundary ?? 0, lenGot: measured.boundaryLengthUnit,
      views: view ? `${view.hits} 视角 / ${view.distinctSignatures} 签名` : '全选',
      ok, note: sc.note ?? '',
    });
  }

  // 磁盘样例文件重建复算。
  const file = join(root, 'samples', `${sample.id}.castmesh.json`);
  const doc = JSON.parse(readFileSync(file, 'utf8'));
  const fileModel = createModel(doc);
  for (const sc of sample.scenarios) {
    let stats;
    if (sc.mode === 'all') {
      const sel = Selection.empty(fileModel); sel.selectAll();
      stats = computeStats(fileModel, sel);
    } else {
      const seed = resolveSeed(fileModel, sc.seed);
      stats = computeStats(fileModel, new Selection(fileModel, floodRegion(fileModel, seed.nodeId, seed.face, sc.options)));
    }
    const ok = approx(stats.areaUnit2, sc.expected.area) && approx(stats.boundaryLengthUnit, sc.expected.boundary ?? 0);
    fileRows.push({ sample: sample.id, scenario: sc.id, ok, area: stats.areaUnit2, boundary: stats.boundaryLengthUnit });
    if (!ok) fileFailures++;
  }
}

const failedChecks = results.filter((r) => !r.ok);
const allOk = summary.allPassed && fileFailures === 0;

const md = [];
md.push('# 涂装面积估算器 · 样例验证报告');
md.push('');
md.push(`- 生成时间：${new Date().toISOString()}`);
md.push(`- 自检断言：**${summary.passed}/${summary.total} 通过**`);
md.push(`- 磁盘样例文件复算：${fileRows.filter((r) => r.ok).length}/${fileRows.length} 场景与解析已知值一致`);
md.push(`- 总体结论：${allOk ? '✅ 全部通过' : '❌ 存在失败'}`);
md.push('');
md.push('## 1. 已知面积 / 边界长度对照（含换视角不变性）');
md.push('');
md.push('| 样例 | 场景 | 面数(期望) | 期望面积 mm² | 实测面积 mm² | 期望边界 mm | 实测边界 mm | 多视角证据 | 结论 |');
md.push('| --- | --- | --- | ---: | ---: | ---: | ---: | --- | :--: |');
for (const r of tableRows) {
  md.push(`| ${r.sample} | ${r.scenario} | ${r.faces}(${r.expFaces}) | ${r.areaExp.toFixed(4)} | ${r.areaGot.toFixed(6)} | ${r.lenExp.toFixed(4)} | ${r.lenGot.toFixed(6)} | ${r.views} | ${r.ok ? '✅' : '❌'} |`);
}
md.push('');
md.push('每个泛洪场景在 32 方位角 × 8 俯仰角 = 256 个候选视角中，对射线首先命中起始面的视角执行同一套');
md.push('「拾取 → 泛洪 → 统计」管线；表中“N 视角 / 1 签名”表示 N 个可点中起始面的视角得到完全相同的统计签名，');
md.push('即结果与观看角度无关。');
md.push('');
md.push('## 2. 样例设计与解析值依据');
md.push('');
for (const sample of buildSampleDescriptors()) {
  md.push(`### ${sample.title}（\`${sample.id}\`）`);
  md.push(`> ${sample.descriptor.description}`);
  for (const sc of sample.scenarios) {
    if (sc.note) md.push(`- **${sc.name}**：${sc.note}`);
  }
  const tt = sample.expectTopology ?? {};
  md.push(`- 拓扑预期：非流形边 ${tt.nonManifoldEdges ?? '—'}、顶点接触 ${tt.vertexContacts ?? '—'}、三角面 ${tt.totalFaces ?? '—'}。`);
  md.push('');
}
md.push('## 3. 自检断言明细');
md.push('');
for (const r of results) {
  md.push(`- ${r.ok ? '✅' : '❌'} **[${r.group}]** ${r.name}${r.detail ? ` — ${r.detail}` : ''}`);
}
md.push('');
writeFileSync(join(root, 'VERIFICATION.md'), `${md.join('\n')}\n`, 'utf8');

console.log(`selfcheck: ${summary.passed}/${summary.total} passed`);
console.log(`sample-file recompute: ${fileRows.filter((r) => r.ok).length}/${fileRows.length} scenarios`);
if (failedChecks.length) {
  console.log('FAILED CHECKS:');
  for (const r of failedChecks) console.log(`  - [${r.group}] ${r.name} :: ${r.detail}`);
}
if (fileFailures) console.log(`file/table failures: ${fileFailures}`);
console.log('report written: coating/VERIFICATION.md');
process.exit(allOk ? 0 : 1);
