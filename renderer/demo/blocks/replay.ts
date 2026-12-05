import type { Checkpoint, Harness } from '../scenes/three-rooms.ts';
import { drainMicrotasks } from '../scenes/three-rooms.ts';

/**
 * Deterministic timings for the replay. Arrays are per request sequence:
 * - west: slow first read (600), quick retry (90)
 * - mid: first read 120, second read fails after 60, third read 260
 * - east: first read 40 (discarded while unloaded), second read 25
 *
 * The later east read (started at t=200) settles at 225, well before the
 * earlier west read (started at t=0) settles at 600.
 */
export const scriptTiming = {
  'room-west': [{ delayMs: 600 }, { delayMs: 90 }],
  'room-mid': [{ delayMs: 120 }, { delayMs: 60, fail: true, reason: 'door bus timed out' }, { delayMs: 260 }],
  'room-east': [{ delayMs: 40 }, { delayMs: 25 }],
} as const;

export type ReplayAction =
  | { readonly type: 'focus'; readonly block: string }
  | { readonly type: 'edit'; readonly id: string; readonly patch: Readonly<Record<string, unknown>> }
  | { readonly type: 'reload'; readonly block: string };

export interface ReplayExpectation {
  /** `block:status` for each block, sorted by id. */
  readonly statuses?: readonly string[];
  readonly resident?: readonly string[];
  /** Every visible id, sorted; each id appears exactly once here. */
  readonly visibleIds?: readonly string[];
  /** Visible instance count per id; all listed ids must be present. */
  readonly counts?: Readonly<Record<string, number>>;
  readonly state?: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
  readonly sharedIds?: readonly string[];
  readonly referenceCount?: number;
  readonly failure?: { readonly block: string; readonly reason: string };
  /** Minimum number of stale settlements ignored by now. */
  readonly ignoredAtLeast?: number;
}

export interface ReplayStep {
  /** Absolute simulated time, ms. */
  readonly at: number;
  readonly action?: ReplayAction;
  readonly label: string;
  readonly expect: ReplayExpectation;
}

/**
 * Three connected rooms. The script covers: a chest shared by two blocks,
 * a slow read overtaken by a later fast read, a slow read discarded after the
 * block left, unload/reload keeping edited state, and a failed read followed
 * by a retry while the other two rooms stay loaded.
 */
