// 验收脚本：生成弯曲网格样例 -> 逐用例跑校正管线 -> 量化指标与断言 ->
// 走 CLI 导出并验证“同一 params.json 复现”和冲突用例的 --strict 退出码。
// 运行：npm run verify （在 warp/ 目录）
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { buildCase, SAMPLE_KINDS, invertBend } from '../src/samplegen.js';
import { runPipeline, runRender } from '../src/pipeline.js';
import { runCli } from '../cli.js';
import { decodePNG } from '../src/png.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const warpRoot = path.resolve(here, '..');
const samplesDir = path.join(warpRoot, 'samples');
const tmpDir = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'warp-verify-'));

const results = {};
const failures = [];
let checkCount = 0;
function check(name, condition, detail = '') {
  checkCount += 1;
  const ok = Boolean(condition);
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  — ${detail}` : ''}`);
  if (!ok) failures.push(`${name}${detail ? ` — ${detail}` : ''}`);
}

function pixelMAE(a, b, mask = null) {
  let sum = 0;
  let count = 0;
  let max = 0;
  const n = Math.min(a.width * a.height, b.width * b.height);
  for (let i = 0; i < n; i += 1) {
    if (mask && mask[i] === 0) continue;
    for (let c = 0; c < 3; c += 1) {
      const d = Math.abs(a.data[i * 4 + c] - b.data[i * 4 + c]);
      sum += d;
      if (d > max) max = d;
      count += 1;
    }
  }
  return { mae: sum / Math.max(1, count), max };
}

console.log('== 1. 生成样例到 samples/ ==');
const sampleCode = await runCli(['samples', '--out', samplesDir]);
check('samples 命令退出码 0', sampleCode === 0);

