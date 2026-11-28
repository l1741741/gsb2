/** 确定性测试：同一串操作每次结果一致；重开可复现；回放与实时一致。 */

import assert from 'node:assert/strict';
import test from 'node:test';

import { Engine, fingerprint } from '../src/engine.ts';
import { LEVELS, LEVEL_1, LEVEL_1_SOLUTION, LEVEL_2, LEVEL_2_SOLUTION } from '../src/levels.ts';
import { checkDeterminism, replay } from '../src/replay.ts';
import { move, rewind, wait, type Command } from '../src/types.ts';

test('两关参考解法重放两次，逐回合指纹与事件流完全一致', () => {
  for (const { level, solution } of LEVELS) {
    assert.equal(checkDeterminism(level, solution), null, `${level.id} 出现分歧`);
  }
});

test('回放结果与实时逐步执行一致', () => {
  const live = new Engine(LEVEL_2);
  for (const cmd of LEVEL_2_SOLUTION) live.apply(cmd);
  const r = replay(LEVEL_2, LEVEL_2_SOLUTION);
  assert.equal(fingerprint(live), r.fingerprint);
  assert.deepEqual(JSON.parse(JSON.stringify(live.events)), JSON.parse(JSON.stringify(r.events)));
});

test('重开后状态与全新引擎一致，重打同一剧本结果一致', () => {
  const e = new Engine(LEVEL_1);
  for (const cmd of LEVEL_1_SOLUTION.slice(0, 5)) e.apply(cmd);
  e.restart();
  const fresh = new Engine(LEVEL_1);
  assert.equal(fingerprint(e), fingerprint(fresh));
  for (const cmd of LEVEL_1_SOLUTION) e.apply(cmd);
  const r = replay(LEVEL_1, LEVEL_1_SOLUTION);
  assert.equal(fingerprint(e), r.fingerprint);
  assert.equal(e.won, true);
});

test('包含被挡、倒走、影子消失的混合剧本确定性', () => {
  const script: Command[] = [
    move('up'),          // 撞墙
    move('right'),
    wait(),
    move('left'),
    rewind(),
    wait(),
    move('right'),
    move('right'),
    rewind(),            // 预算已用完 → 拒绝
    wait(),
  ];
  assert.equal(checkDeterminism(LEVEL_1, script), null);
});
