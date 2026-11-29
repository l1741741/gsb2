import test from 'node:test';
import assert from 'node:assert/strict';
import {
  applyMove,
  applyRewire,
  createGame,
  exportReplay,
  parseReplay,
  replayActions,
  replayGame,
  undo,
  canUndo,
} from '../src/engine.js';
import { DEVICE, ILLEGAL_REASON, IllegalActionError, SOURCE, edgeKey } from '../src/model.js';
import { LEVEL_1, LEVEL_2, LEVEL_3 } from '../src/levels.js';
import { BUILTIN_REPLAYS } from '../src/replays.js';

const E = (ax, ay, bx, by) => edgeKey({ x: ax, y: ay }, { x: bx, y: by });
const M = (state, squad, x, y) => applyMove(state, squad, { x, y });
const R = (state, squad, ax, ay, bx, by) => applyRewire(state, squad, { x: ax, y: ay }, { x: bx, y: by });

function expectIllegal(fn, reason) {
  assert.throws(fn, (error) => {
    assert.ok(error instanceof IllegalActionError);
    if (reason) assert.equal(error.reason, reason);
    return true;
  });
}

// 3x3 空旷方形关卡，小队起点不与任何设备/墙体冲突。
function makeMini(overrides = {}) {
  return {
    id: 'mini',
    name: 'mini',
    tiles: [
      '...',
      '...',
      '...',
    ],
    sources: [{ id: 'bat', kind: SOURCE.BATTERY, x: 0, y: 0, charge: 10 }],
    devices: [{ id: 'cp', kind: DEVICE.CHECKPOINT, x: 2, y: 0, load: 1 }],
    squads: [{ id: 'a', x: 0, y: 2 }, { id: 'b', x: 2, y: 1 }],
    wires: [],
    fixedWires: [],
    ...overrides,
  };
}

// ---- 基础动作与“非法不耗回合” ----------------------------------------------

test('非法移动（墙体、远距离、积水、同格）不消耗回合且不改变状态', () => {
  const level = {
    ...makeMini(),
    tiles: ['...', '.#.', '.~.'],
  };
  const state = createGame(level);
  const before = state.turn;
  // 小队 a 在 (0,2)：(1,2) 积水、(1,1) 墙且被小队 b 相邻、(2,0) 远距离。
  expectIllegal(() => M(state, 'a', 1, 2), ILLEGAL_REASON.WATER);
  expectIllegal(() => M(state, 'a', 1, 1), ILLEGAL_REASON.BLOCKED);
  expectIllegal(() => M(state, 'a', 2, 0), ILLEGAL_REASON.TOO_FAR);
  // 小队 b 在 (2,2)，(1,1) 是墙。
  expectIllegal(() => M(state, 'b', 1, 1), ILLEGAL_REASON.BLOCKED);
  assert.equal(state.turn, before);
  assert.deepEqual([state.squads[0].x, state.squads[0].y], [0, 2]);
});

test('小队可以站到电源或设备格，合法移动只耗一个回合', () => {
  const state = createGame(makeMini());
  M(state, 'a', 0, 1);
  M(state, 'a', 0, 0); // 电池格
  assert.equal(state.turn, 2);
  assert.deepEqual([state.squads[0].x, state.squads[0].y], [0, 0]);
});

test('改接远端、穿墙、经过积水的线段都被拒绝且不耗回合', () => {
  const level = { ...makeMini(), tiles: ['...', '.#.', '.~.'] };
  const state = createGame(level);
  // 小队 a 在 (0,2)。远端边 (2,0)-(2,1)。
  expectIllegal(() => R(state, 'a', 2, 0, 2, 1), ILLEGAL_REASON.TOO_FAR);
  // 经过积水 (1,2) 的边 (0,2)-(1,2)。
  expectIllegal(() => R(state, 'a', 0, 2, 1, 2), ILLEGAL_REASON.EDGE_WATER);
  // 走到 (0,1) 后尝试穿墙边 (0,1)-(1,1)。
  M(state, 'a', 0, 1);
  expectIllegal(() => R(state, 'a', 0, 1, 1, 1), ILLEGAL_REASON.EDGE_WALL);
  assert.equal(state.turn, 1);
});

test('固定线缆不能拆除', () => {
  const level = makeMini({ fixedWires: [E(0, 0, 1, 0)] });
  const state = createGame(level);
  M(state, 'a', 0, 1);
  M(state, 'a', 0, 0);
  expectIllegal(() => R(state, 'a', 0, 0, 1, 0), ILLEGAL_REASON.EDGE_FIXED);
});

