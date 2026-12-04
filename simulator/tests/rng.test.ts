import test from 'node:test';
import assert from 'node:assert/strict';
import { Random } from '../src/rng.ts';

test('同一种子产生完全相同的序列，不同种子序列不同', () => {
  const a = new Random(42);
  const b = new Random(42);
  const c = new Random(43);
  const seqA = Array.from({ length: 100 }, () => a.nextUint());
  const seqB = Array.from({ length: 100 }, () => b.nextUint());
  const seqC = Array.from({ length: 100 }, () => c.nextUint());
  assert.deepEqual(seqA, seqB);
  assert.notDeepEqual(seqA, seqC);
});

test('种子 0 也能产生完整周期内不立即重复的序列', () => {
  const random = new Random(0);
  const first = random.nextUint();
  for (let i = 0; i < 1000; i += 1) random.nextUint();
  assert.notEqual(random.nextUint(), first);
});

test('pickWeighted 永不选中零权重项', () => {
  const random = new Random(7);
  for (let i = 0; i < 500; i += 1) {
    const index = random.pickWeighted([0, 1, 0]);
    assert.equal(index, 1);
  }
});

test('pickWeighted 的分布与权重比例一致（确定性抽样）', () => {
  const random = new Random(99);
  const counts = [0, 0, 0];
  const trials = 3000;
  for (let i = 0; i < trials; i += 1) {
    counts[random.pickWeighted([1, 2, 3])] += 1;
  }
  // 期望比例 1/6、2/6、3/6，允许 4% 抽样误差。
  assert.ok(Math.abs(counts[0] / trials - 1 / 6) < 0.04);
  assert.ok(Math.abs(counts[1] / trials - 2 / 6) < 0.04);
  assert.ok(Math.abs(counts[2] / trials - 3 / 6) < 0.04);
});

test('pickWeighted 使用整数抽样，边界确定可复现', () => {
  const random1 = new Random(123);
  const random2 = new Random(123);
  const weights = [5, 3, 2];
  const picks1 = Array.from({ length: 50 }, () => random1.pickWeighted(weights));
  const picks2 = Array.from({ length: 50 }, () => random2.pickWeighted(weights));
  assert.deepEqual(picks1, picks2);
});
