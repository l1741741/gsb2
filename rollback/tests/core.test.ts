/**
 * core.test.ts —— 固定步长模拟的确定性与规则次序测试。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  CHARGE_MAX,
  cloneState,
  COLLISION_DISTANCE,
  createInitialState,
  DODGE_COST,
  DODGE_DURATION,
  hashState,
  inputsEqual,
  MOVE_SPEED,
  NEUTRAL_INPUT,
  serializeState,
  step,
  type GameState,
  type PlayerInput,
} from '../src/core.ts';

const move = (dir: PlayerInput['dir']): PlayerInput => ({ action: 'move', dir });
const dodge = (dir: PlayerInput['dir']): PlayerInput => ({ action: 'dodge', dir });
const charge: PlayerInput = { action: 'charge', dir: 'none' };

test('初始状态包含位置、体力、蓄力、闪避剩余时间', () => {
  const s = createInitialState();
  assert.equal(s.step, 0);
  for (const p of s.players) {
    assert.equal(p.charge, 0);
    assert.equal(p.dodgeRemaining, 0);
    assert.ok(p.stamina > 0);
    assert.equal(typeof p.x, 'number');
    assert.equal(typeof p.y, 'number');
  }
  assert.equal(s.players[0].x, 20);
  assert.equal(s.players[1].x, 80);
});

test('同样的状态与输入推进任意次，结果完全确定', () => {
  const run = () => {
    let s = createInitialState();
    for (let t = 0; t < 10; t++) {
      s = step(s, [move('right'), move('left')]).state;
    }
    return hashState(s);
  };
  assert.equal(run(), run());
});

test('移动按固定步长改变位置并被场地夹断', () => {
  let s = createInitialState();
  const before = s.players[0].x;
  s = step(s, [move('right'), NEUTRAL_INPUT]).state;
  assert.equal(s.players[0].x, before + MOVE_SPEED);
  // 一直向左会被夹在场地左边界，不会变成负数。
  for (let i = 0; i < 100; i++) s = step(s, [move('left'), NEUTRAL_INPUT]).state;
  assert.ok(s.players[0].x >= 0);
});

test('蓄力只在非闪避、未移动且有体力时增长，且有上限', () => {
  let s = createInitialState();
  s = step(s, [charge, NEUTRAL_INPUT]).state;
  assert.ok(s.players[0].charge > 0);
  const afterMove = step(s, [move('right'), NEUTRAL_INPUT]).state;
  assert.equal(afterMove.players[0].charge, s.players[0].charge);
  for (let i = 0; i < 200; i++) s = step(s, [charge, NEUTRAL_INPUT]).state;
  assert.equal(s.players[0].charge, CHARGE_MAX);
});

test('闪避消耗体力、置无敌并在 DODGE_DURATION 步后结束', () => {
  let s = createInitialState();
  const staminaBefore = s.players[0].stamina;
  const r = step(s, [dodge('right'), NEUTRAL_INPUT]);
  s = r.state;
  const dodgeEvent = r.events.find((e) => e.kind === 'dodgeStart');
  assert.ok(dodgeEvent);
  assert.equal(s.players[0].stamina, staminaBefore - DODGE_COST + 3 /* 本步回复 */);
  assert.equal(s.players[0].dodgeRemaining, DODGE_DURATION - 1);
  for (let i = 0; i < DODGE_DURATION; i++) s = step(s, [NEUTRAL_INPUT, NEUTRAL_INPUT]).state;
  assert.equal(s.players[0].dodgeRemaining, 0);
});

test('体力不足时闪避不会触发，也不会产生无敌', () => {
  let s = createInitialState();
  s.players[0].stamina = DODGE_COST - 1;
  const r = step(s, [dodge('right'), NEUTRAL_INPUT]);
  assert.equal(r.events.some((e) => e.kind === 'dodgeStart'), false);
  assert.equal(r.state.players[0].dodgeRemaining, 0);
});