// ---- 通电、孤立环路 ---------------------------------------------------------

test('线缆只有连通到存活电源才通电；不含电源的闭合环路不通电（成环不生电）', () => {
  const level = makeMini({
    wires: [E(1, 2, 2, 2), E(2, 2, 2, 1), E(2, 1, 1, 1), E(1, 1, 1, 2)],
  });
  const state = createGame(level);
  const ring = state.report.components.find((c) => c.cells.length === 4);
  assert.ok(ring);
  assert.equal(ring.energized, false);
  const battery = state.report.components.find((c) => c.cells.includes('0,0'));
  assert.equal(battery.energized, true);
});

test('把孤立环路接入电源后立即通电', () => {
  const level = makeMini({
    wires: [E(1, 2, 2, 2), E(2, 2, 2, 1), E(2, 1, 1, 1), E(1, 1, 1, 2)],
  });
  const state = createGame(level);
  M(state, 'a', 0, 1);
  M(state, 'a', 0, 0);
  R(state, 'a', 0, 0, 1, 0);
  M(state, 'a', 1, 0);
  R(state, 'a', 1, 0, 1, 1);
  const merged = state.report.components.find((c) => c.cells.includes('0,0') && c.cells.includes('1,1'));
  assert.ok(merged);
  assert.equal(merged.energized, true);
});

// ---- 电池耗尽与负载结算 -----------------------------------------------------

test('电池按工作负载逐回合消耗，耗尽当回合设备仍工作，同时判负；撤销可恢复供电', () => {
  // 检查点不接线，用一个常通照明制造持续耗电，避免提前获胜。
  const level = makeMini({
    sources: [{ id: 'bat', kind: SOURCE.BATTERY, x: 0, y: 0, charge: 7 }],
    devices: [
      { id: 'cp', kind: DEVICE.CHECKPOINT, x: 1, y: 1, load: 1 },
      { id: 'lamp', kind: DEVICE.LIGHT, x: 2, y: 0, load: 1 },
    ],
    wires: [E(0, 0, 1, 0), E(1, 0, 2, 0)],
  });
  const state = createGame(level);
  // 初始回合不扣电。小队 a 沿左列 (0,1)<->(0,2) 往返。
  // 前 6 个动作各扣 1，余 1，仍 running 且照明工作。
  for (let i = 0; i < 6; i += 1) M(state, 'a', 0, i % 2 === 0 ? 1 : 2);
  assert.equal(state.charges.get('bat'), 1);
  assert.equal(state.status, 'running');
  assert.equal(state.report.devices.find((d) => d.id === 'lamp').working, true);
  // 第 7 个动作把电量扣到 0：本次结算里照明仍工作（电是本回合花掉的），
  // 但因已无任何存活电源，状态同时翻为 lost。
  M(state, 'a', 0, 1);
  assert.equal(state.charges.get('bat'), 0);
  assert.equal(state.report.devices.find((d) => d.id === 'lamp').working, true);
  assert.equal(state.status, 'lost');
  assert.ok(state.report.events.some((e) => e.type === 'exhausted'));
  // 此后拒绝新动作；用撤销回到有电状态，证明设备可恢复供电。
  undo(state);
  assert.equal(state.status, 'running');
  assert.ok(state.charges.get('bat') > 0);
});

test('断开非必要负载后，该分量每回合耗电量随之下降', () => {
  const level = makeMini({
    devices: [
      { id: 'cp', kind: DEVICE.CHECKPOINT, x: 2, y: 0, load: 1 }, // 不接线，不会提前获胜
      { id: 'lamp', kind: DEVICE.LIGHT, x: 1, y: 2, load: 3 },
    ],
    wires: [E(0, 0, 1, 0), E(1, 0, 1, 1), E(1, 1, 1, 2)],
  });
  const state = createGame(level);
  // 初始回合不扣电。第一个动作后照明负载 3 生效，扣 3。
  M(state, 'a', 0, 1);
  assert.equal(10 - state.charges.get('bat'), 3);
  // 走到照明进线端点（这一回合照明仍接通，再扣 3）。
  M(state, 'a', 1, 1);
  const beforeCut = state.charges.get('bat');
  assert.equal(10 - beforeCut, 6);
  // 拆除 (1,1)-(1,2)：拆除动作的本次结算里照明已不在工作负载内，不再扣电。
  R(state, 'a', 1, 1, 1, 2);
  assert.equal(state.charges.get('bat'), beforeCut);
  // 后续动作同样不再为照明扣电。
  M(state, 'a', 1, 0);
  assert.equal(state.charges.get('bat'), beforeCut);
});

