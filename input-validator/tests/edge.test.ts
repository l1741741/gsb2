/**
 * 边界行为：施密特阈值边界、状态转换连锁、遮挡后恢复、锁的重新武装。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { InputEngine, SchmittAxis } from '../src/index.ts';
import type { InputConfig } from '../src/types.ts';

test('施密特触发器：恰好等于启用阈值时激活，恰好等于松开阈值时松开', () => {
  const s = new SchmittAxis(0.6, 0.4);
  assert.equal(s.update(0.59), false);
  assert.equal(s.active, false);
  assert.equal(s.update(0.6), true); // 含等号
  assert.equal(s.active, true);
  assert.equal(s.update(0.41), false); // 迟滞区
  assert.equal(s.active, true);
  assert.equal(s.update(0.4), true); // 含等号
  assert.equal(s.active, false);
});

test('构造器拒绝 activate <= release 的阈值配置', () => {
  assert.throws(() => new SchmittAxis(0.4, 0.4));
  assert.throws(() => new SchmittAxis(0.3, 0.5));
});

test('触发转换可以连锁：一次按键跨多层状态，收敛后停止', () => {
  const config: InputConfig = {
    initialState: 's0',
    subsetResume: 'immediate',
    states: [{ name: 's0' }, { name: 's1' }, { name: 's2' }],
    transitions: [],
    bindings: [
      {
        id: 'go1',
        action: 'go1',
        chord: [{ kind: 'button', code: 'A' }],
        states: ['s0'],
        transition: { op: 'push', state: 's1' },
      },
      {
        id: 'go2',
        action: 'go2',
        chord: [{ kind: 'button', code: 'A' }],
        states: ['s1'],
        transition: { op: 'push', state: 's2' },
      },
      {
        id: 'in2',
        action: 'in2',
        chord: [{ kind: 'button', code: 'B' }],
        states: ['s2'],
      },
    ],
  };
  const e = new InputEngine(config);
  e.handle({ t: 0, device: 0, type: 'connect' });
  const recs = e.handle({ t: 1, device: 0, type: 'button', code: 'A', pressed: true });
  assert.deepEqual([...e.getStateStack()], ['s0', 's1', 's2']);
  // go1 触发后连锁到 s2；A 在 s2 无绑定，记录里只有 go1/go2 的触发
  assert.deepEqual(recs.map((r) => r.action).sort(), ['go1', 'go2']);
});

test('被遮挡动作在遮挡层关闭后自动恢复，不需要重新输入', () => {
  const config: InputConfig = {
    initialState: 'explore',
    subsetResume: 'immediate',
    states: [
      { name: 'explore' },
      { name: 'overlay', blockedActions: ['moveForward'] },
    ],
    transitions: [
      { from: 'explore', to: 'overlay', op: 'push' },
      { from: 'overlay', to: 'explore', op: 'pop' },
    ],
    bindings: [
      {
        id: 'move',
        action: 'moveForward',
        chord: [
          { kind: 'axis', axis: 'ly', direction: -1, activateThreshold: 0.6, releaseThreshold: 0.4 },
        ],
        states: ['explore'],
      },
    ],
  };
  const e = new InputEngine(config);
  e.handle({ t: 0, device: 0, type: 'connect' });
  e.handle({ t: 1, device: 0, type: 'axis', axis: 'ly', value: -0.9 });
  assert.deepEqual(e.getActiveActions(0), ['moveForward']);
  // 覆盖层打开：动作被遮挡而释放
  e.handle({ t: 2, device: 0, type: 'state', op: 'push', state: 'overlay' });
  assert.deepEqual(e.getActiveActions(0), []);
  // 覆盖层关闭：轴仍越过阈值，动作立即恢复
  e.handle({ t: 3, device: 0, type: 'state', op: 'pop' });
  assert.deepEqual(e.getActiveActions(0), ['moveForward']);
});

test('waitForNewPress 的锁在组合断开（不只是松开压制者）后重新武装', () => {
  const config: InputConfig = {
    initialState: 'explore',
    subsetResume: 'waitForNewPress',
    states: [{ name: 'explore' }],
    transitions: [],
    bindings: [
      {
        id: 'combo',
        action: 'combo',
        chord: [{ kind: 'button', code: 'LB' }, { kind: 'button', code: 'LS' }],
        states: ['explore'],
      },
      {
        id: 'sub',
        action: 'sub',
        chord: [{ kind: 'button', code: 'LS' }],
        states: ['explore'],
      },
    ],
  };
  const e = new InputEngine(config);
  e.handle({ t: 0, device: 0, type: 'connect' });
  e.handle({ t: 1, device: 0, type: 'button', code: 'LS', pressed: true });
  e.handle({ t: 2, device: 0, type: 'button', code: 'LB', pressed: true });
  e.handle({ t: 3, device: 0, type: 'button', code: 'LB', pressed: false });
  assert.deepEqual(e.getActiveActions(0), []); // 锁住
  // 子集自身也断开，锁清除
  e.handle({ t: 4, device: 0, type: 'button', code: 'LS', pressed: false });
  e.handle({ t: 5, device: 0, type: 'button', code: 'LS', pressed: true });
  assert.deepEqual(e.getActiveActions(0), ['sub']);
});
