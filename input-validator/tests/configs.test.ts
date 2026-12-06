/**
 * 需求 6：两份配置在三组点名序列上的端到端对比。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { InputEngine, analyze } from '../src/index.ts';
import { conflictedConfig } from '../configs/conflicted.ts';
import { fixedConfig } from '../configs/fixed.ts';
import {
  shoulderWheelSequence,
  hysteresisSweepSequence,
  disconnectSequence,
} from '../configs/scenarios.ts';

function run(config: typeof fixedConfig, events: typeof shoulderWheelSequence) {
  return new InputEngine(config).replay(events);
}

test('按住肩键开轮盘再推摇杆：冲突配置双触发，修正配置只触发轮盘选择', () => {
  const bad = run(conflictedConfig, shoulderWheelSequence).filter((r) => r.kind === 'trigger');
  const good = run(fixedConfig, shoulderWheelSequence).filter((r) => r.kind === 'trigger');

  const badActions = bad.map((r) => r.action).sort();
  assert.ok(badActions.includes('moveForward'));
  assert.ok(badActions.includes('wheelSelectUp'));

  const goodActions = good.map((r) => r.action);
  assert.ok(goodActions.includes('wheelSelectUp'));
  assert.ok(!goodActions.includes('moveForward'));
});

test('两份配置在轮盘序列上都正确维护开/关轮盘的状态转换', () => {
  for (const config of [conflictedConfig, fixedConfig]) {
    const e = new InputEngine(config);
    e.replay(shoulderWheelSequence);
    assert.deepEqual([...e.getStateStack()], ['explore']);
  }
});

test('轴来回擦阈值：两份配置都只在越过启用/松开阈值时产生边沿', () => {
  for (const config of [conflictedConfig, fixedConfig]) {
    const recs = run(config, hysteresisSweepSequence);
    const triggers = recs.filter((r) => r.kind === 'trigger');
    const releases = recs.filter((r) => r.kind === 'release');
    assert.equal(triggers.length, 2, '应只有两次激活');
    assert.equal(releases.length, 2, '应只有两次释放');
    assert.deepEqual(triggers.map((r) => r.t), [20, 60]);
    assert.deepEqual(releases.map((r) => r.t), [40, 70]);
  }
});

test('第二只手柄中途断开：只释放它的动作，另一只到自己松开时才释放', () => {
  for (const config of [conflictedConfig, fixedConfig]) {
    const recs = run(config, disconnectSequence);
    assert.deepEqual(
      recs.map((r) => `${r.t}:${r.device}:${r.kind}:${r.action}`),
      [
        '10:0:trigger:moveForward',
        '20:1:trigger:moveBack',
        '30:1:release:moveBack',
        '40:0:release:moveForward',
      ],
    );
  }
});

test('静态报告：冲突配置有发现，修正配置清零', () => {
  assert.ok(analyze(conflictedConfig).conflicts.length >= 3);
  assert.ok(analyze(conflictedConfig).unreachable.length >= 3);
  const fixed = analyze(fixedConfig);
  assert.equal(fixed.conflicts.length, 0);
  assert.equal(fixed.unreachable.length, 0);
  assert.equal(fixed.schemaErrors.length, 0);
});
