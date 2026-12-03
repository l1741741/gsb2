import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeLevel } from './helpers.js';
import { resolveLevel, applyOverride } from '../src/level.js';
import { searchLevel } from '../src/search.js';
import { validateLevel, fingerprintLevel } from '../src/validate.js';
import { replay } from '../src/physics.js';
import { boxesOverlapStrict } from '../src/physics.js';
import { parseLevelJsonText } from '../src/level.js';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const EXAMPLE = fileURLToPath(new URL('../../examples/wait-lift.json', import.meta.url));

test('平坦无障碍关卡：BFS 找到路线，动作序列可重放并到达出口', () => {
  const level = makeLevel();
  const input = resolveLevel(level);
  const outcome = searchLevel(input);
  assert.equal(outcome.verdict, 'found');
  assert.ok(outcome.actions && outcome.actions.length > 0);
  const frames = replay(input, outcome.actions!);
  const last = frames.at(-1)!;
  const box = { x: last.x * 1000, y: last.y * 1000, w: input.character.w, h: input.character.h };
  assert.ok(boxesOverlapStrict(box, input.exit));
});

test('挡板永久封死唯一通道且时限很短：穷尽后判 impossible 并给出被挡路段', () => {
  const level = makeLevel({
    timeLimit: 2,
    entrance: { x: 300, y: 560 },
    search: { maxNodes: 200000, cellPx: 0 },
    barriers: [
      {
        // 从地面顶一直到关卡顶的永久启用挡板，跳跃无法越过
        id: 'wall', x: 400, y: 0, w: 24, h: 560,
        schedule: { period: 10, phase: 0, activeWindows: [{ start: 0, end: 10 }] },
      },
    ],
  });
  const report = validateLevel(level);
  assert.equal(report.verdict, 'impossible');
  assert.ok(report.diagnostics.proof, '应有穷尽证明');
  assert.equal(report.diagnostics.proof!.kind, 'deadline');
  const group = report.diagnostics.blockedGroups.find((g) => g.barrierId === 'wall');
  assert.ok(group && group.count > 0, '应采集到 wall 的被挡尝试');
  assert.ok(report.diagnostics.lastReachable.length > 0, '应标出最后可达位置');
});

test('节点预算=1 时判 search-limited 而不是误报无路', () => {
  const level = makeLevel({ search: { maxNodes: 1, cellPx: 0 } });
  const report = validateLevel(level);
  assert.equal(report.verdict, 'search-limited');
  assert.equal(report.diagnostics.limit?.kind, 'max-nodes');
});

test('指纹随挡板相位变化，且同一输入指纹稳定', async () => {
  const text = await readFile(EXAMPLE, 'utf8');
  const base = parseLevelJsonText(text, EXAMPLE);
  const shifted = applyOverride(base, 'barriers[gate].schedule.phase=4');
  assert.equal(fingerprintLevel(base), fingerprintLevel(base));
  assert.notEqual(fingerprintLevel(base), fingerprintLevel(shifted));
});

test('需求 6 场景：默认相位找到含台面等待的干净路线', async () => {
  const text = await readFile(EXAMPLE, 'utf8');
  const level = parseLevelJsonText(text, EXAMPLE);
  const report = validateLevel(level);
  assert.equal(report.verdict, 'found', report.summary);
  assert.ok(report.route);
  assert.ok(report.route.duration <= level.timeLimit);
  const liftWait = report.route.waitSegments.filter((s) => s.onMovingPlatform);
  assert.ok(liftWait.length >= 1, '路线应包含周期台面上的等待段');
  const totalMovingWait = liftWait.reduce((acc, s) => acc + s.duration, 0);
  assert.ok(totalMovingWait >= 0.5, `台面等待应足够长，实际 ${totalMovingWait}s`);
  // 质量回归：代价优化后的路线应只有必要跳跃（示例路线为 1 次）
  assert.ok(report.route.actions.filter((a) => a.jump === 1).length <= 3);
  // 报告帧就是用同一 input + actions 重放的结果；独立再放一遍应一致
  const frames = replay(report.input, report.route.actions);
  assert.equal(frames.length, report.frames.length);
  assert.equal(frames.at(-1)!.tick, report.route.exitTick);
});

test('需求 6 场景：只把挡板相位改为 4，路线消失且被确证无路', async () => {
  const text = await readFile(EXAMPLE, 'utf8');
  const base = parseLevelJsonText(text, EXAMPLE);
  const shifted = applyOverride(base, 'barriers[gate].schedule.phase=4');
  const report = validateLevel(shifted);
  assert.equal(report.verdict, 'impossible', `期望 impossible，实际 ${report.verdict}：${report.summary}`);
  assert.ok(report.diagnostics.proof, '应是穷尽证明而非搜索限制');
  const gate = report.diagnostics.blockedGroups.find((g) => g.barrierId === 'gate');
  assert.ok(gate, '应有 gate 被挡分组');
  // 相位 4 下启用段在 t≈4.0–8.95（tick 80–179），窗口 t=9 才开
  assert.ok(gate!.firstTick <= 80, `firstTick=${gate!.firstTick}`);
  assert.ok(gate!.lastTick >= 179, `lastTick=${gate!.lastTick}`);
  // 时限尽头仍有真实可达位置，且距出口很近但未到
  const atDeadline = report.diagnostics.lastReachable.find((p) => p.tick >= report.input.maxTicks - 1);
  assert.ok(atDeadline, '应标出时限附近的最后可达位置');
});

test('CLI validate 端到端输出 JSON 报告', async () => {
  const { spawnSync } = await import('node:child_process');
  const cli = path.resolve(process.cwd(), 'dist/src/cli.js');
  const file = path.resolve(process.cwd(), 'examples/wait-lift.json');
  const res = spawnSync(process.execPath, [cli, 'validate', file, '--json'], { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
  assert.equal(res.status, 0, res.stderr);
  const report = JSON.parse(res.stdout) as { verdict: string; inputFingerprint: string };
  assert.equal(report.verdict, 'found');
  assert.match(report.inputFingerprint, /^[0-9a-f]{8}$/);
});

test('CLI compare 相位对比：A 找到、B 确证无路且退出码为 2', async () => {
  const { spawnSync } = await import('node:child_process');
  const cli = path.resolve(process.cwd(), 'dist/src/cli.js');
  const file = path.resolve(process.cwd(), 'examples/wait-lift.json');
  const res = spawnSync(
    process.execPath,
    [
      cli, 'compare', file,
      '--a', 'barriers[gate].schedule.phase=0',
      '--b', 'barriers[gate].schedule.phase=4',
    ],
    { encoding: 'utf8' },
  );
  assert.equal(res.status, 2, `compare 应以 B 的 impossible 退出码 2 结束，stderr=${res.stderr}`);
  assert.match(res.stdout, /A: verdict=FOUND/);
  assert.match(res.stdout, /B: verdict=IMPOSSIBLE/);
  assert.match(res.stdout, /可确证没路/);
});
