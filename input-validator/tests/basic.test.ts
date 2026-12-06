/**
 * 需求 1：数字键、带方向/双阈值的轴、三键组合、动作所属状态。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { InputEngine, analyze } from '../src/index.ts';
import type { InputConfig } from '../src/types.ts';

const baseConfig: InputConfig = {
  initialState: 'explore',
  subsetResume: 'immediate',
  states: [{ name: 'explore' }, { name: 'menu' }],
  transitions: [],
  bindings: [
    {
      id: 'btn',
      action: 'pressA',
      chord: [{ kind: 'button', code: 'A' }],
      states: ['explore'],
    },
    {
      id: 'axisPos',
      action: 'lookRight',
      chord: [
        { kind: 'axis', axis: 'rx', direction: 1, activateThreshold: 0.6, releaseThreshold: 0.4 },
      ],
      states: ['explore'],
    },
    {
      id: 'triple',
      action: 'tripleChord',
      chord: [
        { kind: 'button', code: 'X' },
        { kind: 'button', code: 'Y' },
        { kind: 'button', code: 'RB' },
      ],
      states: ['explore'],
    },
    {
      id: 'menuOnly',
      action: 'menuAction',
      chord: [{ kind: 'button', code: 'B' }],
      states: ['menu'],
    },
  ],
};

test('数字键按下触发、松开释放', () => {
  const e = new InputEngine(baseConfig);
  assert.deepEqual(e.handle({ t: 0, device: 0, type: 'connect' }), []);
  const on = e.handle({ t: 1, device: 0, type: 'button', code: 'A', pressed: true });
  assert.equal(on.length, 1);
  assert.equal(on[0]!.kind, 'trigger');
  assert.equal(on[0]!.action, 'pressA');
  const off = e.handle({ t: 2, device: 0, type: 'button', code: 'A', pressed: false });
  assert.equal(off[0]!.kind, 'release');
  assert.equal(off[0]!.action, 'pressA');
});

test('无边沿事件（重复按下/重复松开）不产生记录', () => {
  const e = new InputEngine(baseConfig);
  e.handle({ t: 0, device: 0, type: 'connect' });
  e.handle({ t: 1, device: 0, type: 'button', code: 'A', pressed: true });
  assert.deepEqual(e.handle({ t: 2, device: 0, type: 'button', code: 'A', pressed: true }), []);
  e.handle({ t: 3, device: 0, type: 'button', code: 'A', pressed: false });
  assert.deepEqual(e.handle({ t: 4, device: 0, type: 'button', code: 'A', pressed: false }), []);
});

test('轴值必须先越过启用阈值，且在迟滞区内保持状态', () => {
  const e = new InputEngine(baseConfig);
  e.handle({ t: 0, device: 0, type: 'connect' });
  // 0.55 低于启用阈值 0.6，不激活
  assert.deepEqual(e.handle({ t: 1, device: 0, type: 'axis', axis: 'rx', value: 0.55 }), []);
  // 0.65 越过启用阈值
  const on = e.handle({ t: 2, device: 0, type: 'axis', axis: 'rx', value: 0.65 });
  assert.equal(on[0]!.action, 'lookRight');
  // 回落到 0.5：处于 (0.4, 0.6) 迟滞区，保持激活
  assert.deepEqual(e.handle({ t: 3, device: 0, type: 'axis', axis: 'rx', value: 0.5 }), []);
  assert.deepEqual(e.getActiveActions(0), ['lookRight']);
  // 0.35 低于松开阈值 0.4，才释放
  const off = e.handle({ t: 4, device: 0, type: 'axis', axis: 'rx', value: 0.35 });
  assert.equal(off[0]!.kind, 'release');
  // 再回到 0.5 仍不激活（必须重新越过启用阈值）
  assert.deepEqual(e.handle({ t: 5, device: 0, type: 'axis', axis: 'rx', value: 0.5 }), []);
});

test('方向取反的轴值不会激活反向单元', () => {
  const e = new InputEngine(baseConfig);
  e.handle({ t: 0, device: 0, type: 'connect' });
  assert.deepEqual(e.handle({ t: 1, device: 0, type: 'axis', axis: 'rx', value: -0.9 }), []);
  assert.deepEqual(e.getActiveActions(0), []);
});

test('三键组合只在全部按住时触发，任一松开即释放', () => {
  const e = new InputEngine(baseConfig);
  e.handle({ t: 0, device: 0, type: 'connect' });
  e.handle({ t: 1, device: 0, type: 'button', code: 'X', pressed: true });
  e.handle({ t: 2, device: 0, type: 'button', code: 'Y', pressed: true });
  assert.deepEqual(e.getActiveActions(0), []);
  e.handle({ t: 3, device: 0, type: 'button', code: 'RB', pressed: true });
  assert.deepEqual(e.getActiveActions(0), ['tripleChord']);
  e.handle({ t: 4, device: 0, type: 'button', code: 'Y', pressed: false });
  assert.deepEqual(e.getActiveActions(0), []);
});

test('只在所属状态中生效：未进该状态时不响应，进入后才响应', () => {
  const e = new InputEngine(baseConfig);
  e.handle({ t: 0, device: 0, type: 'connect' });
  // explore 状态下 menu 专属绑定无资格
  assert.deepEqual(
    e.handle({ t: 1, device: 0, type: 'button', code: 'B', pressed: true }),
    [],
  );
  e.handle({ t: 2, device: 0, type: 'button', code: 'B', pressed: false });
  e.handle({ t: 3, device: 0, type: 'state', op: 'push', state: 'menu' });
  const menu = e.handle({ t: 4, device: 0, type: 'button', code: 'B', pressed: true });
  assert.equal(menu[0]!.action, 'menuAction');
});

test('轴值超出 [-1, 1] 抛错', () => {
  const e = new InputEngine(baseConfig);
  e.handle({ t: 0, device: 0, type: 'connect' });
  assert.throws(() => e.handle({ t: 1, device: 0, type: 'axis', axis: 'rx', value: 1.2 }));
});

test('规范化拒绝非法阈值与超长组合', () => {
  const bad: InputConfig = {
    ...baseConfig,
    bindings: [
      {
        id: 'badAxis',
        action: 'bad',
        chord: [
          { kind: 'axis', axis: 'z', direction: 1, activateThreshold: 0.3, releaseThreshold: 0.5 },
        ],
        states: ['explore'],
      },
      {
        id: 'tooMany',
        action: 'tooMany',
        chord: [
          { kind: 'button', code: 'A' },
          { kind: 'button', code: 'B' },
          { kind: 'button', code: 'X' },
          { kind: 'button', code: 'Y' },
        ],
        states: ['explore'],
      },
    ],
  };
  const report = analyze(bad);
  assert.ok(report.schemaErrors.some((m) => m.includes('阈值非法')));
  assert.ok(report.schemaErrors.some((m) => m.includes('1..3')));
});
