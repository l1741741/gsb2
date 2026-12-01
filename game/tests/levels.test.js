import test from 'node:test';
import assert from 'node:assert/strict';
import { LEVELS, getLevel } from '../src/engine/levels.js';
import { validateLevelDefinition, snapshotState } from '../src/engine/engine.js';
import { GameSession } from '../src/engine/session.js';
import { runReplay } from '../src/engine/replay.js';

function runCommands(level, commands, capacityOverride) {
  const target = capacityOverride === undefined
    ? level
    : { ...level, battery: { ...level.battery, capacity: capacityOverride } };
  const session = new GameSession(target);
  const errors = [];
  for (const [index, cmd] of commands.entries()) {
    const outcome = session.apply(cmd);
    if (!outcome.ok) {
      errors.push({ index, code: outcome.error.code, message: outcome.error.message, cmd });
      if (outcome.error.code !== 'GAME_OVER') break;
    }
  }
  return { session, errors };
}

test('所有关卡定义通过结构与规则自检', () => {
  assert.ok(LEVELS.length >= 3, '至少三张原创关卡');
  const ids = new Set();
  for (const level of LEVELS) {
    ids.add(level.id);
    const problems = validateLevelDefinition(level);
    assert.deepEqual(problems, [], `${level.id} 定义问题：${problems.join('；')}`);
    assert.ok(level.demo.length > 0, `${level.id} 必须提供演示解法`);
    assert.ok(level.briefing && level.hint, `${level.id} 需要说明与提示`);
  }
  assert.equal(ids.size, LEVELS.length, '关卡 id 唯一');
});

for (const level of LEVELS) {
  test(`关卡 ${level.id}「${level.name}」的标准解法全部合法并通关`, () => {
    const { session, errors } = runCommands(level, level.demo);
    const hardErrors = errors.filter((e) => e.code !== 'GAME_OVER');
    assert.deepEqual(hardErrors, [], `存在非法指令：${JSON.stringify(hardErrors, null, 2)}`);
    assert.equal(session.state.status, 'won',
      `demo 应通关，实际 ${session.state.status}@turn${session.state.turn}`);
    assert.equal(session.state.turn, level.demo.length, '每条指令恰好一个回合');
    assert.ok(session.state.battery.energy > 0, '通关时电池应仍有余量');
    // 所有必保检查点完成。
    for (const cp of level.devices.filter((d) => d.loadType === 'checkpoint')) {
      assert.ok(session.state.devices[cp.id].progress >= (cp.need ?? 1));
    }
  });

  test(`关卡 ${level.id} 的 demo 可导出回放并确定性重放`, () => {
    const session = new GameSession(level);
    for (const cmd of level.demo) session.apply(cmd);
    assert.equal(session.state.status, 'won');
    const replay = session.toReplay();
    const json = JSON.stringify(replay);
    const rerun = runReplay(level, json);
    assert.equal(rerun.ok, true);
    assert.equal(rerun.session.state.status, 'won');
    assert.deepEqual(
      snapshotState(rerun.session.state),
      snapshotState(session.state),
    );
  });
}

test('L3「舍负保检」：出厂容量下不断开非必要负载必然耗尽', () => {
  const l3 = getLevel('L3');
  assert.ok(l3, 'L3 存在');
  // 从标准解法中去掉两条 load 分合指令，其余动作保留（小队仍会走到负载旁）。
  const naive = l3.demo.filter((cmd) => cmd.t !== 'load');
  const { session, errors } = runCommands(l3, naive);
  assert.equal(session.state.status, 'lost');
  assert.equal(session.state.reason, 'battery-depleted');
  // 耗尽发生在接线完成之前：L3 解法需要 58 个回合。
  assert.ok(session.state.turn < l3.demo.length, `耗尽回合 ${session.state.turn} 应早于通关回合 ${l3.demo.length}`);
  assert.ok(errors.some((e) => e.code === 'GAME_OVER'));
});

test('L3「舍负保检」：断开两个非必要负载的标准解法在出厂容量下通关', () => {
  const l3 = getLevel('L3');
  const { session } = runCommands(l3, l3.demo);
  assert.equal(session.state.status, 'won');
  assert.equal(session.state.devices.LAMP.enabled, false);
  assert.equal(session.state.devices.PUMP.enabled, false);
  assert.ok(session.state.battery.energy >= 10, '削负载后应有可感知的电量余量');
});

test('L3 配平证据：全负载脚本通关所需最小容量显著高于出厂容量', () => {
  const l3 = getLevel('L3');
  const naive = l3.demo.filter((cmd) => cmd.t !== 'load');
  let naiveMin = null;
  for (let cap = 1; cap <= 500; cap += 1) {
    const { session } = runCommands(l3, naive, cap);
    if (session.state.status === 'won') {
      naiveMin = cap;
      break;
    }
  }
  assert.notEqual(naiveMin, null, '足够大的容量下全负载脚本可以通关（证明规则本身正确）');
  assert.ok(naiveMin > l3.battery.capacity,
    `全负载最小容量 ${naiveMin} 应大于出厂容量 ${l3.battery.capacity}，削负载才是必需策略`);
});

test('L4 依赖链：demo 末回合结算包含 K1 先于 K2 的响应波次', () => {
  const l4 = getLevel('L4');
  const session = new GameSession(l4);
  for (const cmd of l4.demo) session.apply(cmd);
  const waves = session.state.lastReport.responses;
  const k1 = waves.find((r) => r.id === 'K1');
  const k2 = waves.find((r) => r.id === 'K2');
  assert.ok(k1 && k2, '末回合应重新求解并响应两台接触器');
  assert.ok(k1.wave < k2.wave, 'K1 响应波次应早于 K2');
});
