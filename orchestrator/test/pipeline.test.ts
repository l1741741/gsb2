import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { loadConfigFile, normalizeConfig } from '../src/config.ts';
import { analyzeGraph } from '../src/graph.ts';
import { solveAssignment } from '../src/solver.ts';
import { evaluateAssignment } from '../src/constraints.ts';
import { runPipeline } from '../src/pipeline.ts';
import { renderMarkdown, renderJson, contentFingerprint } from '../src/report.ts';
import { diagnoseInfeasible } from '../src/diagnose.ts';

const here = dirname(fileURLToPath(import.meta.url));
const fixtures = (name: string) => join(here, '..', 'fixtures', name);
const load = (name: string) => loadConfigFile(fixtures(name));

test('可解配置：求解器给出零违规解且两次运行完全一致', () => {
  const raw = load('demo-solvable.json');
  const norm = normalizeConfig(raw);
  const analysis = analyzeGraph(norm.raw.graph);

  const r1 = solveAssignment(norm, analysis);
  const r2 = solveAssignment(norm, analysis);
  assert.equal(r1.status, 'solution');
  assert.ok(r1.assignment);
  assert.deepEqual(r1.assignment, r2.assignment, '确定性搜索结果必须可复现');

  const violations = evaluateAssignment(norm, analysis, r1.assignment!);
  assert.deepEqual(violations, [], `求解解不应有违规: ${violations.map((v) => v.message).join('; ')}`);
  // 锁定被遵守
  assert.equal(r1.assignment!.start, 'rest');
  assert.equal(r1.assignment!.merge, 'supply');
});

test('可解配置流水线：种子 64 候选直接通过 → publishable 并产出发布配置与指纹', () => {
  const raw = load('demo-solvable.json');
  const result = runPipeline(raw, { now: '2026-12-08T00:00:00.000Z', publishedFileName: 'demo-solvable.published.json' });
  assert.equal(result.exitCode, 0);
  assert.equal(result.report.status, 'publishable');
  assert.equal(result.report.candidate!.violations.length, 0);
  assert.ok(result.publishedConfig);
  const published = result.publishedConfig;
  assert.equal(published.published.contentSha256, contentFingerprint(published.assignment!));
  // 发布配置中的安排就是种子复现安排
  assert.deepEqual(published.assignment, result.report.candidate!.assignment);
  // 发布安排复查零违规
  const norm = result.norm;
  const analysis = analyzeGraph(norm.raw.graph);
  assert.deepEqual(evaluateAssignment(norm, analysis, published.assignment!), []);

  const md = renderMarkdown(result.report, result.norm);
  assert.match(md, /可发布/);
  assert.match(md, /seed=64|种子输入 `64`/);
  assert.match(md, /demo-solvable\.published\.json/);
  const parsed = JSON.parse(renderJson(result.report));
  assert.equal(parsed.status, 'publishable');
});

test('锁定无解配置：流水线退出码 3、不产出发布配置、诊断含 2 个补给冲突与有效探针', () => {
  const raw = load('demo-unsat.json');
  const result = runPipeline(raw, { now: '2026-12-08T00:00:00.000Z' });

  assert.equal(result.exitCode, 3);
  assert.equal(result.report.status, 'infeasible');
  assert.equal(result.publishedConfig, undefined, '无解时绝不能保存可发布配置');
  assert.ok(result.report.diagnosis);

  const d = result.report.diagnosis;
  assert.equal(d.conflicts.length, 2);
  assert.ok(d.conflicts.every((c) => c.code === 'supply-window'));

  const c1Rooms = d.conflicts[0]!.rooms.map((r) => r.roomId).sort();
  assert.deepEqual(c1Rooms, ['L2', 'L3', 'M1', 'merge']);
  // 冲突证据带完整路线序列与触发条件
  for (const c of d.conflicts) {
    assert.ok(c.routes.length >= 1);
    for (const rt of c.routes) {
      assert.ok(rt.routeRoomIds.length === 8);
      assert.match(rt.trigger, /补给/);
    }
    assert.match(c.diagnosis, /锁定/);
  }

  // 探针结论与人工分析一致：解锁 merge / M1 / 移除补给窗口可解；解锁 L2/L3/M2 不可解
  const byTarget = new Map(d.probes.map((p) => [`${p.kind}:${p.target}`, p]));
  assert.equal(byTarget.get('unlock-room:merge')!.resolves, true);
  assert.equal(byTarget.get('unlock-room:M1')!.resolves, true);
  assert.equal(byTarget.get('unlock-room:L2')!.resolves, false);
  assert.equal(byTarget.get('unlock-room:L3')!.resolves, false);
  assert.equal(byTarget.get('unlock-room:M2')!.resolves, false);
  assert.equal(byTarget.get('relax-constraint:supply-window')!.resolves, true);
  assert.equal(byTarget.get('relax-constraint:no-adjacent-repeat')!.resolves, false);
  assert.ok(d.recommendedChanges.length >= 3);

  // 求解器自身在根节点即被剪枝证明 unsat
  const norm = normalizeConfig(raw);
  const analysis = analyzeGraph(norm.raw.graph);
  const direct = solveAssignment(norm, analysis);
  assert.equal(direct.status, 'unsat');
  assert.ok(direct.nodes <= 4, `根剪枝应几乎不搜索，实际 nodes=${direct.nodes}`);
  const diagnosis = diagnoseInfeasible(norm, analysis, direct);
  assert.equal(diagnosis.conflicts.length, 2);

  // Markdown 报告可逐步核对
  const md = renderMarkdown(result.report, result.norm);
  assert.match(md, /无解诊断/);
  assert.match(md, /左岔·旧祠/);
  assert.match(md, /放松探针/);
  assert.match(md, /未保存为可发布配置/);
  assert.match(md, /C1/);
});

test('故意违规配置：候选 19 条违规，但系统可解 → repaired 并输出零违规修复解', () => {
  const raw = load('demo-violations.json');
  const result = runPipeline(raw, { now: null });
  assert.equal(result.exitCode, 0);
  assert.equal(result.report.status, 'violations-repaired');
  assert.equal(result.report.candidate!.violations.length, 19);
  assert.ok(result.publishedConfig);
  const published = result.publishedConfig;
  const norm = result.norm;
  const analysis = analyzeGraph(norm.raw.graph);
  assert.deepEqual(
    evaluateAssignment(norm, analysis, published.assignment!),
    [],
  );
  // 修复解覆盖全部 11 个房间
  assert.equal(Object.keys(published.assignment!).length, 11);
});

test('图不支持（环）时流水线退出码 2 且不求解', () => {
  const raw = load('demo-level.json');
  raw.id = 'cycle-case';
  raw.graph = {
    ...raw.graph,
    edges: [
      ...raw.graph.edges,
      { from: 'M2', to: 'L1' }, // 从主路陡坡回连左岔，制造环
    ],
  };
  const result = runPipeline(raw, { now: null });
  assert.equal(result.exitCode, 2);
  assert.equal(result.report.status, 'graph-invalid');
  assert.ok(result.report.graph.cycles.length >= 1);
  assert.equal(result.publishedConfig, undefined);
});
