import type { NormalizedChart, StopMark, TempoChange } from './types.ts';

/** 速度推进段（不含停拍）：谱面格区间 [tickStart, tickEnd] 内按恒定 ms/格 推进。 */
export interface ProgPhase {
  kind: 'prog';
  tickStart: number;
  tickEnd: number;
  /** 该段起点对应的播放器时间（毫秒）。 */
  tStart: number;
  /** 该段终点对应的播放器时间（毫秒）。 */
  tEnd: number;
  msPerTick: number;
  bpm: number;
}

/** 停拍平台段：播放器时间从 tStart 走到 tEnd，谱面位置锁定在 tick。 */
export interface StopPhase {
  kind: 'stop';
  tick: number;
  durationMs: number;
  tStart: number;
  tEnd: number;
}

export type TimelinePhase = ProgPhase | StopPhase;

export interface StopBand {
  tick: number;
  durationMs: number;
  /** 停拍入口时刻 = 锚点拍点音符的触发时刻（entry 侧约定）。 */
  entryTimeMs: number;
  /** 停拍结束、谱面恢复推进的时刻。 */
  exitTimeMs: number;
  mark: StopMark;
}

export interface TickPosition {
  /** 连续谱面位置（格，可为小数；停拍平台内恒为锚点整数格）。 */
  tick: number;
  /** 是否正处在停拍平台内（入口时刻不算，出口时刻不算）。 */
  inStop: boolean;
  /** 停拍剩余毫秒（仅 inStop 时有意义）。 */
  stopRemainingMs?: number;
  stop?: StopBand;
}

export interface BeatPosition {
  /** 0-based 拍坐标 = tick / divisions，例如 6 表示第 7 拍起点。 */
  beat: number;
  /** 1-based 拍号。 */
  beatNumber: number;
  /** 拍内整数格（0 … divisions-1；小数 tick 时取整）。 */
  cell: number;
  /** 形如 "6.00" 的拍坐标文本。 */
  beatText: string;
  /** 形如 "第 7 拍 · 格 0/8"。 */
  label: string;
}

export interface Timeline {
  readonly divisions: number;
  readonly endTick: number;
  readonly durationMs: number;
  readonly phases: TimelinePhase[];
  readonly stopBands: StopBand[];
  readonly tempoAtTick: (tick: number) => TempoChange | { tick: 0; bpm: number };
  /**
   * 谱面格 → 播放器触发时间（毫秒）。
   * 整数格即音符判定时刻；停拍锚点格返回停拍入口侧时刻。
   * 小数格在速度段内线性插值（用于平滑播放头）。
   */
  readonly timeAtTick: (tick: number) => number;
  /** 播放器时间 → 谱面位置；停拍区间内返回锁定的锚点 tick。 */
  readonly tickAtTime: (timeMs: number) => TickPosition;
  readonly beatAtTick: (tick: number) => BeatPosition;
  /** 两个格之间在「速度推进」意义下的毫秒跨度（不含停拍平台）。 */
  readonly progressionSpanMs: (tickA: number, tickB: number) => number;
}

export function msPerTickForBpm(bpm: number, divisions: number): number {
  // 一拍 = 60000/bpm 毫秒；一拍 divisions 格。
  return 60_000 / (bpm * divisions);
}

/**
 * 由归一化谱面构建唯一的时间地图。
 * 同一套换算同时供给：音符定位（Canvas）、规则检查（实际时间差）、预览走带（正反查表）。
 */