export const replaySteps: readonly ReplayStep[] = [
  {
    at: 0,
    label: '进入中厅：三个区块开始读取',
    action: { type: 'focus', block: 'room-mid' },
    expect: {
      statuses: ['room-east:loading', 'room-mid:loading', 'room-west:loading'],
      resident: ['room-east', 'room-mid', 'room-west'],
      visibleIds: [],
    },
  },
  {
    at: 20,
    label: '退回西厅：东厅离开常驻集合，读盘仍在途',
    action: { type: 'focus', block: 'room-west' },
    expect: {
      statuses: ['room-east:unloaded', 'room-mid:loading', 'room-west:loading'],
      resident: ['room-mid', 'room-west'],
      visibleIds: [],
    },
  },
  {
    at: 40,
    label: '东厅慢读返回，但区块已卸载，回调作废',
    expect: {
      statuses: ['room-east:unloaded', 'room-mid:loading', 'room-west:loading'],
      visibleIds: [],
      ignoredAtLeast: 1,
    },
  },
  {
    at: 120,
    label: '中厅读完：共享宝箱出现一次',
    expect: {
      statuses: ['room-east:unloaded', 'room-mid:ready', 'room-west:loading'],
      visibleIds: ['chest-01', 'door-m2', 'torch-m2'],
      counts: { 'chest-01': 1, 'door-m2': 1, 'torch-m2': 1 },
      state: { 'chest-01': { open: false, count: 2 }, 'door-m2': { locked: true } },
    },
  },
  {
    at: 150,
    label: '修改道具状态：宝箱打开、门解锁',
    action: { type: 'edit', id: 'chest-01', patch: { open: true } },
    expect: {
      statuses: ['room-east:unloaded', 'room-mid:ready', 'room-west:loading'],
      visibleIds: ['chest-01', 'door-m2', 'torch-m2'],
      state: { 'chest-01': { open: true, count: 2 } },
    },
  },
  {
    at: 150,
    label: '同一时间点再改门锁',
    action: { type: 'edit', id: 'door-m2', patch: { locked: false } },
    expect: {
      visibleIds: ['chest-01', 'door-m2', 'torch-m2'],
      state: { 'chest-01': { open: true, count: 2 }, 'door-m2': { locked: false } },
    },
  },
  {
    at: 200,
    label: '回到中厅：东厅发起晚到的快读，西厅慢读仍在路上',
    action: { type: 'focus', block: 'room-mid' },
    expect: {
      statuses: ['room-east:loading', 'room-mid:ready', 'room-west:loading'],
      resident: ['room-east', 'room-mid', 'room-west'],
      visibleIds: ['chest-01', 'door-m2', 'torch-m2'],
      ignoredAtLeast: 1,
    },
  },
  {
    at: 225,
    label: '东厅晚发快读先完成，早发的西厅慢读仍未回来',
    expect: {
      statuses: ['room-east:ready', 'room-mid:ready', 'room-west:loading'],
      visibleIds: ['chest-01', 'chest-e3', 'coin-e3', 'door-m2', 'torch-m2'],
      counts: { 'chest-01': 1, 'door-m2': 1 },
      sharedIds: ['door-m2'],
      referenceCount: 6,
      state: { 'chest-01': { open: true, count: 2 }, 'door-m2': { locked: false } },
    },
  },
  {
    at: 600,
    label: '西厅慢读最后完成：两区共用的宝箱仍然只有一份',
    expect: {
      statuses: ['room-east:ready', 'room-mid:ready', 'room-west:ready'],
      visibleIds: ['chest-01', 'chest-e3', 'coin-e3', 'coin-w1', 'door-m2', 'torch-m2', 'torch-w1'],
      counts: { 'chest-01': 1, 'door-m2': 1 },
      sharedIds: ['chest-01', 'door-m2'],
      referenceCount: 9,
      state: { 'chest-01': { open: true, count: 2 }, 'door-m2': { locked: false } },
    },
  },
  {
    at: 620,
    label: '撤到东厅：西厅卸载，宝箱改由中厅这份引用继续显示',
    action: { type: 'focus', block: 'room-east' },
    expect: {
      statuses: ['room-east:ready', 'room-mid:ready', 'room-west:unloaded'],
      resident: ['room-east', 'room-mid'],
      visibleIds: ['chest-01', 'chest-e3', 'coin-e3', 'door-m2', 'torch-m2'],
      counts: { 'chest-01': 1, 'door-m2': 1 },
      state: { 'chest-01': { open: true, count: 2 }, 'door-m2': { locked: false } },
    },
  },
  {
    at: 700,
    label: '回到中厅：西厅重新读取，慢读进行中',
    action: { type: 'focus', block: 'room-mid' },
    expect: {
      statuses: ['room-east:ready', 'room-mid:ready', 'room-west:loading'],
      visibleIds: ['chest-01', 'chest-e3', 'coin-e3', 'door-m2', 'torch-m2'],
      state: { 'chest-01': { open: true, count: 2 }, 'door-m2': { locked: false } },
    },
  },
  {
    at: 790,
    label: '西厅重新读完：卸载期间的修改仍在',
    expect: {
      statuses: ['room-east:ready', 'room-mid:ready', 'room-west:ready'],
      visibleIds: ['chest-01', 'chest-e3', 'coin-e3', 'coin-w1', 'door-m2', 'torch-m2', 'torch-w1'],
      counts: { 'chest-01': 1 },
      sharedIds: ['chest-01', 'door-m2'],
      referenceCount: 9,
      state: { 'chest-01': { open: true, count: 2 }, 'door-m2': { locked: false } },
    },
  },
  {
    at: 790,
    label: '中厅读取失败：进入重试读盘',
    action: { type: 'reload', block: 'room-mid' },
    expect: {
      statuses: ['room-east:ready', 'room-mid:loading', 'room-west:ready'],
      visibleIds: ['chest-01', 'chest-e3', 'coin-e3', 'coin-w1', 'door-m2', 'torch-m2', 'torch-w1'],
    },
  },
  {
    at: 850,
    label: '中厅读盘失败：失败位置显示在中厅，其余两区保持已加载',
    expect: {
      statuses: ['room-east:ready', 'room-mid:failed', 'room-west:ready'],
      visibleIds: ['chest-01', 'chest-e3', 'coin-e3', 'coin-w1', 'door-m2', 'torch-w1'],
      counts: { 'chest-01': 1, 'door-m2': 1 },
      referenceCount: 6,
      failure: { block: 'room-mid', reason: 'door bus timed out' },
      state: { 'chest-01': { open: true, count: 2 }, 'door-m2': { locked: false } },
    },
  },
  {
    at: 900,
    label: '切回中厅重试：读取进行中，其他区块状态未动',
    action: { type: 'reload', block: 'room-mid' },
    expect: {
      statuses: ['room-east:ready', 'room-mid:loading', 'room-west:ready'],
      visibleIds: ['chest-01', 'chest-e3', 'coin-e3', 'coin-w1', 'door-m2', 'torch-w1'],
      state: { 'chest-01': { open: true, count: 2 }, 'door-m2': { locked: false } },
    },
  },
  {
    at: 1160,
    label: '重试成功：三区恢复常驻，道具编辑状态延续且无重复',
    expect: {
      statuses: ['room-east:ready', 'room-mid:ready', 'room-west:ready'],
      visibleIds: ['chest-01', 'chest-e3', 'coin-e3', 'coin-w1', 'door-m2', 'torch-m2', 'torch-w1'],
      counts: { 'chest-01': 1, 'door-m2': 1, 'torch-m2': 1 },
      sharedIds: ['chest-01', 'door-m2'],
      referenceCount: 9,
      state: { 'chest-01': { open: true, count: 2 }, 'door-m2': { locked: false } },
    },
  },
];

