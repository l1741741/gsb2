/**
 * 有意保留冲突的配置。
 *
 * 场景：探索（explore）状态下左摇杆负责移动；按住左肩键 LB 打开快捷轮盘
 * （quickWheel 覆盖层，松开 LB 自动关闭）。这版配置故意让轮盘选择复用与
 * 移动完全相同的摇杆单元，且覆盖层不遮挡下层移动动作——正是“按住肩键再
 * 推摇杆会同时触发两个动作”的缺陷现场。
 *
 * 另外埋了静态可发现的问题：
 *  - jump / confirmDialog 同组合不同动作（设置界面可见的单键冲突）；
 *  - inspect 与 grab 部分重叠、互不包含，组合优先规则无法消歧；
 *  - shoulderCombo 与 inspect 同样部分重叠（共享 RB）；
 *  - photoMode 绑定了未声明的状态；
 *  - comboA 的组合内含同一轴的相反方向，物理上不可同时满足；
 *  - revive 只属于 dialog，而 dialog 在任何可达栈中都遮挡 revive。
 */
import type { InputConfig } from '../src/types.ts';

export const conflictedConfig: InputConfig = {
  initialState: 'explore',
  subsetResume: 'waitForNewPress',
  states: [
    { name: 'explore' },
    // 故意不遮挡 move*：轮盘打开时移动动作仍然有效（缺陷来源）。
    { name: 'quickWheel' },
    { name: 'dialog', blockedActions: ['moveForward', 'moveBack', 'jump', 'revive'] },
  ],
  transitions: [
    { from: 'explore', to: 'quickWheel', op: 'push' },
    { from: 'quickWheel', to: 'explore', op: 'pop' },
    { from: 'explore', to: 'dialog', op: 'push' },
    { from: 'dialog', to: 'explore', op: 'pop' },
  ],
  bindings: [
    // —— 移动：左手摇杆为主，右手十字键为备用按法（同动作两套按法）——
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
    // —— 快捷轮盘：按住 LB 开，松开 LB 关 ——
    {
      id: 'openWheel.lb',
      action: 'openWheel',
      chord: [{ kind: 'button', code: 'LB' }],
      states: ['explore'],
      transition: { op: 'push', state: 'quickWheel' },
      releaseTransition: { op: 'pop' },
    },
    // 缺陷：轮盘选择复用移动的摇杆单元，quickWheel 又不遮挡移动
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
    // —— 单键冲突：A 键在 explore 同时绑两个不同动作 ——
    { id: 'jump.a', action: 'jump', chord: [{ kind: 'button', code: 'A' }], states: ['explore'] },
    {
      id: 'confirm.a',
      action: 'confirmDialog',
      chord: [{ kind: 'button', code: 'A' }],
      states: ['explore', 'dialog'],
    },
    // —— 部分重叠：都含 X，各自再多一键，超集规则不适用 ——
    {
      id: 'inspect.xRb',
      action: 'inspect',
      chord: [{ kind: 'button', code: 'X' }, { kind: 'button', code: 'RB' }],
      states: ['explore'],
    },
    {
      id: 'grab.xY',
      action: 'grab',
      chord: [{ kind: 'button', code: 'X' }, { kind: 'button', code: 'Y' }],
      states: ['explore'],
    },
    // —— 组合与子集：LB+LS 压制单独 LS（子集恢复由全局 waitForNewPress 控制）——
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
    },
    // —— 不可触发：绑定了未声明的状态 ——
    {
      id: 'photo.ghostState',
      action: 'photoMode',
      chord: [{ kind: 'button', code: 'share' }],
      states: ['ghostState'],
    },
    // —— 不可触发：同一轴相反方向互斥 ——
    {
      id: 'combo.contradictoryAxis',
      action: 'comboA',
      chord: [
        { kind: 'axis', axis: 'leftX', direction: 1, activateThreshold: 0.6, releaseThreshold: 0.4 },
        { kind: 'axis', axis: 'leftX', direction: -1, activateThreshold: 0.6, releaseThreshold: 0.4 },
      ],
      states: ['explore'],
    },
    // —— 不可触发：唯一所属状态 dialog 在任何可达栈中都遮挡 revive ——
    {
      id: 'revive.alwaysBlocked',
      action: 'revive',
      chord: [{ kind: 'button', code: 'dpadDown' }],
      states: ['dialog'],
    },
  ],
};
