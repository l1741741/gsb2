/**
 * 需求 2：状态叠加、覆盖层遮挡、同动作多套按法去重、按住开/松开关的覆盖层。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { InputEngine } from '../src/index.ts';
import type { InputConfig } from '../src/types.ts';

const axisY = (direction: 1 | -1) => ({
  kind: 'axis' as const,
  axis: 'leftY',
  direction,
  activateThreshold: 0.6,
  releaseThreshold: 0.4,
});

const config: InputConfig = {
  initialState: 'explore',
  subsetResume: 'immediate',
  states: [
    { name: 'explore' },
    { name: 'quickWheel', blockedActions: ['moveForward'] },
  ],
  transitions: [
    { from: 'explore', to: 'quickWheel', op: 'push' },
    { from: 'quickWheel', to: 'explore', op: 'pop' },
  ],
  bindings: [
    { id: 'move.stick', action: 'moveForward', chord: [axisY(-1)], states: ['explore'] },
    {
      id: 'move.dpad',
      action: 'moveForward',
      chord: [{ kind: 'button', code: 'dpadUp' }],
      states: ['explore'],
    },
    {
      id: 'wheel.stick',
      action: 'wheelSelectUp',
      chord: [axisY(-1)],
      states: ['quickWheel'],
    },
    {
      id: 'wheel.lb',
      action: 'openWheel',
      chord: [{ kind: 'button', code: 'LB' }],
      states: ['explore'],
      transition: { op: 'push', state: 'quickWheel' },
      releaseTransition: { op: 'pop' },
    },
  ],
};

test('覆盖层打开时被遮挡的下层动作失效，未遮挡的规则按配置生效', () => {
  const e = new InputEngine(config);
  e.handle({ t: 0, device: 0, type: 'connect' });
  // 下层：摇杆 = 移动
  e.handle({ t: 1, device: 0, type: 'axis', axis: 'leftY', value: -0.8 });
  assert.deepEqual(e.getActiveActions(0), ['moveForward']);
  e.handle({ t: 2, device: 0, type: 'axis', axis: 'leftY', value: 0 });

  // 按住 LB 开轮盘
  e.handle({ t: 3, device: 0, type: 'button', code: 'LB', pressed: true });
  assert.deepEqual([...e.getStateStack()], ['explore', 'quickWheel']);

  // 同一摇杆单元：移动被遮挡，只剩轮盘选择
  e.handle({ t: 4, device: 0, type: 'axis', axis: 'leftY', value: -0.8 });
  assert.deepEqual(e.getActiveActions(0), ['openWheel', 'wheelSelectUp']);

  // 松开 LB：覆盖层 pop，轮盘动作释放；摇杆还按着，移动资格恢复
  e.handle({ t: 5, device: 0, type: 'button', code: 'LB', pressed: false });
  assert.deepEqual([...e.getStateStack()], ['explore']);
  assert.deepEqual(e.getActiveActions(0), ['moveForward']);

  e.handle({ t: 6, device: 0, type: 'axis', axis: 'leftY', value: 0 });
  assert.deepEqual(e.getActiveActions(0), []);
});

test('同一动作的两套按法只触发一次，交替按住期间不释放', () => {
  const e = new InputEngine(config);
  e.handle({ t: 0, device: 0, type: 'connect' });
  const r1 = e.handle({ t: 1, device: 0, type: 'axis', axis: 'leftY', value: -0.8 });
  assert.deepEqual(r1.map((r) => r.kind), ['trigger']);
  // 第二套按法也按住：无新触发
  assert.deepEqual(
    e.handle({ t: 2, device: 0, type: 'button', code: 'dpadUp', pressed: true }),
    [],
  );
  // 松开第一套，第二套仍按住：动作保持
  assert.deepEqual(e.handle({ t: 3, device: 0, type: 'axis', axis: 'leftY', value: 0 }), []);
  assert.deepEqual(e.getActiveActions(0), ['moveForward']);
  // 第二套也松开：唯一一次释放
  const r4 = e.handle({ t: 4, device: 0, type: 'button', code: 'dpadUp', pressed: false });
  assert.equal(r4.length, 1);
  assert.equal(r4[0]!.kind, 'release');
});

test('覆盖层未遮挡的下层动作继续有效', () => {
  const permissive: InputConfig = {
    ...config,
    states: [{ name: 'explore' }, { name: 'quickWheel' }], // 无 blockedActions
  };
  const e = new InputEngine(permissive);
  e.handle({ t: 0, device: 0, type: 'connect' });
  e.handle({ t: 1, device: 0, type: 'button', code: 'LB', pressed: true });
  e.handle({ t: 2, device: 0, type: 'axis', axis: 'leftY', value: -0.8 });
  // 两个动作同时存在——这正是冲突配置要暴露的情形
  assert.deepEqual(e.getActiveActions(0).sort(), ['moveForward', 'openWheel', 'wheelSelectUp']);
});

test('对初始状态 pop 抛错而不是静默破坏状态栈', () => {
  const e = new InputEngine(config);
  e.handle({ t: 0, device: 0, type: 'connect' });
  assert.throws(() => e.handle({ t: 1, device: 0, type: 'state', op: 'pop' }));
});
