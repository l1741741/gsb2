import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { loadConfigFile, normalizeConfig } from '../src/config.ts';
import { analyzeGraph } from '../src/graph.ts';
import { evaluateAssignment } from '../src/constraints.ts';
import { generateArrangement } from '../src/generate.ts';
import { hashSeed } from '../src/rng.ts';

const here = dirname(fileURLToPath(import.meta.url));
const fixtures = (name: string) => join(here, '..', 'fixtures', name);

test('故意违规安排：精确产出各类违规且每条都带完整路线与触发条件', () => {
  const raw = loadConfigFile(fixtures('demo-violations.json'));
  const norm = normalizeConfig(raw);
  const analysis = analyzeGraph(norm.raw.graph);
  assert.ok(norm.assignment);

  const violations = evaluateAssignment(norm, analysis, norm.assignment);
  const counts: Record<string, number> = {};
  for (const v of violations) counts[v.code] = (counts[v.code] ?? 0) + 1;

  assert.deepEqual(counts, {
    'no-adjacent-repeat': 6,
    'event-cooldown': 6,
    'supply-window': 6,
    'cost-range': 1,
  });

  // 左路线第一个空补给窗口 [L1,L2,L3,merge]
  const w1 = violations.find(
    (v) => v.code === 'supply-window' && v.routeId === 'route-1' &&
      v.location.roomIds.join('|') === ['L1', 'L2', 'L3', 'merge'].join('|'),
  );
  assert.ok(w1, '应找到左路线窗口 L1-L2-L3-merge 的补给违规');
  assert.match(w1!.message, /连续 4 个房间只有 0 份补给/);
  assert.match(w1!.trigger, /窗口房间序列：左岔·林径\(L1\) → 左岔·旧祠\(L2\)/);
  assert.deepEqual(w1!.routeRoomIds, ['start', 'L1', 'L2', 'L3', 'merge', 'M1', 'M2', 'exit']);
  assert.match(w1!.trigger, /左岔·旧祠/); // 逐房证据含中文标签

  // 右岔支路上的 supply/shop 救不了汇合后的共享尾部窗口
  const tailRight = violations.find(
    (v) => v.code === 'supply-window' && v.routeId === 'route-2' &&
      v.location.roomIds.join('|') === ['merge', 'M1', 'M2', 'exit'].join('|'),
  );
  assert.ok(tailRight, '右路线共享尾部窗口也必须被判违规（支路补给不能替主路补缺）');

  // 成本区间：左路线 32 > 30；右路线 27 合规，所以只有 1 条 cost 违规且在 route-1
  const cost = violations.filter((v) => v.code === 'cost-range');
  assert.equal(cost.length, 1);
  assert.equal(cost[0]!.routeId, 'route-1');
  assert.equal(cost[0]!.evidence?.total, 32);
  assert.match(cost[0]!.trigger, /= 32/);

  // 相邻重复 + 冷却在 merge->M1 同时触发（不同约束透镜）
  const adjMergeM1 = violations.filter(
    (v) => v.code === 'no-adjacent-repeat' && v.location.roomIds.join('|') === 'merge|M1',
  );
  assert.equal(adjMergeM1.length, 2, 'merge->M1 在两条路线上各报一次');
  const cdMergeM1 = violations.filter(
    (v) => v.code === 'event-cooldown' && v.location.roomIds.join('|') === 'merge|M1',
  );
  assert.equal(cdMergeM1.length, 2);

  // 所有违规都满足可复查字段契约
  for (const v of violations) {
    assert.ok(v.routeLabel.length > 0);
    assert.ok(v.trigger.length > 10);
    assert.ok(v.routeRoomIds.length >= 2);
    assert.ok(v.message.length > 0);
  }
});

test('种子生成确定性：同配置同种子逐字节一致，种子 64 的可解安排零违规', () => {
  const raw = loadConfigFile(fixtures('demo-solvable.json'));
  const norm = normalizeConfig(raw);
  const analysis = analyzeGraph(norm.raw.graph);

  const g1 = generateArrangement(norm, analysis, 64);
  const g3 = generateArrangement(norm, analysis, 64);
  assert.deepEqual(g1.assignment, g3.assignment);
  assert.deepEqual(g1.trace, g3.trace);
  assert.equal(g1.seedHash, 64);
  assert.notEqual(hashSeed(64), hashSeed('64')); // 数字种子与字符串种子走不同归一化

  // 字符串种子同样确定
  const s1 = generateArrangement(norm, analysis, 'never-repeat');
  const s2 = generateArrangement(norm, analysis, 'never-repeat');
  assert.deepEqual(s1.assignment, s2.assignment);

  const violations = evaluateAssignment(norm, analysis, g1.assignment);
  assert.deepEqual(violations, [], `seed=64 应通过全部约束，实际: ${violations.map((v) => v.message).join('; ')}`);

  // 锁定房间必须原样出现；trace 中锁定项不抽随机数，非锁定项记录 draw 下标
  assert.equal(g1.assignment.start, 'rest');
  assert.equal(g1.assignment.R2, 'shop');
  assert.equal(g1.assignment.merge, 'supply');
  assert.equal(g1.assignment.exit, 'rest');
  for (const t of g1.trace) {
    if (norm.locks.has(t.roomId)) {
      assert.equal(t.locked, true);
      assert.equal(t.draw, null);
      assert.equal(t.chosen, norm.locks.get(t.roomId));
    } else {
      assert.equal(t.locked, false);
      assert.equal(typeof t.draw, 'number');
      assert.ok(t.draw! >= 0 && t.draw! < t.candidates.length);
      assert.equal(t.chosen, t.candidates[t.draw!]);
    }
  }
});

test('hashSeed 稳定且为 uint32', () => {
  assert.equal(hashSeed(123), 123);
  assert.equal(hashSeed('abc'), hashSeed('abc'));
  assert.ok(hashSeed('abc') >= 0 && hashSeed('abc') <= 0xffffffff);
});
