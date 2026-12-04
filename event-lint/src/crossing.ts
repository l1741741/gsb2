/**
 * 跨边界枚举：给定一段播放头移动（解包坐标 u0 -> u1），
 * 枚举区间内「真正跨过」的全部事件边界，并给出与帧步大小无关的固定次序。
 *
 * 关键约定：
 * - 区间采用左闭右开 [start, end)，边界坐标为整数。
 * - 前向移动 u0 < u1：取满足 u0 < coord <= u1 的边界（落点算跨过）。
 * - 反向移动 u0 > u1：取满足 u1 <= coord < u0 的边界。
 * - 同坐标并列时，固定相位次序：exit(0) -> fire(1) -> enter(2)，再按事件定义顺序。
 *   因此「旧状态退出、新状态进入」谁先谁后只由配置决定，不取决于一次 advance 跨了几帧。
 */
import type { AnimationDef, EventDef, Frame, NotifyEventDef, RangeEventDef } from './types.js';

export type ActualEffect = 'enter' | 'exit' | 'fire';

export interface Crossing {
  /** 边界的解包坐标。 */
  coord: Frame;
  /** 事件在 animation.events 中的定义下标（并列次序的最后一级）。 */
  defIndex: number;
  event: EventDef;
  /** 该边界在几何上的名义效果（区间端点不随方向改变）。 */
  nominal: ActualEffect;
  /** 边界所属循环迭代。 */
  iteration: number;
}

const PHASE_RANK: Record<ActualEffect, number> = { exit: 0, fire: 1, enter: 2 };

export function iterationAt(coord: Frame, duration: Frame): number {
  return Math.floor(coord / duration);
}

export function localFrame(coord: Frame, duration: Frame): Frame {
  const p = coord - Math.floor(coord / duration) * duration;
  // 消除浮点尾数，保证恰好落在整数帧上时按整数处理。
  return Math.abs(p - Math.round(p)) < 1e-9 ? Math.round(p) : p;
}

/** 非循环动画把播放头钳在 [0, duration]；循环动画不钳。 */
export function clampOrWrap(coord: Frame, duration: Frame, loop: boolean): Frame {
  if (loop) return coord;
  if (coord < 0) return 0;
  if (coord > duration) return duration;
  return coord;
}

function notifyCoords(ev: NotifyEventDef, duration: Frame, loop: boolean, u0: Frame, u1: Frame): Crossing[] {
  const forward = u1 > u0;
  const out: Crossing[] = [];
  if (loop) {
    if (forward) {
      let k = Math.floor((u0 - ev.frame) / duration) + 1;
      for (;;) {
        const coord = k * duration + ev.frame;
        if (coord > u1 + 1e-9) break;
        out.push({ coord, defIndex: -1, event: ev, nominal: 'fire', iteration: k });
        k += 1;
      }
    } else {
      let k = Math.ceil((u0 - ev.frame) / duration) - 1;
      for (;;) {
        const coord = k * duration + ev.frame;
        if (coord < u1 - 1e-9) break;
        out.push({ coord, defIndex: -1, event: ev, nominal: 'fire', iteration: k });
        k -= 1;
      }
    }
  } else {
    const coord = ev.frame;
    const hit = forward ? coord > u0 + 1e-9 && coord <= u1 + 1e-9 : coord >= u1 - 1e-9 && coord < u0 - 1e-9;
    if (hit) out.push({ coord, defIndex: -1, event: ev, nominal: 'fire', iteration: 0 });
  }
  return out;
}

function rangeCoords(ev: RangeEventDef, duration: Frame, loop: boolean, u0: Frame, u1: Frame): Crossing[] {
  const forward = u1 > u0;
  const boundaries: Array<{ local: Frame; nominal: ActualEffect }> = [
    { local: ev.startFrame, nominal: 'enter' },
    { local: ev.endFrame, nominal: 'exit' },
  ];
  const out: Crossing[] = [];
  for (const b of boundaries) {
    if (loop) {
      if (forward) {
        let k = Math.floor((u0 - b.local) / duration) + 1;
        for (;;) {
          const coord = k * duration + b.local;
          if (coord > u1 + 1e-9) break;
          out.push({ coord, defIndex: -1, event: ev, nominal: b.nominal, iteration: k });
          k += 1;
        }
      } else {
        let k = Math.ceil((u0 - b.local) / duration) - 1;
        for (;;) {
          const coord = k * duration + b.local;
          if (coord < u1 - 1e-9) break;
          out.push({ coord, defIndex: -1, event: ev, nominal: b.nominal, iteration: k });
          k -= 1;
        }
      }
    } else {
      const coord = b.local;
      const hit = forward ? coord > u0 + 1e-9 && coord <= u1 + 1e-9 : coord >= u1 - 1e-9 && coord < u0 - 1e-9;
      if (hit) out.push({ coord, defIndex: -1, event: ev, nominal: b.nominal, iteration: 0 });
    }
  }
  return out;
}

export function enumerateCrossings(anim: AnimationDef, u0: Frame, u1: Frame): Crossing[] {
  if (Math.abs(u1 - u0) < 1e-12) return [];
  const out: Crossing[] = [];
  anim.events.forEach((event, defIndex) => {
    const part =
      event.kind === 'notify'
        ? notifyCoords(event, anim.durationFrames, anim.loop, u0, u1)
        : rangeCoords(event, anim.durationFrames, anim.loop, u0, u1);
    for (const c of part) c.defIndex = defIndex;
    out.push(...part);
  });

  const forward = u1 > u0;
  out.sort((a, b) => {
    if (Math.abs(a.coord - b.coord) > 1e-9) return forward ? a.coord - b.coord : b.coord - a.coord;
    const pa = PHASE_RANK[a.nominal];
    const pb = PHASE_RANK[b.nominal];
    if (pa !== pb) return pa - pb;
    return a.defIndex - b.defIndex;
  });
  return out;
}

/** 当前坐标下处于活跃区间的事件（左闭右开判定），用于初始对齐 / 跳转 / 混合交接。 */
export function activeRangesAt(anim: AnimationDef, coord: Frame): Array<{ event: RangeEventDef; iteration: number }> {
  const iteration = iterationAt(coord, anim.durationFrames);
  const p = localFrame(coord, anim.durationFrames);
  const out: Array<{ event: RangeEventDef; iteration: number }> = [];
  for (const ev of anim.events) {
    if (ev.kind === 'range' && p >= ev.startFrame && p < ev.endFrame) {
      out.push({ event: ev, iteration });
    }
  }
  return out;
}

export function notifyAt(anim: AnimationDef, coord: Frame): NotifyEventDef[] {
  const p = localFrame(coord, anim.durationFrames);
  return anim.events.filter((e): e is NotifyEventDef => e.kind === 'notify' && e.frame === p);
}
