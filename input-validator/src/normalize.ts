/**
 * 配置规范化与结构性校验。
 * 校验只负责“配置写得对不对”；动作之间的语义冲突由 analyze.ts 负责。
 */
import type { Binding, InputConfig, InputUnit, ResumeMode } from './types.ts';
import { unitKey } from './primitives.ts';

const RESUME_MODES: readonly ResumeMode[] = ['immediate', 'waitForNewPress'];

export interface NormalizedConfig {
  config: InputConfig;
  errors: string[];
}

export function normalizeConfig(input: InputConfig): NormalizedConfig {
  const errors: string[] = [];
  const stateNames = new Set(input.states.map((s) => s.name));

  if (!stateNames.has(input.initialState)) {
    errors.push(`initialState "${input.initialState}" 未在 states 中声明`);
  }
  if (!RESUME_MODES.includes(input.subsetResume)) {
    errors.push(`subsetResume 必须是 ${RESUME_MODES.join(' / ')} 之一`);
  }

  // 状态名唯一；遮挡的动作名允许指向尚未绑定的动作（不报错）。
  const seenState = new Set<string>();
  for (const s of input.states) {
    if (seenState.has(s.name)) errors.push(`状态名重复：${s.name}`);
    seenState.add(s.name);
  }

  for (const e of input.transitions) {
    if (!stateNames.has(e.from)) errors.push(`转换的源状态不存在：${e.from}`);
    if (!stateNames.has(e.to)) errors.push(`转换的目标状态不存在：${e.to}`);
    if (e.op === 'pop' && e.to === input.initialState && e.from === input.initialState) {
      errors.push('不能从初始状态再 pop');
    }
  }

  const bindingIds = new Set<string>();
  // 同轴同方向的阈值必须全局一致，否则设备级触发器无法表达。
  const axisThresholds = new Map<string, { activate: number; release: number }>();

  const checkUnit = (u: InputUnit, bindingId: string): void => {
    if (u.kind === 'button') {
      if (!u.code) errors.push(`绑定 ${bindingId} 存在空 code 的按键单元`);
      return;
    }
    if (u.direction !== 1 && u.direction !== -1) {
      errors.push(`绑定 ${bindingId} 的轴方向必须是 1 或 -1`);
    }
    if (
      !(u.activateThreshold > u.releaseThreshold) ||
      u.activateThreshold > 1 ||
      u.releaseThreshold < 0
    ) {
      errors.push(
        `绑定 ${bindingId} 的轴 ${u.axis} 阈值非法：需满足 0 <= release < activate <= 1`,
      );
    }
    const k = unitKey(u);
    const prev = axisThresholds.get(k);
    if (prev) {
      if (prev.activate !== u.activateThreshold || prev.release !== u.releaseThreshold) {
        errors.push(
          `轴单元 ${k} 在不同绑定中阈值不一致（${prev.activate}/${prev.release} vs ${u.activateThreshold}/${u.releaseThreshold}）`,
        );
      }
    } else {
      axisThresholds.set(k, {
        activate: u.activateThreshold,
        release: u.releaseThreshold,
      });
    }
  };

  for (const b of input.bindings) {
    if (bindingIds.has(b.id)) errors.push(`绑定 id 重复：${b.id}`);
    bindingIds.add(b.id);

    if (!b.action) errors.push(`绑定 ${b.id} 缺少 action`);
    if (b.chord.length < 1 || b.chord.length > 3) {
      errors.push(`绑定 ${b.id} 的组合长度必须在 1..3 之间，实际为 ${b.chord.length}`);
    }
    b.chord.forEach((u) => checkUnit(u, b.id));

    if (b.states.length === 0) errors.push(`绑定 ${b.id} 至少需要声明一个所属状态`);
    for (const st of b.states) {
      if (!stateNames.has(st)) errors.push(`绑定 ${b.id} 引用了不存在的状态：${st}`);
    }
    if (b.subsetResume !== undefined && !RESUME_MODES.includes(b.subsetResume)) {
      errors.push(`绑定 ${b.id} 的 subsetResume 非法：${String(b.subsetResume)}`);
    }
    const validateTransition = (tr: { op: string; state?: string }, label: string): void => {
      if (!['push', 'replace', 'pop'].includes(tr.op)) {
        errors.push(`绑定 ${b.id} 的 ${label}.op 非法`);
      }
      if (tr.op !== 'pop' && (!tr.state || !stateNames.has(tr.state))) {
        errors.push(`绑定 ${b.id} 的 ${label} 目标状态不存在：${String(tr.state)}`);
      }
    };
    if (b.transition) validateTransition(b.transition, 'transition');
    if (b.releaseTransition) validateTransition(b.releaseTransition, 'releaseTransition');
  }

  return { config: structuredClone(input), errors };
}

/** 取出配置中全部去重后的轴单元，用于为每台设备构建施密特触发器。 */
export function distinctAxisUnits(config: InputConfig): Extract<InputUnit, { kind: 'axis' }>[] {
  const map = new Map<string, Extract<InputUnit, { kind: 'axis' }>>();
  for (const b of config.bindings) {
    for (const u of b.chord) {
      if (u.kind === 'axis' && !map.has(unitKey(u))) map.set(unitKey(u), u);
    }
  }
  return [...map.values()];
}

export function bindingResumeMode(b: Binding, config: InputConfig) {
  return b.subsetResume ?? config.subsetResume;
}
