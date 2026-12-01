/**
 * 引擎规则单元测试：
 * - 高度分层的箱子碰撞与“升高越过”；
 * - 吊车次序（不能凭空交换越过）；
 * - 挂钩高度/对齐；
 * - 落放承托面与“半箱漂坑”；
 * - 双机大件同步约束；
 * - 失败指令不消耗步数、状态不变；
 * - 预览纯函数与会话撤销。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import type { Action, GameState, LevelDef } from '../src/engine/types.ts';
import { LEVEL_1, LEVEL_2, L1_SOLUTION, L2_SOLUTION } from '../src/engine/levels.ts';
import { applyAction, createInitialState, previewAction } from '../src/engine/rules.ts';
import { GameSession } from '../src/engine/session.ts';

function dispatchAll(session: GameSession, actions: readonly Action[]): void {
  for (const a of actions) {
    const r = session.dispatch(a);
    assert.ok(r.ok, `动作应成功: ${JSON.stringify(a)} -> ${r.code} ${r.reason ?? ''}`);
  }
}

// ---------- 高度 / 碰撞 ----------

test('L1：同高度横穿路障箱被拒绝（BOX_COLLISION），升高一层后可从上方越过', () => {
  const session = new GameSession(LEVEL_1);
  // 走完内置方案前 9 步：A 送完小箱，对位并抓住 relay（z=0，A 在 x=2，lift=1）
  dispatchAll(session, L1_SOLUTION.slice(0, 9));
  assert.equal(session.state.steps, 9);
  assert.equal(session.state.boxes.relay!.status, 'carried');
  assert.equal(session.state.boxes.relay!.z, 0);

  // 不升高直接右移：relay 目标占地 cols 3-4，与 blocker-a (4,1) 同层冲突
  const blocked = session.dispatch({ kind: 'move', crane: 'A', dx: 1 });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.code, 'BOX_COLLISION');
  assert.ok(blocked.reason?.includes('体积冲突'));
  assert.deepEqual(
    blocked.cells?.map((c) => `${c.x},${c.y}`).sort(),
    ['4,1'],
  );
  assert.equal(session.state.steps, 9, '失败动作不消耗步数');
  assert.equal(session.state.cranes.A.x, 2, '吊车位置未变');

  // 升高一级（relay z=1，占层 1；路障占层 0，竖直不相交）
  const raised = session.dispatch({ kind: 'raise', crane: 'A' });
  assert.ok(raised.ok, raised.reason);
  assert.equal(session.state.boxes.relay!.z, 1);

  const pass = session.dispatch({ kind: 'move', crane: 'A', dx: 1 });
  assert.ok(pass.ok, pass.reason);
  assert.equal(session.state.boxes.relay!.x, 3);
  assert.equal(session.state.steps, 11);
});

test('竖直层相交时即使升高也会碰撞：高箱与抬升后的箱子冲突', () => {
  // 构造最小夹具：地面有一个 h=2 的高箱，吊运箱抬到 z=1（占层 1）仍与高箱层 [0,2) 相交
  const level: LevelDef = {
    id: 't-height', name: 't', tagline: '', brief: '', cols: 6, rows: 4, railA: 1, railB: 2,
    handovers: [], pits: [],
    boxes: [
      { id: 'tall', label: '高箱', w: 1, d: 1, h: 2, x: 2, y: 1, z: 0, color: '#999' },
      { id: 'carry', label: '吊运箱', w: 1, d: 1, h: 1, x: 0, y: 1, z: 0, color: '#3af' },
    ],
    cranes: { A: { x: 0, lift: 1 }, B: { x: 5, lift: 1 } },
    tips: [],
  };
  const state = createInitialState(level);
  state.cranes.A.grip = { boxId: 'carry', kind: 'solo', offsetX: 0, offsetY: 0 };
  state.boxes.carry!.status = 'carried';

  // 抬到 z=1：与高箱在层 1 相交
  const lift = applyAction(level, state, { kind: 'raise', crane: 'A' });
  assert.equal(lift.ok, true);
  const moved = applyAction(level, lift.state!, { kind: 'move', crane: 'A', dx: 1 });
  // 先移到 x=1 不接触；再移到 x=2 与高箱同格且层重叠 → 冲突
  const moved2 = applyAction(level, moved.state!, { kind: 'move', crane: 'A', dx: 1 });
  assert.equal(moved2.ok, false);
  assert.equal(moved2.code, 'BOX_COLLISION');
});

// ---------- 吊车次序 / 越界 ----------

test('吊车不能凭空交换越过彼此：A 对齐 B 后再越列被拒绝（CRANE_CROSS）且不耗步', () => {
  const session = new GameSession(LEVEL_1);
  // A 从 x=1 连续右移 9 次到达 x=10，与初始 B(x=10) 同列对齐（允许）
  for (let i = 0; i < 9; i += 1) {
    const r = session.dispatch({ kind: 'move', crane: 'A', dx: 1 });
    assert.ok(r.ok, r.reason);
  }
  assert.equal(session.state.cranes.A.x, 10);
  assert.equal(session.state.cranes.B.x, 10);

  const cross = session.dispatch({ kind: 'move', crane: 'A', dx: 1 });
  assert.equal(cross.ok, false);
  assert.equal(cross.code, 'CRANE_CROSS');
  assert.ok(cross.reason?.includes('越过'));
  assert.equal(session.state.steps, 9);
  assert.equal(session.state.cranes.A.x, 10);
});

test('B 对称地不能越过 A；轨道端点移动被拒绝（OUT_OF_BOUNDS）', () => {
  const session = new GameSession(LEVEL_1);
  for (let i = 0; i < 9; i += 1) {
    assert.ok(session.dispatch({ kind: 'move', crane: 'B', dx: -1 }).ok);
  }
  assert.equal(session.state.cranes.B.x, 1); // 与 A(x=1) 对齐
  const cross = session.dispatch({ kind: 'move', crane: 'B', dx: -1 });
  assert.equal(cross.code, 'CRANE_CROSS');

  const fresh = new GameSession(LEVEL_1);
  fresh.state.cranes.A.x = 0;
  const edge = fresh.dispatch({ kind: 'move', crane: 'A', dx: -1 });
  assert.equal(edge.code, 'OUT_OF_BOUNDS');
  assert.equal(fresh.state.steps, 0);
});

// ---------- 挂钩 ----------

test('挂钩要求吊钩在箱内且高度等于箱顶，否则给出明确原因', () => {
  const session = new GameSession(LEVEL_1);
  // 初始 A(x=1,lift=2) 正压在 pebble(1,1,z=0,h=1，箱顶 1) 上，高度不符
  const mismatch = session.dispatch({ kind: 'grab', crane: 'A' });
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.code, 'GRAB_HEIGHT_MISMATCH');
  assert.ok(mismatch.reason?.includes('箱顶高度'));
  assert.equal(session.state.steps, 0);

  // 降到 lift=1 后抓取成功
  assert.ok(session.dispatch({ kind: 'lower', crane: 'A' }).ok);
  const grab = session.dispatch({ kind: 'grab', crane: 'A' });
  assert.ok(grab.ok, grab.reason);
  assert.equal(session.state.cranes.A.grip?.boxId, 'pebble');
  assert.equal(session.state.boxes.pebble!.status, 'carried');

  // 已挂箱再挂钩 → CRANE_BUSY
  const busy = session.dispatch({ kind: 'grab', crane: 'A' });
  assert.equal(busy.code, 'CRANE_BUSY');

  // 空钩在无箱位置 → GRAB_NO_BOX
  const b = new GameSession(LEVEL_1);
  b.state.cranes.B.x = 0;
  const noBox = b.dispatch({ kind: 'grab', crane: 'B' });
  assert.equal(noBox.code, 'GRAB_NO_BOX');
});

// ---------- 承托面 / 半箱漂坑 ----------

const STRADDLE_LEVEL: LevelDef = {
  id: 't-straddle',
  name: '跨坑夹具',
  tagline: '', brief: '', cols: 6, rows: 5, railA: 1, railB: 3,
  handovers: [],
  pits: [{ id: 'pit1', label: '测试坑', x: 2, y: 1, w: 2, d: 1, target: 'long' }],
  boxes: [
    { id: 'long', label: '2×1 长箱', w: 2, d: 1, h: 1, x: 1, y: 1, z: 0, color: '#22d3ee', target: 'pit1' },
  ],
  cranes: { A: { x: 1, lift: 1 }, B: { x: 5, lift: 2 } },
  tips: [],
};

function heldState(level: LevelDef, boxPatch: Partial<GameState['boxes'][string]>, cranePatch: Partial<GameState['cranes']['A']>): GameState {
  const state = createInitialState(level);
  Object.assign(state.boxes.long!, boxPatch);
  Object.assign(state.cranes.A!, cranePatch);
  state.cranes.A.grip = { boxId: 'long', kind: 'solo', offsetX: 0, offsetY: 0 };
  state.boxes.long!.status = 'carried';
  return state;
}

test('2×1 箱子半跨坑口、箱底在 z=0 时落放被拒（RELEASE_UNSUPPORTED）并高亮坑格', () => {
  // 箱在 x=1 占 cols 1(地面) 与 2(坑)；坑区域 x=2..3
  const state = heldState(STRADDLE_LEVEL, { x: 1, y: 1, z: 0 }, { x: 1, lift: 1 });
  const before = structuredClone(state);
  const r = applyAction(STRADDLE_LEVEL, state, { kind: 'release', crane: 'A' });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'RELEASE_UNSUPPORTED');
  assert.ok(r.reason?.includes('承托面'));
  assert.ok(r.reason?.includes('半个箱子') || r.reason?.includes('悬空'));
  assert.ok(r.cells?.some((c) => c.x === 2 && c.y === 1), '应高亮缺少承托的坑格');
  // 纯函数：输入状态未被修改
  assert.deepEqual(state, before);
  assert.equal(state.boxes.long!.status, 'carried');
});

test('2×1 箱子完全落入 2 格坑位并降到坑底 z=-1 时落放成功', () => {
  const state = heldState(STRADDLE_LEVEL, { x: 2, y: 1, z: -1 }, { x: 2, lift: 0 });
  const r = applyAction(STRADDLE_LEVEL, state, { kind: 'release', crane: 'A' });
  assert.ok(r.ok, r.reason);
  assert.equal(r.state!.boxes.long!.status, 'grounded');
  assert.equal(r.state!.cranes.A.grip, null);
  assert.equal(r.state!.steps, 1);
  assert.equal(r.won, true, '目标箱与坑位重合且在坑底 → 通关');
});

test('落放时与其他箱子同体积重叠 → RELEASE_OVERLAP', () => {
  const level: LevelDef = {
    ...STRADDLE_LEVEL,
    id: 't-overlap',
    pits: [],
    boxes: [
      ...STRADDLE_LEVEL.boxes,
      { id: 'other', label: '占格箱', w: 1, d: 1, h: 1, x: 1, y: 1, z: 0, color: '#f00' },
    ],
  };
  const state = heldState(level, { x: 1, y: 1, z: 0 }, { x: 1, lift: 1 });
  const r = applyAction(level, state, { kind: 'release', crane: 'A' });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'RELEASE_OVERLAP');
});

test('吊运中把箱子降到低于地面承托面会被 TERRAIN_BLOCK 拒绝', () => {
  const session = new GameSession(LEVEL_1);
  dispatchAll(session, L1_SOLUTION.slice(0, 9)); // relay 在 z=0、A lift=1、位于地面行
  const lower = session.dispatch({ kind: 'lower', crane: 'A' }); // 想把 z 降到 -1（地面行）
  assert.equal(lower.ok, false);
  assert.equal(lower.code, 'TERRAIN_BLOCK');
  assert.equal(session.state.boxes.relay!.z, 0);
  assert.equal(session.state.steps, 9);
});

// ---------- 双机大件 ----------

test('L2：仅一端挂钩时单机移动/升降被 HEAVY_NEEDS_PAIR 拒绝；脱钩可恢复', () => {
  const session = new GameSession(LEVEL_2);
  assert.ok(session.dispatch({ kind: 'lower', crane: 'A' }).ok); // lift 2→1
  const grabA = session.dispatch({ kind: 'grab', crane: 'A' });
  assert.ok(grabA.ok, grabA.reason);
  assert.equal(session.state.boxes.beam!.status, 'grounded'); // 单端挂钩仍由承托面支撑

  for (const action of [
    { kind: 'move', crane: 'A', dx: 1 },
    { kind: 'raise', crane: 'A' },
    { kind: 'lower', crane: 'A' },
  ] as Action[]) {
    const r = session.dispatch(action);
    assert.equal(r.ok, false, JSON.stringify(action));
    assert.equal(r.code, 'HEAVY_NEEDS_PAIR');
  }
  assert.equal(session.state.steps, 2, '三次失败均不耗步（此前只有降钩、挂钩 2 次成功）');

  // release 在单端状态下是脱钩
  const detach = session.dispatch({ kind: 'release', crane: 'A' });
  assert.ok(detach.ok, detach.reason);
  assert.equal(session.state.cranes.A.grip, null);
  assert.equal(session.state.steps, 3);
});

test('L2：双机耦合后所有单机指令被 HEAVY_SOLO_COMMAND 拒绝且状态/步数不变', () => {
  const session = new GameSession(LEVEL_2);
  dispatchAll(session, L2_SOLUTION.slice(0, 4)); // 双端挂钩完成耦合
  assert.equal(session.state.boxes.beam!.status, 'coupled');
  assert.equal(session.state.steps, 4);

  const soloActions: Action[] = [
    { kind: 'move', crane: 'A', dx: 1 },
    { kind: 'move', crane: 'B', dx: -1 },
    { kind: 'raise', crane: 'A' },
    { kind: 'lower', crane: 'B' },
    { kind: 'release', crane: 'A' },
    { kind: 'release', crane: 'B' },
  ];
  for (const action of soloActions) {
    const snapshot = structuredClone(session.state);
    const r = session.dispatch(action);
    assert.equal(r.ok, false, `${JSON.stringify(action)} 应被拒绝`);
    assert.equal(r.code, 'HEAVY_SOLO_COMMAND', `${JSON.stringify(action)} code=${r.code}`);
    assert.deepEqual(session.state, snapshot, '失败后状态必须与之前完全一致');
  }
  assert.equal(session.state.steps, 4, '失败指令不消耗步数');
  assert.equal(session.log.length, 4);

  // 同步升 + 同步移动合法
  assert.ok(session.dispatch({ kind: 'syncRaise' }).ok);
  const move = session.dispatch({ kind: 'syncMove', dx: 1 });
  assert.ok(move.ok, move.reason);
  assert.equal(session.state.cranes.A.x, 4);
  assert.equal(session.state.cranes.B.x, 4);
  assert.equal(session.state.boxes.beam!.x, 4);
});

test('没有耦合大件时同步指令返回 NOT_COUPLED', () => {
  const session = new GameSession(LEVEL_2);
  for (const action of [
    { kind: 'syncMove', dx: 1 },
    { kind: 'syncRaise' },
    { kind: 'syncLower' },
    { kind: 'syncRelease' },
  ] as Action[]) {
    const r = session.dispatch(action);
    assert.equal(r.ok, false);
    assert.equal(r.code, 'NOT_COUPLED');
  }
  assert.equal(session.state.steps, 0);
});

// ---------- 交接 ----------

test('交接必须同列对位在工位、双方等高且接收方空钩', () => {
  const session = new GameSession(LEVEL_1);
  // 初始 A 空钩、B 在 x=10：直接交接失败（A 无箱）
  assert.equal(session.dispatch({ kind: 'handover', from: 'A', to: 'B' }).code, 'CRANE_EMPTY');

  // 走到内置方案第 18 步：A 持 relay 在 x=6(lift=2)，B 到 x=6(lift=2)
  dispatchAll(session, L1_SOLUTION.slice(0, 18));
  assert.equal(session.state.cranes.A.x, 6);
  assert.equal(session.state.cranes.B.x, 6);
  const ho = session.dispatch({ kind: 'handover', from: 'A', to: 'B' });
  assert.ok(ho.ok, ho.reason);
  assert.equal(session.state.cranes.A.grip, null);
  assert.equal(session.state.cranes.B.grip?.boxId, 'relay');
  assert.equal(session.state.boxes.relay!.y, LEVEL_1.railB, '交接后箱子换到 2 号轨行');
});

test('交接高度不一致被 HANDOVER_HEIGHT_MISMATCH 拒绝', () => {
  const level: LevelDef = {
    ...LEVEL_1,
    id: 't-ho-height',
  };
  const state = createInitialState(level);
  // 直接构造对位交接状态：A 持 relay 在工位 x=6、lift=2；B 在 x=6 但 lift=1
  state.cranes.A.x = 6;
  state.cranes.A.lift = 2;
  state.cranes.A.grip = { boxId: 'relay', kind: 'solo', offsetX: 0, offsetY: 0 };
  state.boxes.relay = { id: 'relay', x: 6, y: LEVEL_1.railA, z: 1, status: 'carried' };
  state.cranes.B.x = 6;
  state.cranes.B.lift = 1;
  const r = applyAction(level, state, { kind: 'handover', from: 'A', to: 'B' });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'HANDOVER_HEIGHT_MISMATCH');
});

// ---------- 失败不耗步 / 预览纯度 / 撤销 ----------

test('一批非法指令全部失败后步数与日志仍为初始值', () => {
  const session = new GameSession(LEVEL_1);
  const bad: Action[] = [
    { kind: 'handover', from: 'A', to: 'B' },
    { kind: 'grab', crane: 'A' }, // 高度不符
    { kind: 'release', crane: 'B' }, // 空钩
    { kind: 'syncMove', dx: 1 }, // 无耦合
    { kind: 'move', crane: 'A', dx: -1 }, // A 在 x=1，左移到 0 其实合法！替换为越界场景见下
  ];
  // 最后一条改为把 A 移到边界后再越界
  for (const a of bad.slice(0, 4)) {
    const r = session.dispatch(a);
    assert.equal(r.ok, false, JSON.stringify(a));
  }
  for (let i = 0; i < 1; i += 1) assert.ok(session.dispatch({ kind: 'move', crane: 'A', dx: -1 }).ok); // x1→0
  const edge = session.dispatch({ kind: 'move', crane: 'A', dx: -1 }); // x0→-1
  assert.equal(edge.code, 'OUT_OF_BOUNDS');
  assert.equal(session.state.steps, 1, '只有那条成功移动计入步数');
  assert.equal(session.log.length, 1);
  assert.equal(session.undoDepth, 1);
});

test('previewAction 是纯试算：不修改输入，成功结果给出新状态与步数', () => {
  const state = createInitialState(LEVEL_1);
  const snap = structuredClone(state);
  const action = L1_SOLUTION[0]!;
  const r = previewAction(LEVEL_1, state, action);
  assert.ok(r.ok);
  assert.deepEqual(state, snap);
  assert.equal(state.steps, 0);
  assert.equal(r.state!.steps, 1);
  assert.equal(r.state!.cranes.A.lift, 1);
  // 预览与执行同一入口，结果一致
  const executed = applyAction(LEVEL_1, createInitialState(LEVEL_1), action);
  assert.deepEqual(r.state, executed.state);
});

test('GameSession 撤销逐回滚状态与日志，空历史返回 false', () => {
  const session = new GameSession(LEVEL_1);
  assert.equal(session.undo(), false);
  session.dispatch(L1_SOLUTION[0]!); // A lower 2→1
  session.dispatch(L1_SOLUTION[1]!); // grab pebble
  assert.equal(session.state.steps, 2);
  assert.equal(session.state.cranes.A.grip?.boxId, 'pebble');
  assert.ok(session.canUndo);

  assert.equal(session.undo(), true);
  assert.equal(session.state.steps, 1);
  assert.equal(session.state.cranes.A.grip, null);
  assert.equal(session.log.length, 1);

  assert.equal(session.undo(), true);
  assert.equal(session.state.steps, 0);
  assert.equal(session.state.cranes.A.lift, 2);
  assert.equal(session.log.length, 0);
  assert.equal(session.undo(), false);

  session.dispatch(L1_SOLUTION[0]!);
  session.reset();
  assert.equal(session.state.steps, 0);
  assert.equal(session.log.length, 0);
  assert.equal(session.canUndo, false);
});

test('通关后状态为 won 且 checkWin 对两关内置方案成立', () => {
  const s1 = new GameSession(LEVEL_1);
  dispatchAll(s1, L1_SOLUTION);
  assert.equal(s1.state.status, 'won');
  assert.equal(s1.state.steps, L1_SOLUTION.length);
  const s2 = new GameSession(LEVEL_2);
  dispatchAll(s2, L2_SOLUTION);
  assert.equal(s2.state.status, 'won');
  assert.equal(s2.state.steps, L2_SOLUTION.length);
});
