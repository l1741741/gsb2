/**
 * 浏览器时间轴的回放控制：在一份已生成的 Report 上做步进、片段选择和状态查询。
 * 不依赖任何框架，CLI 与浏览器加载同一份报告 JSON，看到的是同一序列。
 */
import type { ActiveState, EventRecord, Report } from './types.js';

export interface StepView {
  /** 当前主时钟帧。 */
  at: number;
  /** 截至当前时刻（含）已发生的事件。 */
  events: EventRecord[];
  /** 当前仍活跃的持续状态。 */
  active: ActiveState[];
  /** 最近 N 条事件（时间轴侧栏用）。 */
  recent: EventRecord[];
}

export class ReportPlayer {
  readonly report: Report;
  /** 去重并排序后的全部主时钟时刻（步进停靠点）。 */
  readonly stops: number[];
  private cursor = 0;

  constructor(report: Report) {
    this.report = report;
    const set = new Set<number>();
    set.add(0);
    for (const r of report.records) set.add(r.at);
    for (const s of report.activeTimeline) set.add(s.at);
    this.stops = [...set].sort((a, b) => a - b);
    this.cursor = 0;
  }

  get length(): number {
    return this.stops.length;
  }

  get index(): number {
    return this.cursor;
  }

  get currentAt(): number {
    return this.stops[this.cursor]!;
  }

  go(index: number): StepView {
    this.cursor = Math.max(0, Math.min(this.stops.length - 1, index));
    return this.view();
  }

  next(): StepView {
    return this.go(this.cursor + 1);
  }

  prev(): StepView {
    return this.go(this.cursor - 1);
  }

  /** 跳到不超过给定主时钟帧的最近停靠点。 */
  seek(frame: number): StepView {
    let idx = 0;
    for (let i = 0; i < this.stops.length; i += 1) {
      if (this.stops[i]! <= frame + 1e-9) idx = i;
      else break;
    }
    return this.go(idx);
  }

  view(recentCount = 6): StepView {
    const at = this.currentAt;
    const events = this.report.records.filter((r) => r.at <= at + 1e-9);
    const active = this.activeAt(at);
    return {
      at,
      events,
      active,
      recent: events.slice(-recentCount),
    };
  }

  /** 当前时刻活跃的持续状态：取每个 (layer,group) 最新快照，且其进入事件已发生、尚未退出。 */
  private activeAt(at: number): ActiveState[] {
    const latest = new Map<string, ActiveState>();
    for (const snap of this.report.activeTimeline) {
      if (snap.at > at + 1e-9) continue;
      latest.set(`${snap.layer}|${snap.group}`, snap);
    }
    // 用事件记录确认该状态在 at 之后没有对应 exit。
    const out: ActiveState[] = [];
    for (const snap of latest.values()) {
      const exited = this.report.records.some(
        (r) =>
          r.layer === snap.layer &&
          r.eventId === snap.eventId &&
          r.effect === 'exit' &&
          r.executed &&
          r.at <= at + 1e-9 &&
          r.seq > snap.enteredSeq,
      );
      if (!exited) out.push(snap);
    }
    return out.sort((a, b) => a.group.localeCompare(b.group));
  }
}

/** 从报告里提取片段（起止主时钟帧之间的事件），供"挑一个片段逐步播放"。 */
export function sliceReport(report: Report, from: number, to: number): EventRecord[] {
  return report.records.filter((r) => r.at >= from - 1e-9 && r.at <= to + 1e-9);
}

export const CLASSIFICATION_COLORS: Record<string, string> = {
  normal: '#3b82f6',
  reentry: '#8b5cf6',
  duplicate: '#ef4444',
  skipped: '#9ca3af',
};

export const EFFECT_MARK: Record<string, string> = {
  enter: '▲',
  exit: '▼',
  fire: '◆',
};
