/**
 * 修正版配置。与 conflicted.ts 一一对应地修复问题，分析结果应为 0 冲突、0 不可触发：
 *
 * 1. quickWheel 覆盖层显式遮挡 move*，摇杆在轮盘里只表示轮盘选择；
 * 2. A 键按状态分流：explore 里跳，dialog 里确认，不再同状态双绑；
 * 3. inspect 改成 X+RB+Y 三键组合，成为 grab(X+Y) 的严格超集，交给组合优先规则消歧；
 * 4. shoulderCombo 换成 LB+LS，与 inspect 不再共享输入；
 * 5. photoMode 补入 states/transitions，photo 绑定回到可达状态；
 * 6. comboA 的轴反向互斥改为两个不同轴；
 * 7. revive 改绑 explore，dialog 的遮挡列表不再影响它。
 *
 * 子集恢复演示保留：LB+LS 组合压制 LS 单独瞄准，aim.ls 显式声明 immediate，
 * 与全局 waitForNewPress 形成对照。
 */
import type { InputConfig } from '../src/types.ts';

export const fixedConfig: InputConfig = {
  initialState: 'explore',
  subsetResume: 'waitForNewPress',
  states: [
    { name: 'explore' },
    // 遮挡全部移动动作：轮盘打开后下层移动不再响应摇杆。
    { name: 'quickWheel', blockedActions: ['moveForward', 'moveBack'] },
    { name: 'dialog', blockedActions: ['moveForward', 'moveBack', 'jump'] },
    { name: 'photoMode' },
  ],
  transitions: [
    { from: 'explore', to: 'quickWheel', op: 'push' },
    { from: 'quickWheel', to: 'explore', op: 'pop' },
    { from: 'explore', to: 'dialog', op: 'push' },
    { from: 'dialog', to: 'explore', op: 'pop' },
    { from: 'explore', to: 'photoMode', op: 'push' },
    { from: 'photoMode', to: 'explore', op: 'pop' },
  ],
  bindings: [
    {
      id: 'moveForward.leftStick',
      action: 'moveForward',
      chord: [
        { kind: 'axis', axis: 'leftY', direction: -1, activateThreshold: 0.6, releaseThreshold: 0.4 },
      ],
      states: ['explore'],
    },
    {
      id: 'moveForward.dpad',
      action: 'moveForward',
      chord: [{ kind: 'button', code: 'dpadUp' }],
      states: ['explore'],
    },
    {
      id: 'moveBack.leftStick',
      action: 'moveBack',
      chord: [
        { kind: 'axis', axis: 'leftY', direction: 1, activateThreshold: 0.6, releaseThreshold: 0.4 },
      ],
      states: ['explore'],
    },
    {
      id: 'openWheel.lb',
      action: 'openWheel',
      chord: [{ kind: 'button', code: 'LB' }],
      states: ['explore'],
      transition: { op: 'push', state: 'quickWheel' },
      releaseTransition: { op: 'pop' },
    },
    // 轮盘选择保持同一摇杆单元，但 move* 已被覆盖层遮挡，二者不再同时生效。
    {
      id: 'wheelSelectUp.leftStick',
      action: 'wheelSelectUp',
      chord: [
        { kind: 'axis', axis: 'leftY', direction: -1, activateThreshold: 0.6, releaseThreshold: 0.4 },
      ],
      states: ['quickWheel'],
    },
    {
      id: 'wheelSelectRight.leftStick',
      action: 'wheelSelectRight',
      chord: [
        { kind: 'axis', axis: 'leftX', direction: 1, activateThreshold: 0.6, releaseThreshold: 0.4 },
      ],
      states: ['quickWheel'],
    },
    // A 键按状态分流，同一状态下只有一个动作。
    { id: 'jump.a', action: 'jump', chord: [{ kind: 'button', code: 'A' }], states: ['explore'] },
    {
      id: 'confirm.a',
      action: 'confirmDialog',
      chord: [{ kind: 'button', code: 'A' }],
      states: ['dialog'],
    },
    // inspect 成为 grab 的严格超集：同时满足时只触发 inspect。
    {
      id: 'inspect.xRbY',
      action: 'inspect',
      chord: [
        { kind: 'button', code: 'X' },
        { kind: 'button', code: 'RB' },
        { kind: 'button', code: 'Y' },
      ],
      states: ['explore'],
    },
    {
      id: 'grab.xY',
      action: 'grab',
      chord: [{ kind: 'button', code: 'X' }, { kind: 'button', code: 'Y' }],
      states: ['explore'],
    },
    // 与 inspect 无共享输入，各自独立。
    {
      id: 'shoulderCombo.lbLs',
      action: 'shoulderCombo',
      chord: [{ kind: 'button', code: 'LB' }, { kind: 'button', code: 'LS' }],
      states: ['explore'],
    },
    {
      id: 'aim.ls',
      action: 'aim',
      chord: [{ kind: 'button', code: 'LS' }],
      states: ['explore'],
      // 组合松开后立即恢复瞄准，不等 LS 重新按下。
      subsetResume: 'immediate',
    },
    // ghostState 已补全为可达的 photoMode 状态。
    {
      id: 'photo.share',
      action: 'photoMode',
      chord: [{ kind: 'button', code: 'share' }],
      states: ['explore'],
      transition: { op: 'push', state: 'photoMode' },
      releaseTransition: { op: 'pop' },
    },
    // 互斥轴改为两个不同轴，组合可同时满足。
    {
      id: 'combo.twoAxes',
      action: 'comboA',
      chord: [
        { kind: 'axis', axis: 'leftX', direction: 1, activateThreshold: 0.6, releaseThreshold: 0.4 },
        { kind: 'axis', axis: 'rightY', direction: 1, activateThreshold: 0.6, releaseThreshold: 0.4 },
      ],
      states: ['explore'],
    },
    // revive 回到 explore，不再被 dialog 永久遮挡。
    {
      id: 'revive.dpadDown',
      action: 'revive',
      chord: [{ kind: 'button', code: 'dpadDown' }],
      states: ['explore'],
    },
  ],
};