console.log('\n== 2. 逐用例精度与行为 ==');
for (const kind of SAMPLE_KINDS) {
  const c = buildCase(kind);
  const started = Date.now();
  const pipe = runPipeline(c.project, c.photo);
  const elapsed = Date.now() - started;
  const d = pipe.diagnostics;

  // 网格 vs 已知真实逆映射 B^{-1} 的节点 RMSE（在网格自身的规范坐标上比较）。
  const { cols, rows, mx, my, uCoords, vCoords } = pipe.mesh;
  const uc = uCoords ?? Array.from({ length: cols + 1 }, (_, i) => i / cols);
  const vc = vCoords ?? Array.from({ length: rows + 1 }, (_, j) => j / rows);
  let squared = 0;
  let count = 0;
  let nodeMax = 0;
  for (let j = 0; j <= rows; j += 1) {
    for (let i = 0; i <= cols; i += 1) {
      const gt = invertBend(c.bend, uc[i], vc[j]);
      const gx = gt.X * c.photo.width;
      const gy = gt.Y * c.photo.height;
      const id = j * (cols + 1) + i;
      const err = Math.hypot(mx[id] - gx, my[id] - gy);
      squared += (mx[id] - gx) ** 2 + (my[id] - gy) ** 2;
      count += 2;
      nodeMax = Math.max(nodeMax, err);
    }
  }
  const meshRMSE = Math.sqrt(squared / count);
  const guideMaxRms = Math.max(...d.guides.map((g) => g.rms));
  const guideMax = Math.max(...d.guides.map((g) => g.max));
  const pixel = pixelMAE(pipe.result.image, c.poster);

  results[kind] = {
    elapsedMs: elapsed,
    meshRMSE: Number(meshRMSE.toFixed(3)),
    meshNodeMax: Number(nodeMax.toFixed(2)),
    guideMaxRms: Number(guideMaxRms.toFixed(3)),
    guideMax: Number(guideMax.toFixed(2)),
    foldCount: d.mesh.foldCount,
    conflictOk: d.conflict.ok,
    conflictErrors: d.conflict.errors,
    coverage: d.coverage,
    pixelMAE: Number(pixel.mae.toFixed(2)),
    pixelMaxAbs: pixel.max,
    crop: { mode: d.crop.mode, width: d.crop.width, height: d.crop.height },
  };

  console.log(`\n[${kind}] 求解 ${elapsed}ms | 网格RMSE ${meshRMSE.toFixed(2)}px (max ${nodeMax.toFixed(1)})`
    + ` | 标注RMS最大 ${guideMaxRms.toFixed(2)}px (单点max ${guideMax.toFixed(1)})`
    + ` | 折叠单元 ${d.mesh.foldCount}`
    + ` | 像素MAE ${pixel.mae.toFixed(2)} (max ${pixel.max})`);
  console.log(`   覆盖: 可信 ${(d.coverage.trustedRatio * 100).toFixed(1)}%`
    + ` 推测 ${(d.coverage.interpolatedRatio * 100).toFixed(1)}%`
    + ` 无效 ${(d.coverage.invalidRatio * 100).toFixed(1)}%`
    + ` | 冲突 ok=${d.conflict.ok}`);
  for (const e of d.conflict.errors) console.log(`   ✗ ${e}`);
  for (const w of d.conflict.warnings) console.log(`   ! ${w}`);

  if (kind === 'straight') {
    check('straight: 无冲突', d.conflict.ok, d.conflict.errors.join('; '));
    check('straight: 网格接近恒等真值 RMSE<1.5px', meshRMSE < 1.5, `RMSE=${meshRMSE.toFixed(2)}`);
    check('straight: 标注残差 RMS<1px', guideMaxRms < 1, `RMS=${guideMaxRms.toFixed(2)}`);
    check('straight: 无折叠单元', d.mesh.foldCount === 0);
    // 合成海报含大量锐利网格线/色块边缘，且经历 海报->弯曲照片->校正 两次双线性重采样，
    // MAE 主要来自边缘轻微模糊；几何精度以 meshRMSE/标注残差为准。
    check('straight: 校正图与原海报 MAE<14', pixel.mae < 14, `MAE=${pixel.mae.toFixed(2)}`);
  }

  if (kind === 'curved') {
    check('curved: 横纵同时约束无冲突', d.conflict.ok, d.conflict.errors.join('; '));
    check('curved: 非均匀弯曲被恢复 网格RMSE<5px', meshRMSE < 5, `RMSE=${meshRMSE.toFixed(2)}`);
    check('curved: 标注全部拉直 最大RMS<3px', guideMaxRms < 3, `RMS=${guideMaxRms.toFixed(2)}`);
    check('curved: 横纵约束下网格无折叠', d.mesh.foldCount === 0, `fold=${d.mesh.foldCount}`);
    check('curved: 校正图与原海报 MAE<18', pixel.mae < 18, `MAE=${pixel.mae.toFixed(2)}`);
  }

  if (kind === 'sparse-h') {
    check('sparse-h: 仅横线也可求解且无折叠', d.conflict.ok && d.mesh.foldCount === 0,
      d.conflict.errors.join('; '));
    check('sparse-h: 边缘存在插值推测区(被标出)', d.coverage.interpolatedRatio > 0.02,
      `interp=${d.coverage.interpolatedRatio}`);
    // frame 裁切：应裁到最外横线 v=0.20..0.84。
    const frameProject = { ...c.project, crop: 'frame' };
    const framePipe = runPipeline(frameProject, c.photo);
    const fc = framePipe.cropInfo;
    check('sparse-h: frame 裁切高度约为 0.64*630=403', Math.abs(fc.height - 403) <= 2,
      `height=${fc.height}`);
    check('sparse-h: frame 裁后无无效像素', framePipe.result.stats.invalidRatio < 0.01,
      `invalid=${framePipe.result.stats.invalidRatio.toFixed(3)}`);
    // valid 裁切：应得到非空矩形且内部全部有来源。
    const validProject = { ...c.project, crop: 'valid' };
    const validPipe = runPipeline(validProject, c.photo);
    check('sparse-h: valid 裁切给出矩形', validPipe.cropInfo.rect !== null && validPipe.result.width > 100,
      JSON.stringify(validPipe.cropInfo.rect));
    check('sparse-h: valid 裁后掩膜全有效', validPipe.result.stats.invalidRatio === 0,
      `invalid=${validPipe.result.stats.invalidRatio}`);
  }

  if (kind === 'conflict') {
    check('conflict: 相冲突辅助线被判定为硬冲突', d.conflict.ok === false && d.conflict.errors.length > 0,
      d.conflict.errors[0]);
    check('conflict: 诊断保留冲突线信息', d.guides.some((g) => g.id === 'H3'), 'H3 仍在诊断中');
    // 冲突产生的折叠单元必须在渲染掩膜中被置为无效像素，不得把折叠区当真实像素输出。
    check('conflict: 折叠单元对应像素进入无效掩膜', pipe.result.stats.invalidFold > 0,
      `folds=${d.mesh.foldCount} invalidFold=${pipe.result.stats.invalidFold}`);
    check('conflict: 掩膜中存在无来源/无效像素', pipe.result.stats.invalidRatio > 0,
      `invalidRatio=${pipe.result.stats.invalidRatio.toFixed(4)}`);
  }
}

