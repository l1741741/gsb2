/**
 * rollback.ts —— 输入回滚引擎。
 *
 * 主机逐帧推进；每步只使用“已确认”的输入，缺失时用固定预测策略
 * （NEUTRAL_INPUT，即“没有按键”）临时补位。迟到输入到达时：
 *
 *   - 与预测一致：什么都不用改（预测命中）。
 *   - 与预测不符且目标步仍在保存窗口内：回到目标步开头的快照，
 *     用真实输入重跑目标步到当前步的全部步骤。
 *   - 目标步已经超出保存窗口：拒绝（tooLate），绝不悄悄当成下一步按键。
 *
 * 记账正确性来自结构本身：碰撞/闪避计数只存在于 GameState 里，
 * 重跑是从快照恢复出的旧状态重新执行纯函数 step()，被否决的预测帧
 * 不再参与权威状态，因此已确认的效果不可能被重复记账。
 */
import {
  cloneState,
  createInitialState,
  hashState,
  inputsEqual,
  NEUTRAL_INPUT,
  step,
  type GameState,
  type PlayerInput,
  type SimEvent,
} from './core.ts';
import type { InputEvent, RejectedEvent, RejectReason, Scenario } from './input.ts';

export interface FrameRecord {
  step: number;
  /** 1 表示首次运行；同一帧每次重跑 +1。 */
  attempt: number;
  /** 本次尝试使用的输入。 */
  inputs: [PlayerInput, PlayerInput];
  /** 对应输入是否为预测（未确认）补位。 */
  predicted: [boolean, boolean];
  stateAfter: GameState;
  hashAfter: string;
  events: SimEvent[];
  /** 属于哪一次回滚重跑；首次运行为 null。 */
  rollbackId: number | null;
  /** 被后续重跑否决的预测帧（仅供画面展示，不再是权威状态）。 */
  superseded: boolean;
}

export interface RollbackRecord {
  id: number;
  /** 迟到输入送达时主机所在步。 */
  detectedAtStep: number;
  /** 被修正的步号（回滚定位点）。 */
  correctedStep: number;
  player: number;
  label?: string;
  predictedInput: PlayerInput;
  actualInput: PlayerInput;
  framesReRun: number;
  /** 修正前：该步首次预测执行后的状态。 */
  predictedStateAfter: GameState;
  predictedHash: string;
  /** 修正后：用真实输入重跑该步后的状态。 */
  correctedStateAfter: GameState;
  correctedHash: string;
}

export interface DeliveryResult {
  accepted: boolean;
  reason: RejectReason | null;
  rollbackId: number | null;
}

export interface RunTrace {
  scenario: string;
  totalSteps: number;
  rollbackWindow: number;
  frames: FrameRecord[];
  rollbacks: RollbackRecord[];
  rejected: RejectedEvent[];
  /** 权威帧（每一步最后一次尝试）的逐帧哈希。 */
  authoritativeHashes: { step: number; hash: string }[];
  finalState: GameState;
  finalHash: string;
  log: string[];
}

const key = (player: number, stepNo: number): string => `${player}:${stepNo}`;

/**
 * 按场景的到达顺序预演引擎的接收规则（不推进模拟），
 * 判定每条事件最终是否成为“有效输入”。
 *
 * 有效 = 被引擎接收且会写入 confirmed 表；
 * duplicate / conflict / outOfRange / tooLate 均为无效。
 * 离线基准与到达顺序对比都必须以这份有效性为准。
 */
