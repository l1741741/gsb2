/**
 * 两张内置关卡的验收测试：
 * 1. 内置通关方案逐条合法且确实通关（步数与动作数一致）；
 * 2. 关卡一的方案必须经过 handover，且交接前后目标箱跨轨；
 * 3. 关卡二的最短解包含 syncMove，且排除 syncMove 后 BFS 穷尽无解；
 * 4. 用一个最小同构夹具证明“无交接不可解 / 有交接最短解含交接”；
 * 5. 结构不变量：真实关卡上除 handover 外的动作都不改变箱子所在行 y。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import type { Action, ActionKind, LevelDef } from '../src/engine/types.ts';
import { LEVEL_1, LEVEL_2, LEVELS, L1_SOLUTION, L2_SOLUTION } from '../src/engine/levels.ts';
import { runReplay } from '../src/engine/replay.ts';
import { solveLevel, countKind } from '../src/engine/solve.ts';
import { applyAction, createInitialState } from '../src/engine/rules.ts';
import { GameSession } from '../src/engine/session.ts';

test('两张关卡定义完整且 id 唯一', () => {
  assert.equal(LEVELS.length, 2);
  assert.equal(new Set(LEVELS.map((l) => l.id)).size, 2);
  for (const level of LEVELS) {
    assert.ok(level.cols >= 8 && level.rows >= 5);
    assert.ok(level.railA < level.railB);
    for (const box of level.boxes) {
      assert.ok(box.w >= 1 && box.d >= 1 && box.h >= 1);
    }
    for (const pit of level.pits) {
      assert.ok(pit.w >= 1 && pit.d >= 1);
    }
  }
});

test('关卡一内置方案：24 步全部合法、通关，且包含 1 次交接', () => {
  const run = runReplay(LEVEL_1, L1_SOLUTION);
  assert.ok(run.ok, run.failure ? `第 ${run.failure.index + 1} 步失败: ${run.failure.result.reason}` : '');
  assert.equal(run.frames.length, L1_SOLUTION.length + 1);
  assert.equal(run.finalState.status, 'won');
  assert.equal(run.finalState.steps, L1_SOLUTION.length);
  assert.equal(countKind(L1_SOLUTION, 'handover'), 1);
  assert.equal(L1_SOLUTION.length, 24);

  // 目标箱最终都在指定坑位、坑底高程
  const relay = run.finalState.boxes.relay!;
  const pebble = run.finalState.boxes.pebble!;
  assert.deepEqual({ x: relay.x, y: relay.y, z: relay.z, status: relay.status }, { x: 8, y: 5, z: -1, status: 'grounded' });
  assert.deepEqual({ x: pebble.x, y: pebble.y, z: pebble.z, status: pebble.status }, { x: 0, y: 1, z: -1, status: 'grounded' });
});

test('关卡一：交接动作把 relay 从上轨行换到下轨行；删掉交接则方案无法通关', () => {
  const hoIndex = L1_SOLUTION.findIndex((a) => a.kind === 'handover');
  assert.equal(hoIndex, 18); // 第 19 条动作（0-based 18）
  const run = runReplay(LEVEL_1, L1_SOLUTION);
  assert.ok(run.ok);
  const before = run.frames[hoIndex]!.state.boxes.relay!;
  const after = run.frames[hoIndex + 1]!.state.boxes.relay!;
  assert.equal(before.y, LEVEL_1.railA);
  assert.equal(after.y, LEVEL_1.railB);
  assert.equal(after.status, 'carried');
  assert.equal(run.frames[hoIndex + 1]!.state.cranes.B.grip?.boxId, 'relay');

  // 删掉交接动作后重放：后续“B 落放”会因 B 空钩而失败
  const withoutHandover = L1_SOLUTION.filter((_, i) => i !== hoIndex);
  const broken = runReplay(LEVEL_1, withoutHandover);
  assert.equal(broken.ok, false);
  assert.ok(broken.failure);
  const finalWon = broken.frames.at(-1)!.state.status === 'won';
  assert.equal(finalWon, false);
});

test('关卡一结构不变量：在 relay 被吊运的真实状态上试算所有非交接动作，没有任何动作改变箱子 y', () => {
  const session = new GameSession(LEVEL_1);
  for (const a of L1_SOLUTION.slice(0, 9)) {
    const r = session.dispatch(a);
    assert.ok(r.ok, r.reason);
  }
  // 此时 relay 由 A  solo 携带、位于上轨
  const yBefore = Object.fromEntries(Object.entries(session.state.boxes).map(([id, b]) => [id, b.y]));
  const probes: Action[] = [
    { kind: 'move', crane: 'A', dx: -1 },
    { kind: 'move', crane: 'A', dx: 1 },
    { kind: 'raise', crane: 'A' },
    { kind: 'lower', crane: 'A' },
    { kind: 'release', crane: 'A' },
    { kind: 'move', crane: 'B', dx: 1 },
    { kind: 'move', crane: 'B', dx: -1 },
    { kind: 'raise', crane: 'B' },
    { kind: 'lower', crane: 'B' },
    { kind: 'grab', crane: 'B' },
    { kind: 'release', crane: 'B' },
    { kind: 'syncMove', dx: 1 },
    { kind: 'syncRaise' },
  ];
  for (const action of probes) {
    const r = applyAction(LEVEL_1, session.state, action);
    if (r.ok && r.state) {
      for (const [id, y] of Object.entries(yBefore)) {
        assert.equal(r.state.boxes[id]!.y, y, `动作 ${action.kind}(${JSON.stringify(action)}) 改变了箱子 ${id} 的行 y`);
      }
    }
  }
});

test('关卡二内置方案：14 步通关，含 6 次双机同步移动与完整同步升降/落放', () => {
  const run = runReplay(LEVEL_2, L2_SOLUTION);
  assert.ok(run.ok, run.failure ? `第 ${run.failure.index + 1} 步失败: ${run.failure.result.reason}` : '');
  assert.equal(run.finalState.status, 'won');
  assert.equal(L2_SOLUTION.length, 14);
  assert.equal(countKind(L2_SOLUTION, 'syncMove'), 6);
  assert.equal(countKind(L2_SOLUTION, 'syncRaise'), 1);
  assert.equal(countKind(L2_SOLUTION, 'syncLower'), 2);
  assert.equal(countKind(L2_SOLUTION, 'syncRelease'), 1);
  assert.equal(run.finalState.boxes.beam!.x, 9);
  assert.equal(run.finalState.boxes.beam!.z, -1);
  assert.equal(run.finalState.boxes.beam!.status, 'grounded');
  assert.equal(run.finalState.cranes.A.x, 9);
  assert.equal(run.finalState.cranes.B.x, 9);
});

test('关卡二 BFS：最短解 14 步且含 syncMove；排除 syncMove 后状态穷尽、无解', () => {
  const full = solveLevel(LEVEL_2, undefined, { maxStates: 200_000 });
  assert.ok(full.solution, `BFS 应找到关卡二解（explored=${full.explored} truncated=${full.truncated}）`);
  assert.equal(full.truncated, false);
  assert.equal(full.solution!.length, 14);
  assert.ok(countKind(full.solution!, 'syncMove') >= 6);
  // BFS 最短解应当就是内置方案的长度；校验其确实通关
  const run = runReplay(LEVEL_2, full.solution!);
  assert.ok(run.ok);
  assert.equal(run.finalState.status, 'won');

  const noSync = solveLevel(LEVEL_2, undefined, {
    excludeKinds: new Set<ActionKind>(['syncMove']),
    maxStates: 200_000,
  });
  assert.equal(noSync.solution, null, '没有 syncMove 时大件无法平移，不应通关');
  assert.equal(noSync.truncated, false, '小状态空间应已穷尽');
  assert.ok(noSync.explored < 10_000);
});

/** 最小同构夹具：一箱在上轨、坑在下轨、唯一交接工位 x=2。 */
const HANDOVER_FIXTURE: LevelDef = {
  id: 'fixture-handover',
  name: '交接夹具',
  tagline: '',
  brief: '',
  cols: 5,
  rows: 4,
  railA: 1,
  railB: 2,
  handovers: [{ id: 'H', x: 2, label: '交接' }],
  pits: [{ id: 'p', label: '坑', x: 3, y: 2, w: 1, d: 1, target: 'c' }],
  boxes: [{ id: 'c', label: '箱', w: 1, d: 1, h: 1, x: 0, y: 1, z: 0, color: '#22d3ee', target: 'p' }],
  cranes: { A: { x: 0, lift: 1 }, B: { x: 4, lift: 1 } },
  tips: [],
};

