import type {
  Anomaly,
  AnimationDef,
  EventDef,
  GroupDef,
  NotifyEventDef,
  RangeEventDef,
  ScenarioInput,
} from './types.js';

function push(list: Anomaly[], level: Anomaly['level'], code: string, message: string, extra: Partial<Anomaly> = {}): void {
  list.push({ level, code, message, ...extra });
}

function isFiniteFrame(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

export function validateScenario(input: unknown): { ok: boolean; errors: Anomaly[] } {
  const errors: Anomaly[] = [];
  if (!input || typeof input !== 'object') {
    push(errors, 'error', 'SCENARIO_SHAPE', '输入必须是对象');
    return { ok: false, errors };
  }
  const scenario = input as Partial<ScenarioInput>;
  if (!Array.isArray(scenario.animations) || scenario.animations.length === 0) {
    push(errors, 'error', 'NO_ANIMATIONS', 'animations 必须是非空数组');
  }
  if (!scenario.initial || typeof scenario.initial.animation !== 'string') {
    push(errors, 'error', 'NO_INITIAL', 'initial.animation 缺失');
  }
  if (!Array.isArray(scenario.commands)) {
    push(errors, 'error', 'NO_COMMANDS', 'commands 必须是数组（可为空）');
  }
  if (errors.length > 0) return { ok: false, errors };

  const animIds = new Set<string>();
  for (const anim of scenario.animations as AnimationDef[]) {
    if (animIds.has(anim.id)) push(errors, 'error', 'DUP_ANIMATION', `动画 id 重复: ${anim.id}`, { animation: anim.id });
    animIds.add(anim.id);
    if (!isFiniteFrame(anim.fps) || anim.fps <= 0) {
      push(errors, 'error', 'BAD_FPS', `动画 ${anim.id} 的 fps 必须为正数`, { animation: anim.id });
    }
    if (!isFiniteFrame(anim.durationFrames) || anim.durationFrames <= 0) {
      push(errors, 'error', 'BAD_DURATION', `动画 ${anim.id} 的 durationFrames 必须为正数`, { animation: anim.id });
    }
  }
  const initial = scenario.initial as ScenarioInput['initial'];
  if (initial && !animIds.has(initial.animation)) {
    push(errors, 'error', 'INITIAL_UNKNOWN', `初始动画不存在: ${initial.animation}`);
  }
  for (const cmd of scenario.commands ?? []) {
    if (cmd.t === 'jump' || cmd.t === 'switch' || cmd.t === 'blend') {
      if (!animIds.has(cmd.animation)) {
        push(errors, 'error', 'CMD_UNKNOWN_ANIM', `指令引用了不存在的动画: ${cmd.animation}`);
      }
    }
    if (cmd.t === 'blend' && (!isFiniteFrame(cmd.blendFrames) || cmd.blendFrames < 0)) {
      push(errors, 'error', 'BAD_BLEND', `混合时长必须是非负数: ${String(cmd.blendFrames)}`);
    }
    if (cmd.t === 'advance' && !isFiniteFrame(cmd.frames)) {
      push(errors, 'error', 'BAD_ADVANCE', 'advance.frames 必须是有限数');
    }
    if (cmd.t === 'rate' && !isFiniteFrame(cmd.rate)) {
      push(errors, 'error', 'BAD_RATE', 'rate.rate 必须是有限数');
    }
  }
  return { ok: errors.length === 0, errors };
}

/** 针对单条动画配置的静态自检：帧范围、组引用、区间重叠、每循环次数等。 */
export function lintAnimation(anim: AnimationDef): Anomaly[] {
  const out: Anomaly[] = [];
  const duration = anim.durationFrames;
  const groups = new Map<string, GroupDef>();
  for (const group of anim.groups) {
    if (groups.has(group.id)) {
      push(out, 'error', 'DUP_GROUP', `组 id 重复: ${group.id}`, { group: group.id, animation: anim.id });
    }
    groups.set(group.id, group);
    if (!Number.isInteger(group.firesPerLoop) || group.firesPerLoop < 0) {
      push(out, 'error', 'BAD_FIRES', `组 ${group.id} 的 firesPerLoop 必须是非负整数`, {
        group: group.id,
        animation: anim.id,
      });
    }
    if (group.follow !== undefined && group.follow !== 'old' && group.follow !== 'new') {
      push(out, 'error', 'BAD_FOLLOW', `组 ${group.id} 的 follow 只允许 'old' | 'new'`, {
        group: group.id,
        animation: anim.id,
      });
    }
    if (group.switchAt !== undefined && group.switchAt !== 'start' && group.switchAt !== 'end') {
      push(out, 'error', 'BAD_SWITCH_AT', `组 ${group.id} 的 switchAt 只允许 'start' | 'end'`, {
        group: group.id,
        animation: anim.id,
      });
    }
  }

  const seenEvents = new Set<string>();
  const rangeByGroup = new Map<string, RangeEventDef[]>();
  for (const ev of anim.events) {
    if (seenEvents.has(ev.id)) {
      push(out, 'error', 'DUP_EVENT', `事件 id 重复: ${ev.id}`, { eventId: ev.id, animation: anim.id });
    }
    seenEvents.add(ev.id);
    if (!groups.has(ev.group)) {
      push(out, 'error', 'EVENT_NO_GROUP', `事件 ${ev.id} 引用了不存在的组 ${ev.group}`, {
        eventId: ev.id,
        group: ev.group,
        animation: anim.id,
      });
    }
    if (ev.kind === 'notify') {
      checkFrame(ev, ev.frame, duration, out);
    } else {
      checkFrame(ev, ev.startFrame, duration, out);
      // 区间允许延伸到循环末尾：[start, duration) 是合法写法。
      checkFrame(ev, ev.endFrame, duration, out, true);
      if (isFiniteFrame(ev.startFrame) && isFiniteFrame(ev.endFrame) && ev.endFrame <= ev.startFrame) {
        push(out, 'error', 'BAD_RANGE_ORDER', `区间事件 ${ev.id} 要求 endFrame > startFrame`, {
          eventId: ev.id,
          animation: anim.id,
        });
      }
      const list = rangeByGroup.get(ev.group) ?? [];
      list.push(ev);
      rangeByGroup.set(ev.group, list);
    }
  }

  // 同组区间重叠：混合时一个组只能有一个活跃状态，重叠会导致归属歧义。
  for (const [groupId, list] of rangeByGroup) {
    const sorted = [...list].sort((a, b) => a.startFrame - b.startFrame);
    for (let i = 1; i < sorted.length; i += 1) {
      const prev = sorted[i - 1]!;
      const cur = sorted[i]!;
      if (cur.startFrame < prev.endFrame) {
        push(out, 'warning', 'RANGE_OVERLAP', `组 ${groupId} 的区间事件 ${prev.id} 与 ${cur.id} 在单循环内重叠`, {
          group: groupId,
          eventId: cur.id,
          animation: anim.id,
        });
      }
    }
  }

  // firesPerLoop 与事件布局核对。
  for (const [groupId, group] of groups) {
    const members = anim.events.filter((e) => e.group === groupId);
    if (members.length === 0) {
      push(out, 'warning', 'EMPTY_GROUP', `组 ${groupId} 没有任何事件`, { group: groupId, animation: anim.id });
      continue;
    }
    const rangeCount = members.filter((e) => e.kind === 'range').length;
    const notifyCount = members.filter((e) => e.kind === 'notify').length;
    if (rangeCount > 0 && group.firesPerLoop !== rangeCount) {
      push(
        out,
        'warning',
        'FIRES_MISMATCH',
        `组 ${groupId} 配置每循环 ${group.firesPerLoop} 次，但含 ${rangeCount} 个区间事件（每个每循环进入一次）`,
        { group: groupId, animation: anim.id },
      );
    }
    if (rangeCount === 0 && notifyCount > 0 && group.firesPerLoop !== notifyCount) {
      push(
        out,
        'warning',
        'FIRES_MISMATCH',
        `组 ${groupId} 配置每循环 ${group.firesPerLoop} 次，但含 ${notifyCount} 个通知事件`,
        { group: groupId, animation: anim.id },
      );
    }
  }
  return out;
}

function checkFrame(ev: EventDef, frame: number, duration: number, out: Anomaly[], allowEnd = false): void {
  if (!Number.isInteger(frame)) {
    push(out, 'error', 'NON_INTEGER_FRAME', `事件 ${ev.id} 使用了非整数帧 ${frame}`, {
      eventId: ev.id,
    });
    return;
  }
  const upper = allowEnd ? duration : duration - 1;
  if (frame < 0 || frame > upper) {
    push(out, 'error', 'FRAME_OUT_OF_RANGE', `事件 ${ev.id} 的帧 ${frame} 超出 [0, ${upper}]`, {
      eventId: ev.id,
    });
  }
}

export type { NotifyEventDef };
