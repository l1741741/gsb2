import test from 'node:test';
import assert from 'node:assert/strict';
import { buildCase, invertBend } from '../src/samplegen.js';
import { solveMesh, analyzeMesh, guideCurveStats } from '../src/solve.js';
import { runPipeline } from '../src/pipeline.js';

function meshGTErrors(caseData, mesh) {
  const uc = mesh.uCoords ?? Array.from({ length: mesh.cols + 1 }, (_, i) => i / mesh.cols);
  const vc = mesh.vCoords ?? Array.from({ length: mesh.rows + 1 }, (_, j) => j / mesh.rows);
  let squared = 0;
  let count = 0;
  let max = 0;
  for (let j = 0; j <= mesh.rows; j++) {
    for (let i = 0; i <= mesh.cols; i++) {
      const gt = invertBend(caseData.bend, uc[i], vc[j]);
      const id = j * (mesh.cols + 1) + i;
      const err = Math.hypot(mesh.mx[id] - gt.X * caseData.photo.width, mesh.my[id] - gt.Y * caseData.photo.height);
      squared += err * err;
      count += 1;
      max = Math.max(max, err);
    }
  }
  return { rmse: Math.sqrt(squared / count), max };
}

test('平直输入：求解网格恢复恒等映射，无折叠，标注残差极小', () => {
  const c = buildCase('straight');
  const { mesh, solver } = solveMesh(c.project.guides, c.photo.width, c.photo.height, c.project.settings);
  assert.ok(solver.converged);
  const analysis = analyzeMesh(mesh);
  assert.equal(analysis.foldCount, 0);
  const gt = meshGTErrors(c, mesh);
  assert.ok(gt.rmse < 2.5, `straight GT RMSE=${gt.rmse}`);
  const stats = guideCurveStats(c.project.guides, mesh, 96);
  assert.ok(Math.max(...stats.map((g) => g.rms)) < 0.2);
});

test('非均匀弯曲 + 横纵双向约束：网格恢复真值且绝不折叠', () => {
  const c = buildCase('curved');
  const pipe = runPipeline(c.project, c.photo);
  assert.equal(pipe.diagnostics.conflict.ok, true, pipe.diagnostics.conflict.errors.join('; '));
  assert.equal(pipe.diagnostics.mesh.foldCount, 0);
  const gt = meshGTErrors(c, pipe.mesh);
  assert.ok(gt.rmse < 4, `curved GT RMSE=${gt.rmse} max=${gt.max}`);
  const stats = pipe.diagnostics.guides;
  assert.ok(Math.max(...stats.map((g) => g.rms)) < 1.5, `max guide RMS=${Math.max(...stats.map((g) => g.rms))}`);
  // 输出尺寸为海报尺寸，且绝大多数像素有有效来源
  assert.equal(pipe.result.width, c.poster.width);
  assert.equal(pipe.result.height, c.poster.height);
  assert.ok(pipe.result.stats.invalidRatio < 0.02);
});

test('仅横线约束：横线被精确拉直且无折叠，但二维真值误差较大（约束不足）', () => {
  const c = buildCase('sparse-h');
  const pipe = runPipeline(c.project, c.photo);
  assert.equal(pipe.diagnostics.mesh.foldCount, 0);
  assert.equal(c.project.guides.length, 5);
  assert.ok(Math.max(...pipe.diagnostics.guides.map((g) => g.rms)) < 0.2);
  // 覆盖场必须标出可观的插值/推测区域
  assert.ok(pipe.diagnostics.coverage.interpolatedRatio > 0.1);
  // frame 裁切落到最外横线目标 0.20..0.84
  assert.equal(pipe.cropInfo.mode, 'none'); // 工程默认 none；裁切在另一个用例验证
  const frameProject = { ...c.project, crop: 'frame' };
  const framePipe = runPipeline(frameProject, c.photo);
  assert.ok(Math.abs(framePipe.cropInfo.height - Math.round(c.poster.height * 0.64)) <= 2);
  assert.ok(framePipe.result.stats.invalidRatio < 0.02);
});

test('相冲突的辅助线：冲突被检出，折叠单元进入无效掩膜', () => {
  const c = buildCase('conflict');
  const pipe = runPipeline(c.project, c.photo);
  assert.equal(pipe.diagnostics.conflict.ok, false);
  assert.ok(pipe.diagnostics.conflict.errors.length > 0);
  assert.ok(pipe.diagnostics.mesh.foldCount > 0);
  assert.ok(pipe.result.stats.invalidFold > 0, '折叠像素应被掩膜标记');
  // 冲突工程仍产出图像与掩膜供人工检查
  assert.ok(pipe.result.image.data.length > 0);
  assert.ok(pipe.maskImage.data.length > 0);
});

test('无辅助线时退化为恒等网格且数值有限', () => {
  const { mesh, solver } = solveMesh([], 120, 90, {});
  assert.ok(solver.converged);
  assert.ok(mesh.mx.every(Number.isFinite) && mesh.my.every(Number.isFinite));
  assert.equal(analyzeMesh(mesh).foldCount, 0);
  const id = (i, j) => j * (mesh.cols + 1) + i;
  assert.ok(Math.abs(mesh.mx[id(mesh.cols / 2, mesh.rows / 2)] - 60) < 0.5);
  assert.ok(Math.abs(mesh.my[id(mesh.cols / 2, mesh.rows / 2)] - 45) < 0.5);
});
