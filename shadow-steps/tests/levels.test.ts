/** 关卡测试：两关可解，且都必须靠影子按住机关才能通过。 */

import assert from 'node:assert/strict';
import test from 'node:test';

import { Engine } from '../src/engine.ts';
import {
  LEVEL_1,
  LEVEL_1_SOLUTION,
  LEVEL_2,
  LEVEL_2_SOLUTION,
} from '../src/levels.ts';
import { move, wait } from '../src/types.ts';

test('第一关：参考解法通关', () => {
  const e = new Engine(LEVEL_1);
  for (const cmd of LEVEL_1_SOLUTION) e.apply(cmd);
  assert.equal(e.won, true);
});

test('第一关：不倒走会被关上的门挡住', () => {
  const e = new Engine(LEVEL_1);
  e.apply(move('right')); // 踩 S，门 D 打开
  e.apply(move('right')); // 离开 S，门 D 关闭
  const evs = e.apply(move('right')); // 试图进门
  const blocked = evs.find((ev) => ev.type === 'playerBlocked');
  assert.equal(blocked?.type, 'playerBlocked');
  if (blocked?.type === 'playerBlocked') assert.equal(blocked.reason, 'door');
  assert.equal(e.won, false);
});

test('第二关：参考解法通关', () => {
  const e = new Engine(LEVEL_2);
  for (const cmd of LEVEL_2_SOLUTION) e.apply(cmd);
  assert.equal(e.won, true);
});

test('第二关：玩家穿过门 B 的那一刻，是影子在踩住开关 b', () => {
  const e = new Engine(LEVEL_2);
  // 参考解法 = 18 步前置 + 倒走 + 7 步左移；先走到倒走后第 4 步
  const pre = LEVEL_2_SOLUTION.slice(0, 19 + 4);
  for (const cmd of pre) e.apply(cmd);
  // 此时玩家站在 (4,5)，影子应站在开关 b (5,5) 上，门 B 打开
  assert.deepEqual(e.player, { x: 4, y: 5 });
  assert.equal(e.doorsOpen['B'], true);
  const holder = e.shadows.find((s) => s.x === 5 && s.y === 5);
  assert.ok(holder, '影子应站在开关 b 上');
  // 下一步玩家穿过门 B
  const evs = e.apply(LEVEL_2_SOLUTION[23]!);
  const cross = evs.find((ev) => ev.type === 'playerMove');
  assert.equal(cross?.type, 'playerMove');
  if (cross?.type === 'playerMove') assert.deepEqual(cross.to, { x: 3, y: 5 });
});

test('第二关：不倒走则到不了门 B', () => {
  const e = new Engine(LEVEL_2);
  const cmds = [
    ...Array.from({ length: 8 }, () => move('right')),
    ...Array.from({ length: 3 }, () => move('down')),
    ...Array.from({ length: 5 }, () => move('left')),
    wait(),
    wait(),
    move('left'), // 离开开关 b，门 B 关闭
  ];
  for (const cmd of cmds) e.apply(cmd);
  const evs = e.apply(move('left')); // 试图进入门 B
  const blocked = evs.find((ev) => ev.type === 'playerBlocked');
  assert.equal(blocked?.type, 'playerBlocked');
  if (blocked?.type === 'playerBlocked') assert.equal(blocked.reason, 'door');
  assert.equal(e.won, false);
});