test('同一分量多块电池按当前电量比例分摊负载', () => {
  const level = makeMini({
    sources: [
      { id: 'bat1', kind: SOURCE.BATTERY, x: 0, y: 0, charge: 8 },
      { id: 'bat2', kind: SOURCE.BATTERY, x: 1, y: 0, charge: 2 },
    ],
    wires: [E(0, 0, 1, 0), E(1, 0, 2, 0)],
  });
  const state = createGame(level);
  M(state, 'a', 0, 1); // 一次结算，分量负载 = 检查点 1
  const d1 = 8 - state.charges.get('bat1');
  const d2 = 2 - state.charges.get('bat2');
  assert.equal(Math.round(d1 * 100) / 100, 0.8); // 8:2 分摊
  assert.equal(Math.round(d2 * 100) / 100, 0.2);
});

test('负载超过总电量时电池本回合耗尽，但设备本回合仍工作（brownout）', () => {
  const level = makeMini({
    sources: [{ id: 'bat', kind: SOURCE.BATTERY, x: 0, y: 0, charge: 1 }],
    devices: [{ id: 'cp', kind: DEVICE.CHECKPOINT, x: 2, y: 0, load: 5 }],
    wires: [E(0, 0, 1, 0), E(1, 0, 2, 0)],
  });
  const state = createGame(level);
  M(state, 'a', 0, 1);
  assert.equal(state.charges.get('bat'), 0);
  assert.equal(state.report.devices.find((d) => d.id === 'cp').working, true);
  assert.ok(state.report.events.some((e) => e.type === 'brownout'));
});

// ---- 依赖与同回合一致结算 ---------------------------------------------------

test('泵→中继→检查点依赖链在同一次结算内连锁成立，泵同时排干积水', () => {
  const level = makeMini({
    devices: [
      { id: 'pump', kind: DEVICE.PUMP, x: 1, y: 2, load: 1, drains: { x: 2, y: 2 } },
      { id: 'relay', kind: DEVICE.RELAY, x: 2, y: 1, load: 1, requires: 'pump' },
      { id: 'cp', kind: DEVICE.CHECKPOINT, x: 2, y: 0, load: 1, requires: 'relay' },
    ],
    tiles: ['...', '...', '..~'],
    squads: [{ id: 'a', x: 0, y: 1 }, { id: 'b', x: 1, y: 0 }],
    wires: [
      E(0, 0, 1, 0), E(1, 0, 2, 0),
      E(1, 0, 1, 1), E(1, 1, 2, 1), E(1, 1, 1, 2),
    ],
  });
  const state = createGame(level);
  assert.equal(state.report.devices.find((d) => d.id === 'pump').working, true);
  assert.equal(state.report.devices.find((d) => d.id === 'relay').working, true);
  assert.equal(state.report.devices.find((d) => d.id === 'cp').working, true);
  assert.equal(state.report.checkpoints.lit, 1);
  // 初始结算只确定状态、不产生地形变化；做一个动作后泵在当回合排干积水。
  assert.equal(state.tiles[2][2], '~');
  M(state, 'a', 0, 2);
  assert.equal(state.tiles[2][2], 'floor');
});

test('前置设备断电时中继即使通电也不工作，检查点不计完成', () => {
  // 场景 A：泵未接电源，开局即依赖断裂，检查点通电但不工作。
  const broken = makeMini({
    sources: [
      { id: 'gen', kind: SOURCE.GENERATOR, x: 0, y: 2 },
      { id: 'bat', kind: SOURCE.BATTERY, x: 0, y: 0, charge: 8 },
    ],
    devices: [
      { id: 'pump', kind: DEVICE.PUMP, x: 1, y: 2, load: 1, drains: { x: 2, y: 2 } },
      { id: 'relay', kind: DEVICE.RELAY, x: 2, y: 1, load: 1, requires: 'pump' },
      { id: 'cp', kind: DEVICE.CHECKPOINT, x: 2, y: 0, load: 1, requires: 'relay' },
    ],
    tiles: ['...', '...', '..~'],
    squads: [{ id: 'a', x: 1, y: 1 }, { id: 'b', x: 1, y: 0 }],
    wires: [
      E(0, 0, 1, 0), E(1, 0, 2, 0), E(1, 0, 1, 1), E(1, 1, 2, 1),
    ],
  });
  const stateA = createGame(broken);
  assert.equal(stateA.report.devices.find((d) => d.id === 'pump').working, false);
  const cpA = stateA.report.devices.find((d) => d.id === 'cp');
  assert.equal(cpA.energized, true);
  assert.equal(cpA.working, false);
  assert.equal(stateA.report.checkpoints.lit, 0);

  // 场景 B：在场景 A 基础上接通发电机到泵，依赖链在同次结算内连锁成立。
  const stateB = createGame(broken);
  M(stateB, 'a', 0, 1);
  M(stateB, 'a', 0, 2);
  R(stateB, 'a', 0, 2, 1, 2);
  assert.equal(stateB.report.devices.find((d) => d.id === 'pump').working, true);
  assert.equal(stateB.report.devices.find((d) => d.id === 'relay').working, true);
  assert.equal(stateB.report.devices.find((d) => d.id === 'cp').working, true);
});