export function createTimeline(chart: NormalizedChart): Timeline {
  const { divisions, initialBpm, tempoChanges, stops, endTick } = chart;

  const tempoMarkers: Array<{ tick: number; bpm: number }> = [
    { tick: 0, bpm: initialBpm },
    ...tempoChanges.map((change) => ({ tick: change.tick, bpm: change.bpm })),
  ].sort((a, b) => a.tick - b.tick);

  const stopByTick = new Map<number, StopMark>(stops.map((stop) => [stop.tick, stop]));

  const eventTicks = new Set<number>([0, endTick, ...tempoChanges.map((c) => c.tick), ...stops.map((s) => s.tick)]);
  const events = [...eventTicks].sort((a, b) => a - b);

  const tempoAtTick = (tick: number): { tick: number; bpm: number } => {
    let current = tempoMarkers[0] ?? { tick: 0, bpm: initialBpm };
    for (const marker of tempoMarkers) {
      if (marker.tick <= tick) current = marker;
      else break;
    }
    return current;
  };

  const phases: TimelinePhase[] = [];
  const stopBands: StopBand[] = [];
  let playerTime = 0;

  for (let i = 0; i < events.length; i += 1) {
    const eventTick = events[i] as number;
    const arrivalTime = playerTime; // 到达该拍点的时刻 = 该 tick 音符的触发时刻

    const stop = stopByTick.get(eventTick);
    if (stop) {
      const band: StopBand = {
        tick: eventTick,
        durationMs: stop.durationMs,
        entryTimeMs: arrivalTime,
        exitTimeMs: arrivalTime + stop.durationMs,
        mark: stop,
      };
      stopBands.push(band);
      phases.push({
        kind: 'stop',
        tick: eventTick,
        durationMs: stop.durationMs,
        tStart: arrivalTime,
        tEnd: band.exitTimeMs,
      });
      playerTime = band.exitTimeMs;
    }

    const nextTick = events[i + 1];
    if (nextTick !== undefined && nextTick > eventTick) {
      const tempo = tempoAtTick(eventTick);
      const msPerTick = msPerTickForBpm(tempo.bpm, divisions);
      const duration = (nextTick - eventTick) * msPerTick;
      const phase: ProgPhase = {
        kind: 'prog',
        tickStart: eventTick,
        tickEnd: nextTick,
        tStart: playerTime,
        tEnd: playerTime + duration,
        msPerTick,
        bpm: tempo.bpm,
      };
      phases.push(phase);
      playerTime = phase.tEnd;
    }
  }

  const durationMs = playerTime;

  const clampTick = (tick: number): number => Math.min(endTick, Math.max(0, tick));
  const clampTime = (time: number): number => Math.min(durationMs, Math.max(0, time));

  const timeAtTick = (rawTick: number): number => {
    const tick = clampTick(rawTick);
    // 优先在速度段内插值；停拍锚点格会落在前一段的 tEnd（= 入口时刻）。
    for (const phase of phases) {
      if (phase.kind !== 'prog') continue;
      if (tick >= phase.tickStart && tick <= phase.tickEnd) {
        return phase.tStart + (tick - phase.tickStart) * phase.msPerTick;
      }
    }
    // 理论上不会到达：tick 0 且只有停拍等退化情况。
    return 0;
  };

  const tickAtTime = (rawTimeMs: number): TickPosition => {
    const time = clampTime(rawTimeMs);
    for (const phase of phases) {
      if (phase.kind === 'stop') {
        // [tStart, tEnd) 为停拍平台；tEnd 精确等于出口，交回速度段。
        if (time >= phase.tStart && time < phase.tEnd) {
          const band = stopBands.find((b) => b.tick === phase.tick);
          return {
            tick: phase.tick,
            inStop: true,
            stopRemainingMs: phase.tEnd - time,
            ...(band ? { stop: band } : {}),
          };
        }
        continue;
      }
      if (time >= phase.tStart && time <= phase.tEnd) {
        const tick = phase.tickStart + (time - phase.tStart) / phase.msPerTick;
        return { tick: clampTick(tick), inStop: false };
      }
    }
    // 末时刻：落在最后一个事件格。
    return { tick: endTick, inStop: false };
  };

  const beatAtTick = (rawTick: number): BeatPosition => {
    const tick = clampTick(rawTick);
    const beat = tick / divisions;
    const beatNumber = Math.floor(beat) + 1;
    const cell = Math.min(divisions - 1, Math.max(0, Math.floor(tick - Math.floor(tick / divisions) * divisions)));
    const beatText = beat.toFixed(2);
    return {
      beat,
      beatNumber,
      cell,
      beatText,
      label: `第 ${beatNumber} 拍 · 格 ${cell}/${divisions}（拍坐标 ${beatText}）`,
    };
  };

  const progressionSpanMs = (tickA: number, tickB: number): number => {
    const a = clampTick(Math.min(tickA, tickB));
    const b = clampTick(Math.max(tickA, tickB));
    let span = 0;
    for (const phase of phases) {
      if (phase.kind !== 'prog') continue;
      const lo = Math.max(a, phase.tickStart);
      const hi = Math.min(b, phase.tickEnd);
      if (hi > lo) span += (hi - lo) * phase.msPerTick;
    }
    return span;
  };

  return {
    divisions,
    endTick,
    durationMs,
    phases,
    stopBands,
    tempoAtTick,
    timeAtTick,
    tickAtTime,
    beatAtTick,
    progressionSpanMs,
  };
}

/** 毫秒格式化为 `1234 ms`（保留至多 3 位小数，去掉多余 0）。 */
export function formatMs(ms: number): string {
  const rounded = Math.round(ms * 1000) / 1000;
  return `${Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(3).replace(/0+$/, '').replace(/\.$/, '')} ms`;
}

/** 毫秒格式化为播放器时钟 `mm:ss.mmm`。 */
export function formatClock(ms: number): string {
  const clamped = Math.max(0, ms);
  const totalSeconds = clamped / 1000;
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = Math.floor(totalSeconds % 60);
  const millis = Math.floor(clamped % 1000);
  const pad = (value: number, width = 2): string => String(value).padStart(width, '0');
  return `${pad(minutes)}:${pad(seconds)}.${pad(millis, 3)}`;
}
