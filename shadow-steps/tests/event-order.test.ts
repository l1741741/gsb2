/** 事件顺序测试：同一回合内事件必须按固定顺序发出。 */

import assert from 'node:assert/strict';
import test from 'node:test';

import { Engine, type GameEventType } from '../src/engine.ts';
import { LEVEL_1, LEVEL_1_SOLUTION } from '../src/levels.ts';
import { parseLevel } from '../src/level.ts';
import { move, rewind, wait } from '../src/types.ts';

const types = (events: { type: GameEventType }[]): GameEventType[] => events.map((e) => e.type);

test('倒走指令的事件顺序：rewind → shadowSpawn → 机关重算', () => {
  const e = new Engine(LEVEL_1);
  e.apply(move('right')); // 踩上开关 S，门 D 打开
  e.apply(wait());
  e.apply(wait());
  const evs = e.apply(rewind());
  assert.deepEqual(types(evs), ['rewind', 'shadowSpawn', 'switchRelease', 'doorClose']);
  const rw = evs[0]!;
  assert.equal(rw.type, 'rewind');
  if (rw.type === 'rewind') {
    assert.equal(rw.from, 3);
    assert.equal(rw.to, 0);
    assert.equal(rw.scriptLength, 3);
    assert.equal(rw.rewindsLeft, 0);
  }
});

test('影子消失回合的事件顺序：行动 → 玩家 → 影子 → 影子消失 → 开关 → 门 → 门下占用', () => {
  const e = new Engine(LEVEL_1);
  // 参考解法走到倒走后的第 3 回合：影子脚本耗尽，门 D 在玩家脚下关闭
  const steps = LEVEL_1_SOLUTION.slice(0, 4 + 3); // R W W ⏪ R R R
  let last: ReturnType<Engine['apply']> = [];
  for (const cmd of steps) last = e.apply(cmd);
  assert.deepEqual(types(last), [
    'action',
    'playerMove',
    'shadowWait',
    'shadowEnd',
    'switchRelease',
    'doorClose',
    'doorClosedUnder',
  ]);
});

test('影子被门挡住的事件顺序：玩家行动在前，影子停留在后', () => {
  // 反向门 X：开关 x 未被踩时打开。影子重放时踩上 x，X 关闭，下一步被挡。
  const level = parseLevel({
    id: 'test-inverted',
    name: '反向门',
    rows: ['#######', '#P.xXE#', '#######'],
    rewindSteps: 3,
    maxRewinds: 1,
    invertedDoors: ['X'],
  });
  const e = new Engine(level);
  e.apply(move('right')); // T1 (2,1)
  e.apply(move('right')); // T2 (3,1) 踩上 x，X 关闭
  e.apply(move('right')); // T3 玩家被 X 挡住
  e.apply(rewind());      // 回到 T0，影子脚本 [R,R,R]
  e.apply(wait());        // T1' 影子 → (2,1)
  e.apply(wait());        // T2' 影子 → (3,1)，X 再次关闭
  const evs = e.apply(wait()); // T3' 影子重放第三个 R，被 X 挡住；影子消失后 x 松开，X 重新打开
  assert.deepEqual(types(evs), [
    'action',
    'playerWait',
    'shadowBlocked',
    'shadowEnd',
    'switchRelease',
    'doorOpen',
  ]);
  const blocked = evs.find((ev) => ev.type === 'shadowBlocked');
  assert.equal(blocked?.type, 'shadowBlocked');
  if (blocked?.type === 'shadowBlocked') {
    assert.equal(blocked.reason, 'door');
    assert.deepEqual(blocked.at, { x: 3, y: 1 });
  }
});

test('通关事件是本回合最后一个事件', () => {
  const e = new Engine(LEVEL_1);
  let last: ReturnType<Engine['apply']> = [];
  for (const cmd of LEVEL_1_SOLUTION) last = e.apply(cmd);
  assert.equal(last.at(-1)?.type, 'win');
  assert.equal(e.won, true);
});