test('水泵工作当回合排干积水，之后该格可通行可布线', () => {
  const level = makeMini({
    devices: [
      { id: 'cp', kind: DEVICE.CHECKPOINT, x: 2, y: 2, load: 1 },
      { id: 'pump', kind: DEVICE.PUMP, x: 0, y: 1, load: 1, drains: { x: 1, y: 1 } },
    ],
    tiles: ['...', '.~.', '...'],
  });
  const state = createGame(level);
  M(state, 'a', 0, 1); // 走到积水相邻格
  expectIllegal(() => M(state, 'a', 1, 1), ILLEGAL_REASON.WATER);
  M(state, 'a', 0, 0);
  R(state, 'a', 0, 0, 0, 1); // 接通水泵
  assert.equal(state.tiles[1][1], 'floor');
  M(state, 'a', 0, 1);
  M(state, 'a', 1, 1); // 排干后可以进入
  assert.deepEqual([state.squads[0].x, state.squads[0].y], [1, 1]);
});

// ---- 撤销 -------------------------------------------------------------------

test('撤销恢复到动作前状态，包括电量、线缆与回合数', () => {
  const level = makeMini({ wires: [E(0, 0, 1, 0), E(1, 0, 2, 0)] });
  const state = createGame(level);
  const initialCharge = state.charges.get('bat');
  M(state, 'a', 0, 1);
  assert.notEqual(state.charges.get('bat'), initialCharge);
  assert.equal(canUndo(state), true);
  undo(state);
  assert.equal(state.turn, 0);
  assert.equal(state.charges.get('bat'), initialCharge);
  assert.deepEqual([state.squads[0].x, state.squads[0].y], [0, 2]);
});

test('连续撤销可回到开局，空历史时撤销无副作用', () => {
  const state = createGame(makeMini());
  M(state, 'a', 0, 1);
  M(state, 'a', 0, 0);
  assert.equal(state.turn, 2);
  undo(state);
  undo(state);
  assert.equal(state.turn, 0);
  const report = undo(state);
  assert.equal(report, state.report);
});

// ---- 回放 -------------------------------------------------------------------

test('回放导出后可无损重建对局；非法回放带步骤号报错', () => {
  const state = createGame(LEVEL_2);
  M(state, 'alpha', 0, 0);
  R(state, 'alpha', 0, 0, 1, 0);
  M(state, 'alpha', 0, 1);
  const replay = parseReplay(exportReplay(state, { title: 't' }));
  assert.equal(replay.levelId, LEVEL_2.id);
  const rebuilt = replayGame(replay);
  assert.equal(rebuilt.turn, state.turn);
  assert.equal([...rebuilt.wires].sort().join(','), [...state.wires].sort().join(','));
  assert.equal(rebuilt.charges.get('bat-a'), state.charges.get('bat-a'));

  replay.actions[0] = { type: 'move', squad: 'alpha', x: 5, y: 5 };
  assert.throws(() => replayGame(replay), /第 1 步/);
});

test('损坏的回放 JSON 与错误格式被拒绝', () => {
  assert.throws(() => parseReplay('{not json'), /合法 JSON/);
  assert.throws(() => parseReplay(JSON.stringify({ format: 'other', version: 1 })), /格式或版本/);
});

// ---- 三张原创关卡端到端 -----------------------------------------------------

test('关卡 1：接上检查点即获胜，固定线缆始终保留', () => {
  const state = createGame(LEVEL_1);
  const fixedCount = state.fixedWires.size;
  R(state, 'bravo', 5, 2, 5, 3);
  R(state, 'bravo', 5, 2, 5, 1);
  assert.equal(state.status, 'won');
  assert.equal(state.fixedWires.size, fixedCount);
});

