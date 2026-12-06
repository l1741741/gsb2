/**
 * 规则引擎精确性测试。所有期望值均为手工推导的整数分数，可与 README 手算章节对照。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { Fraction } from '../src/fraction.js';
import { validateTable, TableError, validateScenario } from '../src/validate.js';
import { initialState, resolveDraw } from '../src/engine.js';
import { computeDistribution } from '../src/distribution.js';
import { findPath, PathNotFoundError } from '../src/pathfinder.js';

const here = dirname(fileURLToPath(import.meta.url));
const tableDir = resolve(here, '../../tables');

function load(name: string) {
  const raw = JSON.parse(readFileSync(resolve(tableDir, name), 'utf8'));
  return { raw, table: validateTable(raw) };
}

function f(num: number, den = 1): Fraction {
  return new Fraction(BigInt(num), BigInt(den));
}

test('Fraction 约分、四则运算与百分比', () => {
  assert.equal(f(2, 4).toFractionString(), '1/2');
  assert.equal(f(1, 3).toPercent(4), '33.3333%');
  assert.equal(f(1, 2).add(f(1, 3)).toFractionString(), '5/6');
  assert.equal(f(3, 4).sub(f(1, 4)).toFractionString(), '1/2');
  assert.equal(f(2, 3).mul(f(3, 4)).toFractionString(), '1/2');
  assert.equal(f(2, 3).div(f(4, 3)).toFractionString(), '1/2');
  assert.equal(f(-2, -4).toFractionString(), '1/2');
  assert.throws(() => f(1, 0), /分母为 0/);
});

test('mini 表 hand1：首抽普通池整数权重', () => {
  const { table } = load('mini-pity.json');
  const sc = table.scenarios.hand1!;
  const state = initialState(table, sc.initialEquipment ?? [], sc.initialCounters ?? {});
  const box = table.boxIndex.get('mini')!;
  const res = resolveDraw(table, state, box);
  assert.equal(res.triggeredGroup, null); // 计数 1 < 阈值 2
  const byId = new Map(res.transitions.map((t) => [t.outcome.rewardId, t]));
  assert.equal(byId.get(1)!.probability.toFractionString(), '1/6');
  assert.equal(byId.get(2)!.probability.toFractionString(), '1/6');
  assert.equal(byId.get(3)!.probability.toFractionString(), '1/3');
  assert.equal(byId.get(4)!.probability.toFractionString(), '1/6');
  assert.equal(byId.get(null)!.probability.toFractionString(), '1/6');
});

test('mini 表 hand1：第二抽保底落点的手算复核', () => {
  const { table } = load('mini-pity.json');
  const sc = table.scenarios.hand1!;
  const start = initialState(table, sc.initialEquipment ?? [], sc.initialCounters ?? {});
  const result = computeDistribution(table, start, sc);

  const s1 = result.steps[0]!;
  const s2 = result.steps[1]!;
  // 每抽分布总和严格为 1。
  assert.ok(s1.probabilitySum.equals(Fraction.ONE));
  assert.ok(s2.probabilitySum.equals(Fraction.ONE));

  // 第二抽：r1=5/6（A 保底），r2=1/6（B 保底，仅首抽发出 A 的分支）。
  assert.equal(s2.outcomeProbabilities.get(1)!.toFractionString(), '5/6');
  assert.equal(s2.outcomeProbabilities.get(2)!.toFractionString(), '1/6');
  assert.equal(s2.outcomeProbabilities.get(3)?.isZero() ?? true, true);
  assert.equal(s2.outcomeProbabilities.get(null)?.isZero() ?? true, true);

  // 保底触发概率：A=5/6，B=1/6，合计 1。
  assert.equal(s2.groupPityProbabilities.A!.toFractionString(), '5/6');
  assert.equal(s2.groupPityProbabilities.B!.toFractionString(), '1/6');

  // 终态概率与手算合并结果。
  const total = result.terminals.reduce((acc, t) => acc.add(t.probability), Fraction.ZERO);
  assert.ok(total.equals(Fraction.ONE));
  const both = result.terminals.filter((t) => t.state.owned.join(',') === '1,2');
  assert.equal(both.reduce((a, t) => a.add(t.probability), Fraction.ZERO).toFractionString(), '1/3');
});

test('mini 表 hand2：高优先组唯一装备已领取，跳过改由 B 组触发', () => {
  const { table } = load('mini-pity.json');
  const sc = table.scenarios.hand2!;
  const start = initialState(table, sc.initialEquipment ?? [], sc.initialCounters ?? {});
  const box = table.boxIndex.get('mini')!;
  const res = resolveDraw(table, start, box);

  assert.deepEqual(res.pityArmed.map((g) => g.id), ['A', 'B']);
  assert.deepEqual(res.skippedPityGroups.map((g) => g.id), ['A']);
  assert.equal(res.triggeredGroup?.id, 'B');
  assert.equal(res.transitions.length, 1);
  assert.equal(res.transitions[0]!.outcome.rewardId, 2);
  assert.ok(res.transitions[0]!.probability.equals(Fraction.ONE));

  const result = computeDistribution(table, start, sc);
  const step = result.steps[0]!;
  assert.equal(step.groupArmedProbabilities.A!.equals(Fraction.ONE), true);
  assert.equal(step.groupPityProbabilities.A!.isZero(), true);
  assert.equal(step.groupPityProbabilities.B!.equals(Fraction.ONE), true);
});

test('demo1 emptycheck：两组均无候选时回普通池，抽空保留计数', () => {
  const { table } = load('demo1.json');
  const sc = table.scenarios.emptycheck!;
  const start = initialState(table, sc.initialEquipment ?? [], sc.initialCounters ?? {});
  const box = table.boxIndex.get('wood')!;
  const res = resolveDraw(table, start, box);
  assert.equal(res.triggeredGroup, null);
  assert.deepEqual(res.skippedPityGroups.map((g) => g.id), ['rare', 'epic']);
  const byId = new Map(res.transitions.map((t) => [t.outcome.rewardId, t]));
  assert.equal(byId.get(4)!.probability.toFractionString(), '1/2');
  assert.equal(byId.get(5)!.probability.toFractionString(), '1/3');
  assert.equal(byId.get(null)!.probability.toFractionString(), '1/6');
  // 无候选组计数保持；抽空分支也保持。
  for (const t of res.transitions) {
    assert.equal(t.next.counters.rare, 5);
    assert.equal(t.next.counters.epic, 5);
    assert.deepEqual(t.next.owned, [1, 2, 3]);
  }
});

test('demo1 long：跨箱型每步分布和为 1，终态和为 1', () => {
  const { table } = load('demo1.json');
  const sc = table.scenarios.long!;
  const start = initialState(table, sc.initialEquipment ?? [], sc.initialCounters ?? {});
  const result = computeDistribution(table, start, sc);
  assert.equal(result.steps.length, 5);
  for (const step of result.steps) {
    assert.ok(step.probabilitySum.equals(Fraction.ONE), `第${step.index}抽分布和不为1`);
  }
  const total = result.terminals.reduce((a, t) => a.add(t.probability), Fraction.ZERO);
  assert.ok(total.equals(Fraction.ONE));
  // 初始背包中的 #2 在任何一抽都不可能再出现。
  for (const step of result.steps) {
    assert.equal(step.outcomeProbabilities.get(2)?.isZero() ?? true, true);
  }
});

test('demo1 crossbox：第二种箱型独有奖励 #6 只可能在金箱出现', () => {
  const { table } = load('demo1.json');
  const sc = table.scenarios.crossbox!;
  const start = initialState(table, [], {});
  const result = computeDistribution(table, start, sc);
  assert.equal(result.steps[0]!.outcomeProbabilities.get(6)?.isZero() ?? true, true);
  assert.ok((result.steps[1]!.outcomeProbabilities.get(6)?.num ?? 0n) > 0n);
  assert.equal(result.steps[2]!.outcomeProbabilities.get(6)?.isZero() ?? true, true);
});

test('12 抽接受、13 抽拒绝', () => {
  const { table } = load('mini-pity.json');
  const ok = validateScenario(
    { boxes: Array(12).fill('mini') },
    't',
    table.boxIndex,
    new Set(table.groups.map((g) => g.id)),
  );
  assert.equal(ok.boxes.length, 12);
  assert.throws(
    () =>
      validateScenario(
        { boxes: Array(13).fill('mini') },
        't',
        table.boxIndex,
        new Set(table.groups.map((g) => g.id)),
      ),
    /最多支持连续打开 12 个箱子/,
  );
});

test('坏表：错误定位到箱型与奖励编号', () => {
  const raw = JSON.parse(readFileSync(resolve(tableDir, 'bad-sample.json'), 'utf8'));
  const first = () => validateTable(raw);
  assert.throws(first, (e: unknown) => {
    assert.ok(e instanceof TableError);
    assert.match(e.message, /badbox/);
    assert.match(e.message, /奖励 #1/);
    return true;
  });
  // 逐项修复后能继续暴露后续问题。
  const fixed = structuredClone(raw);
  const box = fixed.boxes[0];
  box.rewards = [
    { id: 1, name: '剑', kind: 'equipment', weight: 1, group: 'g1' },
    { id: 2, name: '盾', kind: 'equipment', weight: 2, group: 'ghost' },
  ];
  assert.throws(() => validateTable(fixed), /奖励 #2.*不存在的保底组 "ghost"/);
  box.rewards[1].group = 'g2';
  assert.throws(() => validateTable(fixed), /priority 同为 1/);
});

test('消耗品声明 firstOnly 被拒', () => {
  const raw = {
    boxes: [
      {
        id: 'b',
        rewards: [
          { id: 1, name: '水', kind: 'consumable', weight: 1, firstOnly: true },
        ],
      },
    ],
  };
  assert.throws(() => validateTable(raw), /奖励 #1.*消耗品/);
});

test('路径搜索：hand1 可到达 #1，hand2 因已拥有不可达', () => {
  const { table } = load('mini-pity.json');
  const sc1 = table.scenarios.hand1!;
  const start1 = initialState(table, [], sc1.initialCounters ?? {});
  const path = findPath(table, start1, sc1.boxes, 1);
  assert.ok(path.obtainedAt >= 1 && path.obtainedAt <= 2);
  // 联合概率等于分支概率之积。
  const product = path.steps.reduce(
    (acc, s) => acc.mul(s.branchProbability),
    Fraction.ONE,
  );
  assert.ok(product.equals(path.jointProbability));
  // 路径逐步记录了候选权重与生效组。
  assert.ok(path.steps.every((s) => s.pool.length > 0 && s.poolWeight > 0));

  const sc2 = table.scenarios.hand2!;
  const start2 = initialState(table, sc2.initialEquipment ?? [], sc2.initialCounters ?? {});
  assert.throws(() => findPath(table, start2, sc2.boxes, 1), PathNotFoundError);
});

test('路径目标在 demo1 long 中可达且步骤序列合法', () => {
  const { table } = load('demo1.json');
  const sc = table.scenarios.long!;
  const start = initialState(table, sc.initialEquipment ?? [], sc.initialCounters ?? {});
  const path = findPath(table, start, sc.boxes, 3);
  const step = path.steps.find((s) => s.chosenRewardId === 3)!;
  assert.ok(step);
  // 命中 #3 时它必须在当抽候选池中。
  assert.ok(step.pool.some((c) => c.rewardId === 3));
});
