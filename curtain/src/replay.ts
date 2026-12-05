import type { ClothSpec, Vec2 } from './types.ts';
import { ClothEngine, type EngineSnapshot } from './engine.ts';
import { StabilityError } from './events.ts';
import type { BreakEvent, InputEvent } from './events.ts';

export interface ReplayScript {
  /** 回放总时长（秒）。 */
  duration: number;
  events: InputEvent[];
}

export interface ReplayState {
  time: number;
  step: number;
  positions: Vec2[];
  hangerPositions: Record<string, Vec2>;
  /** 仍有效连接当前拉伸比，键为连接 id。 */
  linkStretches: Record<string, number>;
  intactLinks: string[];
  brokenLinks: string[];
  releasedPins: number[];
  events: BreakEvent[];
  /** 出错时播放器停在该错误上；正常状态为 null。 */
  failure: { time: number; step: number; obstacleId: string | null; reason: string; message: string } | null;
}

/**
 * 确定性回放播放器。
 *
 * 所有推进都量化到引擎固定步：实时播放、卡顿后一次性补进、跳转重建或单步，
 * 只要最终播放时刻相同，处理过的输入事件序列与固定步数就相同，状态也相同。
 * 跳转一律从零重建引擎并重放输入，断裂事件由引擎台账保证每条只发生一次，
 * 因此把播放头拖回断裂前再次播放，不会产生第二条断裂记录。
 */
export class ReplayPlayer {
  readonly spec: ClothSpec;
  readonly script: ReplayScript;
  private engine: ClothEngine;
  private readonly dt: number;
  private failure: ReplayState['failure'] = null;

  constructor(spec: ClothSpec, script: ReplayScript) {
    this.spec = spec;
    this.script = this.sortedScript(script);
    this.dt = spec.solver.fixedDt;
    this.engine = new ClothEngine(spec);
  }

  private sortedScript(script: ReplayScript): ReplayScript {
    return {
      duration: script.duration,
      events: [...script.events].sort((a, b) => a.time - b.time),
    };
  }

  get time(): number {
    return this.engine.time;
  }

  get step(): number {
    return this.engine.step;
  }

  get hasFailed(): boolean {
    return this.failure !== null;
  }

  /**
   * 推进到 targetTime（秒）。自动量化为固定步整数倍；
   * 传入已经到达的时刻是空操作。卡顿补帧与普通播放走同一入口。
   */
  advance(targetTime: number): ReplayState {
    if (this.failure) return this.state();
    const clamped = Math.min(targetTime, this.script.duration);
    const targetStep = Math.round(clamped / this.dt);
    while (this.engine.step < targetStep) {
      const nextStep = this.engine.step + 1;
      const nextTime = nextStep * this.dt;
      this.applyInputEventsAtOrBefore(nextTime);
      try {
        this.engine.advanceStep(nextTime);
      } catch (error) {
        if (error instanceof StabilityError) {
          this.failure = {
            time: error.time,
            step: error.step,
            obstacleId: error.obstacleId,
            reason: error.reason,
            message: error.message,
          };
          break;
        }
        throw error;
      }
    }
    return this.state();
  }

  /** 单步推进一个固定步，供逐步调试与测试。 */
  stepOnce(): ReplayState {
    return this.advance((this.engine.step + 1) * this.dt);
  }

  /**
   * 跳转到指定时刻：从零重建引擎并重放该时刻之前的全部输入。
   * 向后拖、向前拖都走同一条重建路径，保证状态只依赖时刻，不依赖历史路径。
   */
  seek(targetTime: number): ReplayState {
    const clamped = Math.min(Math.max(targetTime, 0), this.script.duration);
    this.engine = new ClothEngine(this.spec);
    this.pendingIndex = 0;
    this.failure = null;
    return this.advance(clamped);
  }

  /**
   * 直播交互：在当前播放时刻追加一条输入事件，并立即作用于引擎。
   *
   * 事件时刻盖在「下一个固定步边界」上：立即派发让用户当场看到效果，
   * 而 seek 重建时该事件也恰好在同一步生效，两条路径状态逐位一致。
   * 若盖在当前时刻，重建会让它提前一个步生效，产生不同轨迹。
   * 事件同时写入脚本，之后任何 seek/重建都会精确重放它。
   */
  recordInput(event: InputEvent): ReplayState {
    const nextStepTime = (this.engine.step + 1) * this.dt;
    const stamped: InputEvent = { ...event, time: nextStepTime };
    this.script.events.push(stamped);
    this.script.events.sort((a, b) => a.time - b.time);
    // 立即派发的事件已经在脚本中，推进时不能再派发第二次：
    // 同步移动待处理游标越过它（releasePin/moveHanger 本身也是幂等语义）。
    this.pendingIndex = this.script.events.length;
    this.dispatchInput(stamped);
    return this.state();
  }

  private applyInputEventsAtOrBefore(time: number): void {
    while (this.pendingIndex < this.script.events.length) {
      const event = this.script.events[this.pendingIndex]!;
      if (event.time > time) break;
      this.dispatchInput(event);
      this.pendingIndex += 1;
    }
  }

  private pendingIndex = 0;

  private dispatchInput(event: InputEvent): void {
    if (event.type === 'moveHanger') {
      this.engine.moveHanger(event.hangerId, event.pos);
    } else {
      this.engine.releasePin(event.nodeId);
    }
  }

  snapshot(): EngineSnapshot {
    return this.engine.snapshot();
  }

  engineState(): ClothEngine {
    return this.engine;
  }

  state(): ReplayState {
    const snapshot = this.engine.snapshot();
    const hangerPositions: Record<string, Vec2> = {};
    for (const hanger of this.spec.hangers) {
      hangerPositions[hanger.id] = this.engine.hangerPosition(hanger.id);
    }
    return {
      time: snapshot.time,
      step: snapshot.step,
      positions: snapshot.positions,
      hangerPositions,
      linkStretches: snapshot.linkStretches,
      intactLinks: snapshot.intactLinks,
      brokenLinks: snapshot.brokenLinks,
      releasedPins: snapshot.releasedPins,
      events: snapshot.breakEvents,
      failure: this.failure,
    };
  }
}