export function classifyEvents(scenario: Scenario): {
  effective: InputEvent[];
  rejected: { reason: RejectReason; event: InputEvent }[];
} {
  const occupied = new Set<string>();
  const effective: InputEvent[] = [];
  const rejected: { reason: RejectReason; event: InputEvent }[] = [];
  const ordered = scenario.events
    .map((event, index) => ({ event, index }))
    .sort((a, b) => {
      if (a.event.arriveStep !== b.event.arriveStep) return a.event.arriveStep - b.event.arriveStep;
      if (a.event.targetStep !== b.event.targetStep) return a.event.targetStep - b.event.targetStep;
      if (a.event.player !== b.event.player) return a.event.player - b.event.player;
      return a.index - b.index;
    });

  for (const { event } of ordered) {
    const k = key(event.player, event.targetStep);
    if (event.targetStep > scenario.totalSteps) {
      rejected.push({ reason: 'outOfRange', event });
      continue;
    }
    if (occupied.has(k)) {
      // 同槽位的第二条起不生效；内容相同为 duplicate，不同为 conflict。
      const first = effective.find((e) => key(e.player, e.targetStep) === k);
      const same = first !== undefined && inputsEqual(first.input, event.input);
      rejected.push({ reason: same ? 'duplicate' : 'conflict', event });
      continue;
    }
    // 与 RollbackRunner.pruneSnapshots 同一规则：
    // 事件在 arriveStep 步开始前处理，此时主机步号为 arriveStep-1，
    // 最老可修正步 = (arriveStep-1) - window + 1。
    const hostStep = event.arriveStep - 1;
    const oldestCorrectable = hostStep - scenario.rollbackWindow + 1;
    if (event.targetStep < oldestCorrectable) {
      rejected.push({ reason: 'tooLate', event });
      continue;
    }
    occupied.add(k);
    effective.push(event);
  }
  return { effective, rejected };
}

export class RollbackRunner {
  private readonly scenario: Scenario;
  private currentStep = 0;
  private state: GameState;
  /** 已确认输入：player:step -> input。 */
  private confirmed = new Map<string, PlayerInput>();
  /** 每步开头的状态快照：step -> state（按窗口裁剪）。 */
  private snapshots = new Map<number, GameState>();
  /** 当前权威尝试实际使用过的输入。 */
  private lastApplied = new Map<string, PlayerInput>();
  private frames: FrameRecord[] = [];
  private rollbacks: RollbackRecord[] = [];
  private rejected: RejectedEvent[] = [];
  private logLines: string[] = [];
  private rollbackSeq = 0;

  constructor(scenario: Scenario) {
    this.scenario = scenario;
    this.state = createInitialState();
  }

  get step(): number {
    return this.currentStep;
  }

  /** 投递一条输入。重复、矛盾、超窗都会得到明确结果，绝不静默改期。 */
  deliver(ev: InputEvent): DeliveryResult {
    const k = key(ev.player, ev.targetStep);
    const atStep = this.currentStep;

    if (ev.targetStep > this.scenario.totalSteps) {
      this.reject('outOfRange', ev, null, atStep);
      return { accepted: false, reason: 'outOfRange', rollbackId: null };
    }

    const existing = this.confirmed.get(k);
    if (existing !== undefined) {
      if (inputsEqual(existing, ev.input)) {
        // 重复投递：幂等，状态不变。
        this.reject('duplicate', ev, existing, atStep);
        return { accepted: false, reason: 'duplicate', rollbackId: null };
      }
      // 矛盾输入：保留先到的一条，后到的明确拒绝，不做覆盖。
      this.reject('conflict', ev, existing, atStep);
      return { accepted: false, reason: 'conflict', rollbackId: null };
    }

    if (ev.targetStep <= this.currentStep && !this.snapshots.has(ev.targetStep)) {
      // 迟到，但可修正快照已被窗口裁剪。
      this.reject('tooLate', ev, null, atStep);
      return { accepted: false, reason: 'tooLate', rollbackId: null };
    }

    this.confirmed.set(k, ev.input);
    this.logLines.push(
      `step ${atStep}: 接收 P${ev.player} 目标步 ${ev.targetStep} 的输入 ` +
        `${ev.input.action}/${ev.input.dir}${ev.label ? ` (${ev.label})` : ''}`,
    );

    if (ev.targetStep <= this.currentStep) {
      const id = this.rollback(ev);
      return { accepted: true, reason: null, rollbackId: id };
    }
    return { accepted: true, reason: null, rollbackId: null };
  }

