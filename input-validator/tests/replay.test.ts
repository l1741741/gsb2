/**
 * 需求 5：带时间/设备编号的回放、双设备按住状态隔离、断开清理、输出时间排序。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { InputEngine } from '../src/index.ts';
import { fixedConfig } from '../configs/fixed.ts';
import type { ActionRecord, InputEvent } from '../src/types.ts';

function connect(device: number, t: number): InputEvent {
  return { t, device, type: 'connect' };
}

test('两台设备各自维护按住状态，同一动作可在两台设备上独立触发', () => {
  const e = new InputEngine(fixedConfig);
  e.replay([
    connect(0, 0),
    connect(1, 1),
    { t: 10, device: 0, type: 'axis', axis: 'leftY', value: -0.8 },
    { t: 20, device: 1, type: 'axis', axis: 'leftY', value: 0.8 },
  ]);
  assert.deepEqual(e.getActiveActions(0), ['moveForward']);
  assert.deepEqual(e.getActiveActions(1), ['moveBack']);
});

test('断开一台只清理它自己的动作，另一台不受影响', () => {
  const e = new InputEngine(fixedConfig);
  const recs = e.replay([
    connect(0, 0),
    connect(1, 1),
    { t: 10, device: 0, type: 'axis', axis: 'leftY', value: -0.8 },
    { t: 20, device: 1, type: 'axis', axis: 'leftY', value: 0.8 },
    { t: 30, device: 1, type: 'disconnect' },
  ]);
  // 断开产生且仅产生设备 1 的释放记录
  const disconnectRecs = recs.filter((r) => r.t === 30);
  assert.equal(disconnectRecs.length, 1);
  assert.equal(disconnectRecs[0]!.device, 1);
  assert.equal(disconnectRecs[0]!.kind, 'release');
  assert.equal(disconnectRecs[0]!.action, 'moveBack');
  // 设备 0 的动作原样保留
  assert.deepEqual(e.getActiveActions(0), ['moveForward']);
  assert.deepEqual(e.getActiveActions(1), []);
});

test('设备重连后是干净状态：断开前按住的键不会残留', () => {
  const e = new InputEngine(fixedConfig);
  e.replay([
    connect(0, 0),
    { t: 10, device: 0, type: 'button', code: 'A', pressed: true },
    { t: 20, device: 0, type: 'disconnect' },
    connect(0, 30),
  ]);
  assert.deepEqual(e.getActiveActions(0), []);
  assert.deepEqual(e.getActiveUnits(0), []);
  // 没有重放按下事件之前，单独发松开也不会触发任何东西
  assert.deepEqual(
    e.handle({ t: 40, device: 0, type: 'button', code: 'A', pressed: false }),
    [],
  );
});

test('replay 对乱序输入按时间排序，同时间保持原顺序', () => {
  const e = new InputEngine(fixedConfig);
  const shuffled: InputEvent[] = [
    { t: 30, device: 0, type: 'axis', axis: 'leftY', value: 0 },
    connect(0, 0),
    { t: 10, device: 0, type: 'axis', axis: 'leftY', value: -0.8 },
  ];
  const recs = e.replay(shuffled);
  const times = recs.map((r) => r.t);
  assert.deepEqual(times, [...times].sort((a, b) => a - b));
});

test('时间戳回退抛错', () => {
  const e = new InputEngine(fixedConfig);
  e.handle(connect(0, 0));
  e.handle({ t: 10, device: 0, type: 'button', code: 'A', pressed: true });
  assert.throws(() => e.handle({ t: 5, device: 0, type: 'button', code: 'A', pressed: false }));
});

test('未连接设备收到输入抛错', () => {
  const e = new InputEngine(fixedConfig);
  assert.throws(() =>
    e.handle({ t: 1, device: 7, type: 'button', code: 'A', pressed: true }),
  );
});

test('输出记录的完整序列可直接断言生命周期', () => {
  const e = new InputEngine(fixedConfig);
  const recs = e.replay([
    connect(0, 0),
    connect(1, 1),
    { t: 10, device: 0, type: 'axis', axis: 'leftY', value: -0.8 },
    { t: 20, device: 1, type: 'axis', axis: 'leftY', value: 0.8 },
    { t: 30, device: 1, type: 'disconnect' },
    { t: 40, device: 0, type: 'axis', axis: 'leftY', value: 0 },
  ]);
  const summary = recs.map((r: ActionRecord) => `${r.t}:${r.device}:${r.kind}:${r.action}`);
  assert.deepEqual(summary, [
    '10:0:trigger:moveForward',
    '20:1:trigger:moveBack',
    '30:1:release:moveBack',
    '40:0:release:moveForward',
  ]);
});