export interface ReplayResult {
  readonly step: ReplayStep;
  readonly checkpoint: Checkpoint;
  readonly mismatches: readonly string[];
}

/** Run the script against a harness, capturing a checkpoint at every step. */
export async function runReplay(harness: Harness): Promise<ReplayResult[]> {
  const results: ReplayResult[] = [];
  let time = 0;
  for (const step of replaySteps) {
    if (step.at < time) throw new Error(`replay step "${step.label}" goes back in time`);
    if (step.at > time) {
      await harness.settle(step.at - time);
      time = step.at;
    }
    const action = step.action;
    if (action?.type === 'focus') {
      const bounds = harness.scene.blockBounds(action.block);
      harness.moveTo(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2);
    } else if (action?.type === 'edit') {
      harness.edit(action.id, action.patch);
    } else if (action?.type === 'reload') {
      harness.scene.reload(action.block);
    }
    await drainMicrotasks();
    const checkpoint = harness.checkpoint(step.label);
    results.push({ step, checkpoint, mismatches: compareExpectation(step.expect, checkpoint) });
  }
  return results;
}

/** Compare a checkpoint against the replay expectation; returns human-readable mismatches. */
export function compareExpectation(expect: ReplayExpectation, checkpoint: Checkpoint): string[] {
  const problems: string[] = [];
  if (expect.statuses && expect.statuses.join('|') !== checkpoint.statuses.join('|')) {
    problems.push(`statuses: expected [${expect.statuses}], got [${checkpoint.statuses}]`);
  }
  if (expect.resident && expect.resident.join('|') !== checkpoint.resident.join('|')) {
    problems.push(`resident: expected [${expect.resident}], got [${checkpoint.resident}]`);
  }
  if (expect.visibleIds && expect.visibleIds.join('|') !== checkpoint.ids.join('|')) {
    problems.push(`visible ids: expected [${expect.visibleIds}], got [${checkpoint.ids}]`);
  }
  if (expect.counts) {
    const actual: Record<string, number> = {};
    for (const id of checkpoint.ids) actual[id] = (actual[id] ?? 0) + 1;
    for (const [id, count] of Object.entries(expect.counts)) {
      if ((actual[id] ?? 0) !== count) problems.push(`count ${id}: expected ${count}, got ${actual[id] ?? 0}`);
    }
  }
  if (expect.state) {
    for (const [id, state] of Object.entries(expect.state)) {
      for (const [key, value] of Object.entries(state)) {
        const actual = checkpoint.state[id]?.[key];
        if (JSON.stringify(actual) !== JSON.stringify(value)) {
          problems.push(`state ${id}.${key}: expected ${JSON.stringify(value)}, got ${JSON.stringify(actual)}`);
        }
      }
    }
  }
  if (expect.sharedIds && expect.sharedIds.join('|') !== checkpoint.sharedIds.join('|')) {
    problems.push(`shared ids: expected [${expect.sharedIds}], got [${checkpoint.sharedIds}]`);
  }
  if (expect.referenceCount !== undefined && expect.referenceCount !== checkpoint.referenceCount) {
    problems.push(`reference count: expected ${expect.referenceCount}, got ${checkpoint.referenceCount}`);
  }
  if (expect.failure) {
    const failure = checkpoint.failures?.[expect.failure.block];
    if (!failure) problems.push(`failure: expected ${expect.failure.block} to be failed`);
    else if (failure !== expect.failure.reason) {
      problems.push(`failure reason: expected "${expect.failure.reason}", got "${failure}"`);
    }
  }
  if (expect.ignoredAtLeast !== undefined && checkpoint.stats.settlementsIgnored < expect.ignoredAtLeast) {
    problems.push(`ignored settlements: expected at least ${expect.ignoredAtLeast}, got ${checkpoint.stats.settlementsIgnored}`);
  }
  return problems;
}