test('交接必要性（最小夹具 BFS）：完整搜索的最短解含 handover；禁用 handover 后穷尽无解', () => {
  const full = solveLevel(HANDOVER_FIXTURE, undefined, { maxStates: 100_000 });
  assert.ok(full.solution, `夹具应有解（explored=${full.explored}）`);
  assert.equal(full.truncated, false);
  assert.ok(countKind(full.solution!, 'handover') >= 1, '最短解必须使用交接');
  const run = runReplay(HANDOVER_FIXTURE, full.solution!);
  assert.ok(run.ok);
  assert.equal(run.finalState.status, 'won');

  const noHo = solveLevel(HANDOVER_FIXTURE, undefined, {
    excludeKinds: new Set<ActionKind>(['handover']),
    maxStates: 100_000,
  });
  assert.equal(noHo.solution, null);
  assert.equal(noHo.truncated, false);
});

test('失败动作不消耗步数的端到端会话断言（两关各试一批非法指令）', () => {
  for (const level of [LEVEL_1, LEVEL_2]) {
    const session = new GameSession(level);
    const probes: Action[] = [
      { kind: 'release', crane: 'A' },
      { kind: 'release', crane: 'B' },
      { kind: 'syncMove', dx: 1 },
      { kind: 'syncRaise' },
      { kind: 'handover', from: 'A', to: 'B' },
      { kind: 'grab', crane: 'A' }, // 初始钩高与箱顶通常不符/或无箱
    ];
    for (const action of probes) {
      const before = structuredClone(session.state);
      const r = session.dispatch(action);
      if (!r.ok) {
        assert.equal(session.state.steps, 0, `${level.id} 失败动作 ${action.kind} 不应加步`);
        assert.deepEqual(session.state, before, `${level.id} 失败后状态不变`);
      }
    }
    assert.equal(session.log.length, 0);
  }
});

test('createInitialState 不共享引用且步数为 0', () => {
  const a = createInitialState(LEVEL_1);
  const b = createInitialState(LEVEL_1);
  assert.notEqual(a.cranes.A, b.cranes.A);
  assert.notEqual(a.boxes.relay, b.boxes.relay);
  assert.equal(a.steps, 0);
  assert.equal(a.status, 'playing');
});
