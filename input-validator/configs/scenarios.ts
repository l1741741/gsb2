/**
 * 可复现的回放场景。事件字段即“带时间和设备编号的键/轴变化”。
 * 时间单位随意（这里用毫秒），引擎只要求单调不减；同时间事件按数组顺序处理。
 */
import type { InputEvent } from '../src/types.ts';

/**
 * S1 肩键开轮盘：LB 按住后推左摇杆。
 * 冲突配置应同时看到 moveForward 与 wheelSelectUp；修正配置只有 wheelSelectUp。
 */
export const shoulderWheelSequence: InputEvent[] = [
  { t: 0, device: 0, type: 'connect' },
  { t: 10, device: 0, type: 'button', code: 'LB', pressed: true },
  { t: 20, device: 0, type: 'axis', axis: 'leftY', value: -0.8 },
  { t: 30, device: 0, type: 'axis', axis: 'leftY', value: 0 },
  { t: 40, device: 0, type: 'button', code: 'LB', pressed: false },
];

/**
 * S2 轴在阈值附近来回擦：0.55（低于启用 0.6）-> 0.65 激活 -> 0.5（迟滞区保持）
 * -> 0.35（低于松开 0.4）-> 0.5（仍不激活）-> 0.7（再次激活）。
 * 期望：只有两次 trigger、两次 release，迟滞区内不抖动。
 */
export const hysteresisSweepSequence: InputEvent[] = [
  { t: 0, device: 0, type: 'connect' },
  { t: 10, device: 0, type: 'axis', axis: 'leftY', value: -0.55 },
  { t: 20, device: 0, type: 'axis', axis: 'leftY', value: -0.65 },
  { t: 30, device: 0, type: 'axis', axis: 'leftY', value: -0.5 },
  { t: 40, device: 0, type: 'axis', axis: 'leftY', value: -0.35 },
  { t: 50, device: 0, type: 'axis', axis: 'leftY', value: -0.5 },
  { t: 60, device: 0, type: 'axis', axis: 'leftY', value: -0.7 },
  { t: 70, device: 0, type: 'axis', axis: 'leftY', value: 0 },
];

/**
 * S3 双手柄：两只手柄各自移动，2 号中途断开。
 * 期望：断开时只释放 2 号的动作，1 号的动作与按住状态不受影响。
 */
export const disconnectSequence: InputEvent[] = [
  { t: 0, device: 0, type: 'connect' },
  { t: 1, device: 1, type: 'connect' },
  { t: 10, device: 0, type: 'axis', axis: 'leftY', value: -0.8 },
  { t: 20, device: 1, type: 'axis', axis: 'leftY', value: 0.8 },
  { t: 30, device: 1, type: 'disconnect' },
  { t: 40, device: 0, type: 'axis', axis: 'leftY', value: 0 },
];

/**
 * S4 组合松开后的子集恢复（以修正配置的 aim.rb=immediate 为例；
 * 同序列放到全局 waitForNewPress 的 aim 绑定时会看到不同结果）。
 * LS 先按住 -> LB 加入触发组合压制 -> 松开 LB -> 松开 LS。
 */
export const subsetResumeSequence: InputEvent[] = [
  { t: 0, device: 0, type: 'connect' },
  { t: 10, device: 0, type: 'button', code: 'LS', pressed: true },
  { t: 20, device: 0, type: 'button', code: 'LB', pressed: true },
  { t: 30, device: 0, type: 'button', code: 'LB', pressed: false },
  { t: 40, device: 0, type: 'button', code: 'LS', pressed: false },
];

/**
 * S5 同动作两套按法：摇杆与十字键交替，只允许一个 moveForward 实例，
 * 两套都松开才释放。
 */
export const duplicateBindingSequence: InputEvent[] = [
  { t: 0, device: 0, type: 'connect' },
  { t: 10, device: 0, type: 'axis', axis: 'leftY', value: -0.8 },
  { t: 20, device: 0, type: 'button', code: 'dpadUp', pressed: true },
  { t: 30, device: 0, type: 'axis', axis: 'leftY', value: 0 },
  { t: 40, device: 0, type: 'button', code: 'dpadUp', pressed: false },
];

export const scenarios: Record<string, { description: string; events: InputEvent[] }> = {
  shoulderWheel: {
    description: '按住 LB 开轮盘后推左摇杆（缺陷现场）',
    events: shoulderWheelSequence,
  },
  hysteresisSweep: {
    description: '轴值在启用/松开阈值之间来回擦',
    events: hysteresisSweepSequence,
  },
  disconnect: {
    description: '第二只手柄中途断开',
    events: disconnectSequence,
  },
  subsetResume: {
    description: 'LB+LS 组合松开 LB 后 LS 子集何时恢复',
    events: subsetResumeSequence,
  },
  duplicateBinding: {
    description: '同一动作两套按法交替按住',
    events: duplicateBindingSequence,
  },
};