  /** 主机推进一个固定步长。 */
  advance(): void {
    const t = this.currentStep + 1;
    this.snapshots.set(t, cloneState(this.state));

    const resolved = this.resolveInputs(t);
    const { state: next, events } = step(this.state, resolved.inputs);
    this.state = next;
    this.currentStep = t;

    this.frames.push({
      step: t,
      attempt: 1,
      inputs: resolved.inputs,
      predicted: resolved.predicted,
      stateAfter: cloneState(next),
      hashAfter: hashState(next),
      events,
      rollbackId: null,
      superseded: false,
    });
    for (const p of [0, 1] as const) {
      this.lastApplied.set(key(p, t), resolved.inputs[p]);
    }

    this.pruneSnapshots();
  }

  /** 按场景跑完整个模拟，返回确定性记录。 */
  run(): RunTrace {
    const ordered = [...this.scenario.events].map((event, index) => ({ event, index }));
    ordered.sort((a, b) => {
      if (a.event.arriveStep !== b.event.arriveStep) return a.event.arriveStep - b.event.arriveStep;
      if (a.event.targetStep !== b.event.targetStep) return a.event.targetStep - b.event.targetStep;
      if (a.event.player !== b.event.player) return a.event.player - b.event.player;
      return a.index - b.index;
    });

    let cursor = 0;
    for (let t = 1; t <= this.scenario.totalSteps; t++) {
      while (cursor < ordered.length && ordered[cursor].event.arriveStep === t) {
        this.deliver(ordered[cursor].event);
        cursor++;
      }
      this.advance();
    }
    // 模拟结束后才到达的输入也要逐条给出明确结论（通常是 tooLate/outOfRange）。
    while (cursor < ordered.length) {
      this.deliver(ordered[cursor].event);
      cursor++;
    }

    const authoritativeHashes = this.authoritativeFrames().map((f) => ({
      step: f.step,
      hash: f.hashAfter,
    }));

    return {
      scenario: this.scenario.name,
      totalSteps: this.scenario.totalSteps,
      rollbackWindow: this.scenario.rollbackWindow,
      frames: this.frames,
      rollbacks: this.rollbacks,
      rejected: this.rejected,
      authoritativeHashes,
      finalState: cloneState(this.state),
      finalHash: hashState(this.state),
      log: this.logLines,
    };
  }

  // ---- 内部实现 ----

  private resolveInputs(t: number): {
    inputs: [PlayerInput, PlayerInput];
    predicted: [boolean, boolean];
  } {
    const inputs: [PlayerInput, PlayerInput] = [{ ...NEUTRAL_INPUT }, { ...NEUTRAL_INPUT }];
    const predicted: [boolean, boolean] = [true, true];
    for (const p of [0, 1] as const) {
      const confirmed = this.confirmed.get(key(p, t));
      if (confirmed !== undefined) {
        inputs[p] = { ...confirmed };
        predicted[p] = false;
      }
    }
    return { inputs, predicted };
  }