console.log('\n== 3. CLI 导出与同文件复现 ==');
const outCurved = path.join(tmpDir, 'curved-out');
const codeCurved = await runCli(['correct', path.join(samplesDir, 'curved', 'project.json'), '--out', outCurved]);
check('cli correct curved 退出码 0', codeCurved === 0, `code=${codeCurved}`);
for (const file of ['corrected.png', 'valid-mask.png', 'params.json']) {
  check(`导出文件存在: ${file}`, fs.existsSync(path.join(outCurved, file)));
}
const correctedPng = decodePNG(fs.readFileSync(path.join(outCurved, 'corrected.png')));
check('corrected.png 尺寸为海报尺寸 840x630', correctedPng.width === 840 && correctedPng.height === 630,
  `${correctedPng.width}x${correctedPng.height}`);
const maskPng = decodePNG(fs.readFileSync(path.join(outCurved, 'valid-mask.png')));
check('valid-mask.png 尺寸一致', maskPng.width === 840 && maskPng.height === 630);

// 用导出的 params.json（含 mesh）再次复现，像素应完全一致。
const outRepro = path.join(tmpDir, 'repro-out');
const codeRepro = await runCli(['correct', path.join(outCurved, 'params.json'), '--out', outRepro]);
check('params.json 可再次驱动校正', codeRepro === 0, `code=${codeRepro}`);
const hash1 = crypto.createHash('sha256').update(fs.readFileSync(path.join(outCurved, 'corrected.png'))).digest('hex');
const hash2 = crypto.createHash('sha256').update(fs.readFileSync(path.join(outRepro, 'corrected.png'))).digest('hex');
check('同一参数文件复现结果逐字节一致', hash1 === hash2, `${hash1.slice(0, 12)} == ${hash2.slice(0, 12)}`);

// 冲突工程 + --strict 应返回 3。
const outConflict = path.join(tmpDir, 'conflict-out');
const codeConflictStrict = await runCli(['correct', path.join(samplesDir, 'conflict', 'project.json'),
  '--out', outConflict, '--strict']);
check('conflict + --strict 退出码 3', codeConflictStrict === 3, `code=${codeConflictStrict}`);
check('冲突用例仍导出了 corrected.png 与掩膜供人工检查',
  fs.existsSync(path.join(outConflict, 'corrected.png'))
  && fs.existsSync(path.join(outConflict, 'valid-mask.png')));

// 未标注任何线的工程：应退化为恒等且给出警告。
const emptyProject = {
  schema: 'warp-corrector-project/1',
  name: 'empty',
  source: { path: path.join(samplesDir, 'straight', 'input.png'), width: 960, height: 720 },
  output: { width: 480, height: 360 },
  guides: [],
  settings: { meshCols: 16, meshRows: 12 },
};
const emptyDir = path.join(tmpDir, 'empty-project.json');
fs.writeFileSync(emptyDir, JSON.stringify(emptyProject));
const codeEmpty = await runCli(['correct', emptyDir, '--out', path.join(tmpDir, 'empty-out')]);
check('无线工程可运行（恒等退化）', codeEmpty === 0, `code=${codeEmpty}`);

const report = {
  generatedAt: new Date().toISOString(),
  samplesDir,
  tmpDir,
  cases: results,
  checks: { total: checkCount, failed: failures.length },
  failures,
};
fs.writeFileSync(path.join(samplesDir, 'verify-report.json'), JSON.stringify(report, null, 2));

console.log('\n== 汇总 ==');
for (const [kind, r] of Object.entries(results)) {
  console.log(`  ${kind.padEnd(9)} meshRMSE=${String(r.meshRMSE).padStart(6)}px guideRms=${String(r.guideMaxRms).padStart(5)} `
    + `folds=${r.foldCount} conflict=${r.conflictOk ? 'ok' : 'DETECTED'} MAE=${r.pixelMAE}`);
}
if (failures.length === 0) {
  console.log(`\n全部验收断言通过（报告: ${path.join(samplesDir, 'verify-report.json')}）`);
  process.exit(0);
} else {
  console.error(`\n${failures.length} 项断言失败:`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
