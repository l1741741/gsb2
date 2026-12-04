import type { ChartNote } from './types.ts';
import type { StopBand, Timeline } from './timeline.ts';

export interface TransportSnapshot {
  timeMs: number;
  playing: boolean;
  tick: number;
  inStop: boolean;
  stopRemainingMs?: number;
  stop?: StopBand;
}

/**
 * 预览走带：唯一的位置状态是 playerTimeMs；谱面位置由 Timeline 反查。
 * 播放（rAF 推进）、暂停后拖动（seekTime / seekTick）、单步跳音符（seekTick(note.tick)）
 * 都只修改同一个 timeMs，因此三条路径必然落在相同位置。
 */
export class Transport {
  readonly timeline: Timeline;
  timeMs = 0;
  playing = false;
  private lastFrameNow: number | null = null;

  constructor(timeline: Timeline) {
    this.timeline = timeline;
  }

  get durationMs(): number {
    return this.timeline.durationMs;
  }

  snapshot(): TransportSnapshot {
    const position = this.timeline.tickAtTime(this.timeMs);
    return {
      timeMs: this.timeMs,
      playing: this.playing,
      tick: position.tick,
      inStop: position.inStop,
      ...(position.stopRemainingMs !== undefined ? { stopRemainingMs: position.stopRemainingMs } : {}),
      ...(position.stop ? { stop: position.stop } : {}),
    };
  }

  /** 从 performance.now() 时间戳开始 / 继续播放；若已在末尾则回到开头。 */
  play(now: number): void {
    if (this.timeMs >= this.durationMs - 1e-6) this.timeMs = 0;
    this.playing = true;
    this.lastFrameNow = now;
  }

  pause(): void {
    this.playing = false;
    this.lastFrameNow = null;
  }

  toggle(now: number): boolean {
    if (this.playing) this.pause();
    else this.play(now);
    return this.playing;
  }

  /** 用 rAF 时间戳推进；返回是否仍在播放（到达末尾会自动暂停）。 */
  advance(now: number): boolean {
    if (!this.playing) return false;
    if (this.lastFrameNow === null) {
      this.lastFrameNow = now;
      return true;
    }
    const delta = now - this.lastFrameNow;
    this.lastFrameNow = now;
    // 切后台 / 卡顿产生的超大帧间隔截断，避免一次跳过整谱。
    const safeDelta = Math.min(delta, 250);
    this.timeMs = Math.min(this.durationMs, this.timeMs + safeDelta);
    if (this.timeMs >= this.durationMs) {
      this.timeMs = this.durationMs;
      this.pause();
    }
    return this.playing;
  }

  /** 直接定位到播放器时间（拖动时间轴 / 画布）。 */
  seekTime(timeMs: number): void {
    this.timeMs = Math.min(this.durationMs, Math.max(0, timeMs));
    // 拖动后重置帧基准，避免下一帧把拖动间隔算进播放。
    if (this.playing) this.lastFrameNow = null;
  }

  /** 定位到谱面格对应的触发时间（音符定位 / 单步 / 问题定位都走这里）。 */
  seekTick(tick: number): void {
    this.seekTime(this.timeline.timeAtTick(tick));
  }

  /** 跳到指定音符的判定时刻。 */
  seekNote(note: ChartNote): void {
    this.seekTick(note.tick);
  }

  /** 从头复位。 */
  reset(): void {
    this.timeMs = 0;
    this.pause();
    this.lastFrameNow = null;
  }
}

/**
 * 按触发时间排序的音符序列上的前后步进。
 * 排序键与规则 / 画布一致：timeMs、tick、id。
 */
export function sortNotesForNavigation(notes: ChartNote[], timeline: Timeline): ChartNote[] {
  return [...notes].sort(
    (a, b) =>
      timeline.timeAtTick(a.tick) - timeline.timeAtTick(b.tick)
      || a.tick - b.tick
      || a.id.localeCompare(b.id),
  );
}

/**
 * 单步跳转：dir = -1 上一个 / +1 下一个。
 * currentId 为空时，+1 取第一个、-1 取最后一个。
 */
export function stepNote(
  orderedNotes: ChartNote[],
  currentId: string | undefined,
  dir: -1 | 1,
): ChartNote | null {
  if (orderedNotes.length === 0) return null;
  const currentIndex = currentId === undefined ? -1 : orderedNotes.findIndex((note) => note.id === currentId);
  if (currentIndex === -1) {
    return dir === 1 ? (orderedNotes[0] ?? null) : (orderedNotes[orderedNotes.length - 1] ?? null);
  }
  const nextIndex = currentIndex + dir;
  if (nextIndex < 0 || nextIndex >= orderedNotes.length) return null;
  return orderedNotes[nextIndex] ?? null;
}
