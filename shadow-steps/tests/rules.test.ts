/** 规则边界测试：同踩开关、影子消失时机、门下占用、停留与继续。 */

import assert from 'node:assert/strict';
import test from 'node:test';

import { Engine } from '../src/engine.ts';
import { LEVEL_1 } from '../src/levels.ts';
import { parseLevel } from '../src/level.ts';
import { move, rewind, wait } from '../src/types.ts';

test('两个单位同踩一个开关：都计入；离开一个后开关仍按住', () => {
  const e = new Engine(LEVEL_1);
  e.apply(move('right'));
  e.apply(wait());
  e.apply(wait());
  e.apply(rewind());
  // T1'：玩家与影子都走到开关 S 上
  const t1 = e.apply(move('right'));
  const press = t1.find((ev) => ev.type === 'switchPress');
  assert.equal(press?.type, 'switchPress');
  if (press?.type === 'switchPress') {
    assert.deepEqual(press.by, ['player', 'shadow#1']);
  }
  // T2'：玩家离开，影子留下 —— 不得发出 switchRelease / doorClose
  const t2 = e.apply(move('right'));
  assert.equal(t2.some((ev) => ev.type === 'switchRelease'), false);
  assert.equal(t2.some((ev) => ev.type === 'doorClose'), false);
  assert.equal(e.doorsOpen['D'], true);
});

test('影子的最后一个动作不触发机关：脚本耗尽后在机关判定前消失', () => {
  // 小关卡：P S D E 一字排开
  const level = parseLevel({
    id: 'test-tiny',
    name: '一字走廊',
    rows: ['######', '#PdDE#', '######'],
    rewindSteps: 1,
    maxRewinds: 1,
  });
  const e = new Engine(level);
  e.apply(move('right')); // T1 踩 S，门 D 打开
  e.apply(rewind());      // 回到 T0，影子脚本 [R]
  // T1'：影子唯一的动作是走到 S 上，但当回合末就消失，不参与机关判定
  const t1 = e.apply(wait());
  assert.equal(t1.some((ev) => ev.type === 'shadowEnd'), true);
  assert.equal(t1.some((ev) => ev.type === 'switchPress'), false);
  assert.equal(t1.some((ev) => ev.type === 'doorOpen'), false);
  assert.equal(e.doorsOpen['D'], false);
});

test('门在玩家脚下关闭：可以走出，但不能走回', () => {
  const e = new Engine(LEVEL_1);
  e.apply(move('right'));
  e.apply(wait());
  e.apply(wait());
  e.apply(rewind());
  e.apply(move('right'));
  e.apply(move('right'));
  const t3 = e.apply(move('right')); // 玩家站上打开的门 D，影子消失，门在脚下关闭
  const under = t3.find((ev) => ev.type === 'doorClosedUnder');
  assert.equal(under?.type, 'doorClosedUnder');
  if (under?.type === 'doorClosedUnder') assert.equal(under.unit, 'player');
  // 走出关闭的门格：允许
  const out = e.apply(move('right'));
  assert.equal(out.some((ev) => ev.type === 'playerMove'), true);
  // 走回关闭的门格：拒绝，玩家原地停留
  const back = e.apply(move('left'));
  const blocked = back.find((ev) => ev.type === 'playerBlocked');
  assert.equal(blocked?.type, 'playerBlocked');
  if (blocked?.type === 'playerBlocked') assert.equal(blocked.reason, 'door');
  assert.deepEqual(e.player, { x: 6, y: 2 });
});

test('影子被挡时停留，脚本照常消耗，下一回合继续执行后续脚本', () => {
  const level = parseLevel({
    id: 'test-inverted',
    name: '反向门',
    rows: ['#######', '#P.xXE#', '#######'],
    rewindSteps: 4,
    maxRewinds: 1,
    invertedDoors: ['X'],
  });
  const e = new Engine(level);
  e.apply(move('right')); // T1 (2,1)
  e.apply(move('right')); // T2 (3,1) 踩 x，X 关闭
  e.apply(move('right')); // T3 被 X 挡
  e.apply(move('right')); // T4 再被 X 挡
  e.apply(rewind());      // 回 T0，影子脚本 [R,R,R,R]
  e.apply(wait());        // T1' 影子 (2,1)
  e.apply(wait());        // T2' 影子 (3,1)，X 关闭
  const b1 = e.apply(wait()); // T3' 影子第三次 R 被挡，停留
  assert.equal(b1.find((ev) => ev.type === 'shadowBlocked')?.type, 'shadowBlocked');
  const b2 = e.apply(wait()); // T4' 影子继续执行第四条脚本（仍被挡），随后消失
  const blocked2 = b2.find((ev) => ev.type === 'shadowBlocked');
  assert.equal(blocked2?.type, 'shadowBlocked');
  if (blocked2?.type === 'shadowBlocked') assert.deepEqual(blocked2.at, { x: 3, y: 1 });
  assert.equal(b2.some((ev) => ev.type === 'shadowEnd'), true);
  assert.equal(e.shadows.length, 0);
});

test('玩家被挡：回合照常推进，动作照常入日志', () => {
  const e = new Engine(LEVEL_1);
  e.apply(move('up')); // (2,1) 是地板，正常移动
  const evs = e.apply(move('up')); // 再向上是墙
  assert.equal(evs.find((ev) => ev.type === 'playerBlocked')?.type, 'playerBlocked');
  assert.equal(e.turn, 2);
  assert.equal(e.log.length, 2);
  assert.deepEqual(e.player, { x: 2, y: 1 });
});

test('倒走预算：用完后拒绝；第 0 回合拒绝且不消耗预算', () => {
  const e = new Engine(LEVEL_1); // maxRewinds = 1
  const denied0 = e.apply(rewind());
  assert.equal(denied0[0]?.type, 'rewindDenied');
  assert.equal(e.rewindsLeft, 1);
  e.apply(move('right'));
  e.apply(rewind());
  assert.equal(e.rewindsLeft, 0);
  const denied1 = e.apply(rewind());
  assert.equal(denied1[0]?.type, 'rewindDenied');
  assert.equal(e.rewindsLeft, 0);
});

test('通关后的指令被忽略，不再产生状态变化', () => {
  const e = new Engine(LEVEL_1);
  const solution = [move('right'), wait(), wait(), rewind(),
    move('right'), move('right'), move('right'), move('right'), move('right')];
  for (const cmd of solution) e.apply(cmd);
  assert.equal(e.won, true);
  const before = JSON.stringify(e.player);
  const evs = e.apply(move('left'));
  assert.equal(evs[0]?.type, 'actionIgnored');
  assert.equal(JSON.stringify(e.player), before);
});