test('同一步先触发闪避再判碰撞：无敌方免伤，非无敌方受罚', () => {
  // 两人圆心距恰为碰撞阈值 6；P0 本步触发向下闪避，推进后仍贴在阈值上。
  let s = createInitialState();
  s.players[0].x = 50;
  s.players[0].y = 21;
  s.players[1].x = 50;
  s.players[1].y = 27;
  s.players[0].stamina = 100;
  s.players[1].stamina = 100;
  s.players[1].charge = 40;
  const r = step(s, [dodge('down'), NEUTRAL_INPUT]);
  const collision = r.events.find((e) => e.kind === 'collision');
  assert.ok(collision && collision.kind === 'collision');
  assert.deepEqual(collision.invulnerable, [0]);
  assert.deepEqual(collision.hit, [1]);
  // P0 不扣碰撞体力（只付闪避成本），P1 被夹到 100 后再扣碰撞惩罚。
  assert.equal(r.state.players[0].stamina, 100 - DODGE_COST + 3);
  assert.equal(r.state.players[1].stamina, 100 - 20);
  // P1 蓄力被清零。
  assert.equal(r.state.players[1].charge, 0);
});

test('两人都无敌时碰撞互相穿过，没有任何惩罚', () => {
  // 预置两人已在闪避中（dodgeRemaining>0），本步不触发新位移指令，
  // 但闪避位移仍按朝向推进；把摆位设为推进后正好重叠。
  let s = createInitialState();
  s.players[0].x = 41;
  s.players[1].x = 59;
  s.players[0].facing = 'right';
  s.players[1].facing = 'left';
  s.players[0].dodgeRemaining = 3;
  s.players[1].dodgeRemaining = 3;
  s.players[0].stamina = 50;
  s.players[1].stamina = 50;
  const r = step(s, [NEUTRAL_INPUT, NEUTRAL_INPUT]);
  // 各推进 9 后两人都到 x=50，距离 0。
  const collision = r.events.find((e) => e.kind === 'collision');
  assert.ok(collision && collision.kind === 'collision');
  assert.deepEqual(collision.invulnerable.sort(), [0, 1]);
  assert.deepEqual(collision.hit, []);
  // 双方都不扣碰撞惩罚，只拿普通回复。
  assert.equal(r.state.players[0].stamina, 53);
  assert.equal(r.state.players[1].stamina, 53);
  assert.equal(r.state.players[0].charge, 0);
  assert.equal(r.state.players[1].charge, 0);
});

test('碰撞每步至多结算一次，计数随结算增加', () => {
  let s = createInitialState();
  s.players[0].x = 47;
  s.players[1].x = 53;
  const total0 = s.collisionCount;
  s = step(s, [NEUTRAL_INPUT, NEUTRAL_INPUT]).state;
  assert.equal(s.collisionCount, total0 + 1);
  // 被推开后下一步不再接触，不会再结算。
  s = step(s, [NEUTRAL_INPUT, NEUTRAL_INPUT]).state;
  assert.equal(s.collisionCount, total0 + 1);
});

test('序列化与哈希对相同状态稳定、对不同状态可区分', () => {
  const s = createInitialState();
  assert.equal(hashState(s), hashState(cloneState(s)));
  const s2 = step(s, [move('right'), NEUTRAL_INPUT]).state;
  assert.notEqual(hashState(s), hashState(s2));
  assert.doesNotThrow(() => JSON.parse(serializeState(s2)));
});

test('inputsEqual 区分动作与方向', () => {
  assert.equal(inputsEqual(move('left'), move('left')), true);
  assert.equal(inputsEqual(move('left'), move('right')), false);
  assert.equal(inputsEqual(dodge('up'), charge), false);
});

test('cloneState 是深拷贝，改副本不影响原件', () => {
  const s: GameState = createInitialState();
  const c = cloneState(s);
  c.players[0].x = 999;
  c.collisionCount = 999;
  assert.notEqual(s.players[0].x, c.players[0].x);
  assert.notEqual(s.collisionCount, c.collisionCount);
});
