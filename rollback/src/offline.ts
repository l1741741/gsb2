/**
 * offline.ts —— 离线基准运行与到达顺序对比。
 *
 * 离线模式假设主机在第 1 步之前就拿到全部“有效输入”，全程没有预测。
 * 回滚运行最终必须与它逐帧一致，这是本工具的核心正确性判据。
 */
import {
  createInitialState,
  hashState,
  NEUTRAL_INPUT,
  step,
  type GameState,
  type PlayerInput,
  type SimEvent,
} from './core.ts';
import type { InputEvent, Scenario } from './input.ts';
import { classifyEvents, RollbackRunner, type RunTrace } from './rollback.ts';

export interface OfflineFrame {
  step: number;
  inputs: [PlayerInput, PlayerInput];
  stateAfter: GameState;
  hashAfter: string;
  events: SimEvent[];
}

export interface OfflineRun {
  frames: OfflineFrame[];
  finalState: GameState;
  finalHash: string;
}

/**
 * 按 (player, targetStep) 汇总场景里最终生效的输入。
 * 直接复用回滚引擎的接收规则（窗口、去重、去矛盾、越界），
 * 保证离线基准与回滚运行基于完全相同的一份有效输入。
 */
export function buildConfirmedMap(scenario: Scenario): Map<string, PlayerInput> {
  const map = new Map<string, PlayerInput>();
  for (const event of classifyEvents(scenario).effective) {
    map.set(`${event.player}:${event.targetStep}`, { ...event.input });
  }
  return map;
}

/** 离线运行：第 1 步前已知全部有效输入，无预测、无回滚。 */
export function runOffline(scenario: Scenario): OfflineRun {
  const confirmed = buildConfirmedMap(scenario);
  let state = createInitialState();
  const frames: OfflineFrame[] = [];

  for (let t = 1; t <= scenario.totalSteps; t++) {
    const inputs: [PlayerInput, PlayerInput] = [{ ...NEUTRAL_INPUT }, { ...NEUTRAL_INPUT }];
    for (const p of [0, 1] as const) {
      const v = confirmed.get(`${p}:${t}`);
      if (v !== undefined) inputs[p] = { ...v };
    }
    const r = step(state, inputs);
    state = r.state;
    frames.push({
      step: t,
      inputs,
      stateAfter: state,
      hashAfter: hashState(state),
      events: r.events,
    });
  }
  return { frames, finalState: state, finalHash: hashState(state) };
}

export interface FrameDiff {
  step: number;
  offlineHash: string;
  rollbackHash: string;
}

export interface ConsistencyReport {
  equal: boolean;
  finalEqual: boolean;
  diffs: FrameDiff[];
  offlineFinalHash: string;
  rollbackFinalHash: string;
  rollbackCount: number;
}

/** 比较离线基准与回滚运行的逐帧哈希。 */
export function compareWithOffline(scenario: Scenario, trace: RunTrace): ConsistencyReport {
  const offline = runOffline(scenario);
  const auth = trace.authoritativeHashes;
  const diffs: FrameDiff[] = [];
  for (const f of offline.frames) {
    const rb = auth.find((a) => a.step === f.step);
    if (rb === undefined || rb.hash !== f.hashAfter) {
      diffs.push({
        step: f.step,
        offlineHash: f.hashAfter,
        rollbackHash: rb?.hash ?? 'missing',
      });
    }
  }
  return {
    equal: diffs.length === 0,
    finalEqual: offline.finalHash === trace.finalHash,
    diffs,
    offlineFinalHash: offline.finalHash,
    rollbackFinalHash: trace.finalHash,
    rollbackCount: trace.rollbacks.length,
  };
}

/**
 * 生成同一批有效输入的另一种到达顺序。
 *
 * 关键约束：重排只能改变到达的先后，不能改变任何事件的有效性
 * （不能把窗口内的输入挪出窗口，反之亦然），否则比较的就不再是
 * “同一批有效输入”。因此所有变体都把每条事件的迟到量（arrive-target）
 * 原样保留，只改变“同一到达时刻多条事件”的处理次序。
 *
 * variant 0：原始顺序。
 * variant 1：同一到达时刻内交换两名玩家的先后。
 * variant 2：同一到达时刻内按目标步降序处理。
 */
export function reorderArrivals(scenario: Scenario, variant: number): InputEvent[] {
  const events = scenario.events.map((e) => ({ ...e, input: { ...e.input } }));
  if (variant === 0) return events;
  if (variant === 1) {
    return events.sort((a, b) => {
      if (a.arriveStep !== b.arriveStep) return a.arriveStep - b.arriveStep;
      if (a.targetStep !== b.targetStep) return a.targetStep - b.targetStep;
      return b.player - a.player;
    });
  }
  return events.sort((a, b) => {
    if (a.arriveStep !== b.arriveStep) return a.arriveStep - b.arriveStep;
    if (a.targetStep !== b.targetStep) return b.targetStep - a.targetStep;
    return a.player - b.player;
  });
}

/** 对多种到达顺序各跑一次回滚引擎，比较最终哈希是否完全一致。 */
export function compareArrivalOrders(scenario: Scenario, variants = 3): {
  hashes: string[];
  equal: boolean;
  perVariant: { variant: number; finalHash: string; rollbackCount: number; rejectedCount: number }[];
} {
  const perVariant: { variant: number; finalHash: string; rollbackCount: number; rejectedCount: number }[] = [];
  for (let v = 0; v < variants; v++) {
    const reordered: Scenario = {
      ...scenario,
      events: reorderArrivals(scenario, v),
    };
    const trace = new RollbackRunner(reordered).run();
    perVariant.push({
      variant: v,
      finalHash: trace.finalHash,
      rollbackCount: trace.rollbacks.length,
      rejectedCount: trace.rejected.length,
    });
  }
  const hashes = perVariant.map((p) => p.finalHash);
  return { hashes, equal: new Set(hashes).size === 1, perVariant };
}