  private rollback(ev: InputEvent): number {
    const id = ++this.rollbackSeq;
    const t = ev.targetStep;
    const k = key(ev.player, t);
    const predictedInput = { ...(this.lastApplied.get(k) ?? NEUTRAL_INPUT) };

    // 留下修正前该步的预测状态（取该步尚未被否决的最后一次尝试）。
    const priorFrames = this.frames
      .filter((f) => f.step === t && !f.superseded)
      .sort((a, b) => b.attempt - a.attempt);
    const predictedFrame = priorFrames[0];
    if (predictedFrame === undefined) {
      throw new Error(`回滚到步 ${t} 时找不到该步的历史帧`);
    }
    const predictedStateAfter = cloneState(predictedFrame.stateAfter);
    const predictedHash = predictedFrame.hashAfter;

    this.logLines.push(
      `step ${this.currentStep}: 回滚 #${id} 到步 ${t} —— P${ev.player} 预测 ` +
        `${predictedInput.action}/${predictedInput.dir} 与真实输入 ` +
        `${ev.input.action}/${ev.input.dir} 不符，重跑步 ${t}..${this.currentStep}`,
    );

    // 回到可修正位置。
    const snapshot = this.snapshots.get(t);
    if (snapshot === undefined) throw new Error(`缺少步 ${t} 的快照，回滚无法进行`);
    this.state = cloneState(snapshot);

    for (let simStep = t; simStep <= this.currentStep; simStep++) {
      // 旧尝试标记为被否决。
      for (const f of this.frames) {
        if (f.step === simStep && !f.superseded) f.superseded = true;
      }
      const resolved = this.resolveInputs(simStep);
      const { state: next, events } = step(this.state, resolved.inputs);
      this.state = next;

      const attempt =
        this.frames.filter((f) => f.step === simStep).length + 1;
      this.frames.push({
        step: simStep,
        attempt,
        inputs: resolved.inputs,
        predicted: resolved.predicted,
        stateAfter: cloneState(next),
        hashAfter: hashState(next),
        events,
        rollbackId: id,
        superseded: false,
      });
      for (const p of [0, 1] as const) {
        this.lastApplied.set(key(p, simStep), resolved.inputs[p]);
      }
      // 覆盖下一步快照为重跑后的权威状态，供后续可能的再次回滚使用。
      if (simStep < this.currentStep) {
        this.snapshots.set(simStep + 1, cloneState(next));
      }
    }

    const correctedFrame = [...this.frames]
      .filter((f) => f.step === t && !f.superseded)
      .sort((a, b) => b.attempt - a.attempt)[0];
    if (correctedFrame === undefined) {
      throw new Error(`步 ${t} 重跑后缺少权威帧`);
    }

    this.rollbacks.push({
      id,
      detectedAtStep: this.currentStep,
      correctedStep: t,
      player: ev.player,
      label: ev.label,
      predictedInput,
      actualInput: { ...ev.input },
      framesReRun: this.currentStep - t + 1,
      predictedStateAfter,
      predictedHash,
      correctedStateAfter: cloneState(correctedFrame.stateAfter),
      correctedHash: correctedFrame.hashAfter,
    });
    return id;
  }

  private pruneSnapshots(): void {
    const oldest = this.currentStep - this.scenario.rollbackWindow + 1;
    for (const k of [...this.snapshots.keys()]) {
      if (k < oldest) this.snapshots.delete(k);
    }
  }

  private reject(reason: RejectReason, ev: InputEvent, existing: PlayerInput | null, atStep: number): void {
    this.rejected.push({ reason, event: ev, existing, atStep });
    const detail =
      reason === 'duplicate'
        ? `与已登记输入完全相同（${existing?.action}/${existing?.dir}），幂等忽略`
        : reason === 'conflict'
          ? `与已登记输入 ${existing?.action}/${existing?.dir} 矛盾，保留先到输入`
          : reason === 'tooLate'
            ? `目标步 ${ev.targetStep} 已超出保存窗口（当前最老可修正步 ${this.currentStep - this.scenario.rollbackWindow + 1}）`
            : `目标步 ${ev.targetStep} 超出模拟总步数 ${this.scenario.totalSteps}`;
    this.logLines.push(
      `step ${atStep}: 拒绝 P${ev.player} 目标步 ${ev.targetStep} 的输入 [${reason}] —— ${detail}`,
    );
  }

  authoritativeFrames(): FrameRecord[] {
    const byStep = new Map<number, FrameRecord>();
    for (const f of this.frames) {
      if (f.superseded) continue;
      byStep.set(f.step, f);
    }
    return [...byStep.values()].sort((a, b) => a.step - b.step);
  }
}