test('关卡 2：卸载照明可在电量内获胜；不卸载则耗尽失败；孤立环从不通电', () => {
  // 不卸载：让照明一直挂在电池上，bravo 在 (4,4)/(5,4) 之间待命直到耗尽。
  const wasteful = createGame(LEVEL_2);
  let guard = 0;
  while (wasteful.status === 'running' && guard < 40) {
    M(wasteful, 'bravo', guard % 2 === 0 ? 5 : 4, 4);
    guard += 1;
  }
  assert.equal(wasteful.status, 'lost');

  // 卸载并送电（手工验证过的序列）。
  const good = createGame(LEVEL_2);
  M(good, 'alpha', 0, 0);
  R(good, 'alpha', 0, 0, 1, 0);
  M(good, 'alpha', 0, 1);
  R(good, 'alpha', 0, 0, 0, 1);
  M(good, 'alpha', 0, 2);
  R(good, 'alpha', 0, 1, 0, 2);
  M(good, 'alpha', 0, 3);
  R(good, 'alpha', 0, 2, 0, 3);
  R(good, 'alpha', 0, 3, 1, 3);
  M(good, 'alpha', 1, 3);
  R(good, 'alpha', 1, 3, 2, 3);
  M(good, 'alpha', 2, 3);
  R(good, 'alpha', 2, 3, 3, 3);
  M(good, 'alpha', 3, 3);
  R(good, 'alpha', 3, 3, 4, 3);
  assert.equal(good.status, 'won');

  const ring = ['4,0', '5,0', '5,1', '4,1'];
  const comp = good.report.components.find((c) => ring.every((k) => c.cells.includes(k)));
  assert.equal(comp.energized, false);
});

test('关卡 3：启泵后依赖链同回合连锁，双检查点点亮获胜', () => {
  const g = createGame(LEVEL_3);
  M(g, 'alpha', 2, 0);
  R(g, 'alpha', 2, 0, 2, 1);
  R(g, 'alpha', 2, 0, 3, 0);
  M(g, 'alpha', 3, 0);
  R(g, 'alpha', 3, 0, 4, 0);
  M(g, 'alpha', 4, 0);
  R(g, 'alpha', 4, 0, 4, 1);
  M(g, 'alpha', 4, 1);
  R(g, 'alpha', 4, 1, 5, 1);
  M(g, 'alpha', 5, 1);
  R(g, 'alpha', 5, 1, 6, 1);

  R(g, 'bravo', 1, 6, 2, 6);
  M(g, 'bravo', 2, 6);
  R(g, 'bravo', 2, 6, 3, 6);
  M(g, 'bravo', 3, 6);
  R(g, 'bravo', 3, 6, 4, 6);
  M(g, 'bravo', 4, 6);
  R(g, 'bravo', 4, 6, 4, 5);
  M(g, 'bravo', 4, 5);
  R(g, 'bravo', 4, 5, 4, 4);
  M(g, 'bravo', 4, 4);
  M(g, 'bravo', 4, 5);
  M(g, 'bravo', 4, 6);
  R(g, 'bravo', 4, 6, 5, 6);
  M(g, 'bravo', 5, 6);
  R(g, 'bravo', 5, 6, 6, 6);
  M(g, 'bravo', 4, 6); // 接线不移动，从 (5,6) 退回
  M(g, 'bravo', 4, 5);
  M(g, 'bravo', 4, 4);
  R(g, 'bravo', 4, 4, 3, 4);
  assert.equal(g.status, 'won');
  assert.equal(g.tiles[5][3], 'floor');
});

test('游戏结束后拒绝新动作，必须撤销或重开', () => {
  const state = createGame(LEVEL_1);
  R(state, 'bravo', 5, 2, 5, 3);
  R(state, 'bravo', 5, 2, 5, 1);
  assert.equal(state.status, 'won');
  expectIllegal(() => M(state, 'alpha', 2, 2), ILLEGAL_REASON.GAME_OVER);
});

test('三张关卡的内置通关回放都能完整重放并获胜', () => {
  for (const [levelId, actions] of Object.entries(BUILTIN_REPLAYS)) {
    const level = [LEVEL_1, LEVEL_2, LEVEL_3].find((entry) => entry.id === levelId);
    assert.ok(level, `内置回放引用了未知关卡 ${levelId}`);
    const rebuilt = replayActions(level, actions);
    assert.equal(rebuilt.status, 'won', `关卡 ${levelId} 的内置回放应以获胜结束`);
    assert.equal(rebuilt.turn, actions.length);
    assert.equal(rebuilt.actionLog.length, actions.length);
  }
});
