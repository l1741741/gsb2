/**
 * 需求 3：组合优先规则与子集恢复策略（immediate / waitForNewPress）。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { InputEngine } from '../src/index.ts';
import type { InputConfig } from '../src/types.ts';

function makeConfig(mode: 'immediate' | 'waitForNewPress', bindingOverride?: boolean): InputConfig {
  return {
    initialState: 'explore',
    subsetResume: mode,
    states: [{ name: 'explore' }],
    transitions: [],
    bindings: [
      {
        id: 'combo',
        action: 'comboAction',
        chord: [
          { kind: 'button', code: 'LB' },
          { kind: 'button', code: 'LS' },
        ],
        states: ['explore'],
      },
      {
        id: 'subset',
        action: 'subsetAction',
        chord: [{ kind: 'button', code: 'LS' }],
        states: ['explore'],
        ...(bindingOverride ? { subsetResume: 'immediate' as const } : {}),
      },
    ],
  };
}

const connect = { t: 0, device: 0, type: 'connect' } as const;
const lsDown = { t: 10, device: 0, type: 'button', code: 'LS', pressed: true } as const;
const lbDown = { t: 20, device: 0, type: 'button', code: 'LB', pressed: true } as const;
const lbUp = { t: 30, device: 0, type: 'button', code: 'LB', pressed: false } as const;
const lsUp = { t: 40, device: 0, type: 'button', code: 'LS', pressed: false } as const;
const lsDownAgain = { t: 50, device: 0, type: 'button', code: 'LS', pressed: true } as const;

test('组合满足时超集压制子集，只触发组合动作', () => {
  const e = new InputEngine(makeConfig('immediate'));
  for (const ev of [connect, lsDown, lbDown]) e.handle(ev);
  assert.deepEqual(e.getActiveActions(0), ['comboAction']);
});

test('immediate：组合成员松开后，仍按住的子集立即恢复', () => {
  const e = new InputEngine(makeConfig('immediate'));
  for (const ev of [connect, lsDown, lbDown, lbUp]) e.handle(ev);
  // LB 松开瞬间 combo 释放、subset 立即重新触发，LS 全程没有重新按下
  assert.deepEqual(e.getActiveActions(0), ['subsetAction']);
});

test('waitForNewPress：组合松开后子集保持锁定，直到子集输入重新按下', () => {
  const e = new InputEngine(makeConfig('waitForNewPress'));
  for (const ev of [connect, lsDown, lbDown, lbUp]) e.handle(ev);
  // LS 一直按着，但锁未解除
  assert.deepEqual(e.getActiveActions(0), []);
  // 松开再按下 LS 才重新武装并触发
  e.handle(lsUp);
  assert.deepEqual(e.getActiveActions(0), []);
  e.handle(lsDownAgain);
  assert.deepEqual(e.getActiveActions(0), ['subsetAction']);
});

test('绑定级 subsetResume 覆盖全局策略', () => {
  // 全局 waitForNewPress，但 subset 绑定显式 immediate
  const e = new InputEngine(makeConfig('waitForNewPress', true));
  for (const ev of [connect, lsDown, lbDown, lbUp]) e.handle(ev);
  assert.deepEqual(e.getActiveActions(0), ['subsetAction']);
});

test('子集从未单独触发过（先按组合再按子集）时，松开组合不会补发触发', () => {
  const e = new InputEngine(makeConfig('immediate'));
  e.handle(connect);
  e.handle({ t: 1, device: 0, type: 'button', code: 'LB', pressed: true });
  e.handle({ t: 2, device: 0, type: 'button', code: 'LS', pressed: true });
  assert.deepEqual(e.getActiveActions(0), ['comboAction']);
  e.handle({ t: 3, device: 0, type: 'button', code: 'LB', pressed: false });
  // immediate 模式下资格恢复，LS 仍按住 → 触发；waitForNewPress 模式下则不会
  assert.deepEqual(e.getActiveActions(0), ['subsetAction']);

  const e2 = new InputEngine(makeConfig('waitForNewPress'));
  e2.handle(connect);
  e2.handle({ t: 1, device: 0, type: 'button', code: 'LB', pressed: true });
  e2.handle({ t: 2, device: 0, type: 'button', code: 'LS', pressed: true });
  e2.handle({ t: 3, device: 0, type: 'button', code: 'LB', pressed: false });
  assert.deepEqual(e2.getActiveActions(0), []);
});
