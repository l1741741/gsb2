import test from 'node:test';
import assert from 'node:assert/strict';
import {
  TOP,
  BOTTOM,
  parseLevel,
  createInitialState,
  planAction,
  doorIsOpen,
  platePressed,
  wallAt,
  isWon,
  stateFingerprint,
  LevelFormatError,
} from '../src/engine.js';

// 用标签序列驱动纯规划器：'swap' 表示交换，其余为方向。
function runLabels(def, labels) {
  const level = parseLevel(def);
  let state = createInitialState(level);
  const results = [];
  for (const label of labels) {
    const action = label === 'swap' ? { type: 'swap' } : { type: 'move', dir: label };
    const result = planAction(level, state, action);
    results.push(result);
    if (result.ok) state = result.state;
  }
  return { level, state, results };
}

function step(def, state, label) {
  const level = parseLevel(def);
  const action = label === 'swap' ? { type: 'swap' } : { type: 'move', dir: label };
  return planAction(level, state, action);
}

// --- 测试用微型关卡 ---------------------------------------------------------

// 交换成功：窗口内角色 + 两个箱子整体换层，坐标与相互位置不变。
const SHAPE_LEVEL = {
  name: 'shape',
  id: 'shape',
  windows: [{ x: 1, y: 1, w: 3, h: 2 }],
  layers: [
    ['#####', '#SBX#', '#PB.#', '#####'],
    ['#####', '#...#', '#...#', '#####'],
  ],
};

// 交换冲突：窗口内箱子换层后落点是下层墙。
const BOX_WALL_LEVEL = {
  name: 'box-wall',
  id: 'box-wall',
  windows: [{ x: 1, y: 1, w: 2, h: 2 }],
  layers: [
    ['#####', '#BX.#', '#SP.#', '#####'],
    ['#####', '##..#', '#...#', '#####'],
  ],
};

// 交换冲突：角色自己换层后落点是下层墙。
const PLAYER_WALL_LEVEL = {
  name: 'player-wall',
  id: 'player-wall',
  windows: [{ x: 1, y: 1, w: 2, h: 2 }],
  layers: [
    ['#####', '#SX.#', '#P..#', '#####'],
    ['#####', '##..#', '#...#', '#####'],
  ],
};

// 交换冲突：角色换层后落进关闭的下层门（机关在同层但未被压住）。
const DOOR_CONFLICT_LEVEL = {
  name: 'door-conflict',
  id: 'door-conflict',
  windows: [{ x: 1, y: 1, w: 2, h: 2 }],
  layers: [
    ['#####', '#SX.#', '#P..#', '#####'],
    ['#####', '#A..#', '#a..#', '#####'],
  ],
};

// 跨层门：机关 a 在下层 (3,1)，门 A 在表层 (3,1)，出口 X 在表层 (4,1)。
// 右下角放一个 1x1 窗口的交换格，仅为满足关卡结构校验。
const CROSS_DOOR_LEVEL = {
  name: 'cross-door',
  id: 'cross-door',
  windows: [{ x: 3, y: 2, w: 1, h: 1 }],
  layers: [
    ['######', '#P.AX#', '#....#', '######'],
    ['######', '#.Ba.#', '#..S.#', '######'],
  ],
};

// 角色与箱子都在下层，箱子可被推上同层机关，打开表层的门。
const PUSH_PLATE_LEVEL = {
  name: 'push-plate',
  id: 'push-plate',
  windows: [{ x: 3, y: 2, w: 1, h: 1 }],
  layers: [
    ['######', '#..AX#', '#....#', '######'],
    ['######', '#PBa.#', '#..S.#', '######'],
  ],
};

// --- 解析与校验 -------------------------------------------------------------

test('解析关卡：两层等大、窗口与交换格绑定、门与机关配对', () => {
  const level = parseLevel(SHAPE_LEVEL);
  assert.equal(level.width, 5);
  assert.equal(level.height, 4);
  assert.equal(level.playerStart.layer, TOP);
  assert.equal(level.boxStarts.length, 2);
  assert.equal(level.stations[0].windowId, 0);
});

test('关卡定义非法时抛出 LevelFormatError', () => {
  assert.throws(() => parseLevel({ layers: [['###']], windows: [{ x: 0, y: 0, w: 1, h: 1 }] }), /恰好包含两层/);
  assert.throws(
    () => parseLevel({ layers: [['###', '##'], ['###', '###']], windows: [{ x: 0, y: 0, w: 1, h: 1 }] }),
    /长度/,
  );
  assert.throws(
    () => parseLevel({
      layers: [['#####', '#S..#', '#####'], ['#####', '.....', '#####']],
      windows: [{ x: 4, y: 0, w: 3, h: 3 }],
    }),
    /超出地图边界/,
  );
  // S 不在任何窗口内
  assert.throws(
    () => parseLevel({
      layers: [['#####', '#PS.#', '#####'], ['#####', '..X..', '#####']],
      windows: [{ x: 0, y: 0, w: 1, h: 1 }],
    }),
    /恰好落在一个窗口/,
  );
  // 两个窗口同时盖住同一个 S（命中数为 2）
  assert.throws(
    () => parseLevel({
      layers: [['#####', '#PS.#', '#####'], ['#####', '..X..', '#####']],
      windows: [
        { x: 2, y: 1, w: 1, h: 1 },
        { x: 2, y: 1, w: 2, h: 1 },
      ],
    }),
    /恰好落在一个窗口/,
  );
  // 门没有配对机关（两层行数必须一致）
  assert.throws(
    () => parseLevel({
      layers: [
        ['######', '#P.AX#', '#..S.#', '######'],
        ['######', '#....#', '#....#', '######'],
      ],
      windows: [{ x: 3, y: 2, w: 1, h: 1 }],
    }),
    /缺少配对的压力机关/,
  );
  // 未知字符
  assert.throws(
    () => parseLevel({
      layers: [['#####', '#P?S#', '#####'], ['#####', '....#', '#####']],
      windows: [{ x: 3, y: 1, w: 1, h: 1 }],
    }),
    /未知地图字符/,
  );
  assert.ok(LevelFormatError.prototype instanceof Error);
});

// --- 层归属与移动 / 推箱 ------------------------------------------------------

test('角色与箱子每回合都有明确层归属，推箱后箱子留在原层', () => {
  const { state, results } = runLabels(PUSH_PLATE_LEVEL, ['right']);
  assert.equal(results[0].ok, true);
  assert.equal(state.player.layer, BOTTOM);
  assert.deepEqual({ ...state.boxes[0] }, { id: 'box-0', x: 3, y: 1, layer: BOTTOM });
  assert.equal(state.turn, 1);
});

test('墙与边界阻挡移动；失败动作不推进状态', () => {
  const level = parseLevel(PUSH_PLATE_LEVEL);
  const initial = createInitialState(level);
  const up = step(PUSH_PLATE_LEVEL, initial, 'up'); // (1,0) 是边界墙
  assert.equal(up.ok, false);
  assert.equal(up.reason, 'blocked-wall');
  assert.equal(stateFingerprint(initial), stateFingerprint(createInitialState(level)));

  const left = step(PUSH_PLATE_LEVEL, initial, 'left'); // (0,1) 边界墙
  assert.equal(left.ok, false);

  // 把箱子一路推到 (4,1) 后再推，箱子前方 (5,1) 是边界墙
  const { state } = runLabels(PUSH_PLATE_LEVEL, ['right', 'right']);
  assert.deepEqual({ x: state.boxes[0].x, y: state.boxes[0].y }, { x: 4, y: 1 });
  const third = step(PUSH_PLATE_LEVEL, state, 'right');
  assert.equal(third.ok, false);
  assert.equal(third.reason, 'box-blocked-wall');
});

test('推箱目标格有另一个箱子时整步失败（不能穿箱）', () => {
  const def = {
    id: 'two-box',
    windows: [{ x: 3, y: 2, w: 1, h: 1 }],
    layers: [
      ['#######', '#PBB.X#', '#..S..#', '#######'],
      ['#######', '#.....#', '#.....#', '#######'],
    ],
  };
  // 玩家 (1,1)，箱A(2,1)，箱B(3,1)，S(3,2) 配 1x1 窗口；X(5,1)
  const first = runLabels(def, ['right']); // 推 A 撞 B
  assert.equal(first.results[0].ok, false);
  assert.equal(first.results[0].reason, 'box-blocked-box');
  assert.deepEqual({ x: first.state.player.x, y: first.state.player.y }, { x: 1, y: 1 });
  assert.deepEqual(first.state.boxes.map((b) => [b.x, b.y]), [[2, 1], [3, 1]]);
});

test('出口必须在角色所在层才算到达', () => {
  // X 与交换格 S 同坐标但在下层：换到下层即落到出口
  const def = {
    id: 'exit-layer',
    windows: [{ x: 2, y: 2, w: 1, h: 1 }],
    layers: [
      ['#####', '#P..#', '#.S.#', '#####'],
      ['#####', '#...#', '#.X.#', '#####'],
    ],
  };
  const arrived = runLabels(def, ['down', 'right']); // P(1,1)->(1,2)->S(2,2) 表层
  assert.equal(arrived.results.every((r) => r.ok), true);
  assert.equal(isWon(def, arrived.state), false, '人在表层，出口在下层');
  const swapped = runLabels(def, ['down', 'right', 'swap']);
  assert.equal(swapped.results[2].ok, true);
  assert.equal(isWon(def, swapped.state), true);
  assert.equal(swapped.state.player.layer, BOTTOM);
  assert.deepEqual({ x: swapped.state.player.x, y: swapped.state.player.y }, { x: 2, y: 2 });
});

// --- 交换规则与原子性 --------------------------------------------------------

test('交换保持局部形状与层间坐标，墙体固定不动', () => {
  const level = parseLevel(SHAPE_LEVEL);
  const arrived = runLabels(SHAPE_LEVEL, ['up']); // 站上 S(1,1)
  assert.equal(arrived.results[0].ok, true);

  const before = stateFingerprint(arrived.state);
  const swapResult = planAction(level, arrived.state, { type: 'swap' });
  assert.equal(swapResult.ok, true);
  const next = swapResult.state;

  assert.deepEqual({ x: next.player.x, y: next.player.y, layer: next.player.layer },
    { x: 1, y: 1, layer: BOTTOM });
  assert.deepEqual({ x: next.boxes[0].x, y: next.boxes[0].y, layer: next.boxes[0].layer },
    { x: 2, y: 1, layer: BOTTOM });
  assert.deepEqual({ x: next.boxes[1].x, y: next.boxes[1].y, layer: next.boxes[1].layer },
    { x: 2, y: 2, layer: BOTTOM });
  // 局部形状：相对坐标完全保留
  assert.equal(next.boxes[0].x - next.player.x, 1);
  assert.equal(next.boxes[1].y - next.boxes[0].y, 1);
  assert.notEqual(stateFingerprint(next), before);
  assert.equal(next.turn, arrived.state.turn + 1);

  // 墙属于固定层，交换前后编译关卡的墙表不变
  for (let layer = TOP; layer <= BOTTOM; layer += 1) {
    for (let y = 0; y < level.height; y += 1) {
      for (let x = 0; x < level.width; x += 1) {
        assert.equal(wallAt(level, layer, x, y), level.walls[layer][y * level.width + x] === 1);
      }
    }
  }
});

test('不在交换格上不能交换，且状态不变', () => {
  const level = parseLevel(SHAPE_LEVEL);
  const state = createInitialState(level); // P 在 (1,2)，不是 S
  const before = stateFingerprint(state);
  const result = planAction(level, state, { type: 'swap' });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'no-station');
  assert.equal(stateFingerprint(state), before);
});

test('交换冲突：箱子换层撞墙时整个事务原子作废（多实体都不动）', () => {
  const arrived = runLabels(BOX_WALL_LEVEL, ['left']); // P 到 S(1,2)
  assert.equal(arrived.results[0].ok, true);
  const before = arrived.state;
  const beforeFp = stateFingerprint(before);

  const result = planAction(BOX_WALL_LEVEL, before, { type: 'swap' });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'swap-conflict');
  assert.ok(Array.isArray(result.conflicts) && result.conflicts.length >= 1);
  const boxConflict = result.conflicts.find((c) => c.id === 'box-0');
  assert.ok(boxConflict, '冲突列表应包含撞墙的箱子');
  assert.equal(boxConflict.reason, 'wall');
  assert.equal(boxConflict.layer, BOTTOM);
  assert.deepEqual({ x: boxConflict.x, y: boxConflict.y }, { x: 1, y: 1 });

  // 纯规划器不修改输入状态：角色、箱子层号坐标、回合全部原样
  assert.equal(stateFingerprint(before), beforeFp);
  assert.equal(before.player.layer, TOP);
  assert.deepEqual({ ...before.boxes[0] }, { id: 'box-0', x: 1, y: 1, layer: TOP });
  assert.equal(before.turn, 1);
});

test('交换冲突：角色换层撞墙时原子作废', () => {
  const arrived = runLabels(PLAYER_WALL_LEVEL, ['up']);
  const result = planAction(PLAYER_WALL_LEVEL, arrived.state, { type: 'swap' });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'swap-conflict');
  assert.equal(result.conflicts[0].id, 'player');
  assert.equal(result.conflicts[0].reason, 'wall');
  assert.equal(arrived.state.player.layer, TOP, '输入状态未被修改');
});

test('交换冲突：换层后落进关闭的门时原子作废', () => {
  const arrived = runLabels(DOOR_CONFLICT_LEVEL, ['up']);
  const result = planAction(DOOR_CONFLICT_LEVEL, arrived.state, { type: 'swap' });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'swap-conflict');
  const doorConflict = result.conflicts.find((c) => c.reason === 'door');
  assert.ok(doorConflict);
  assert.equal(doorConflict.doorId, 'a');
  assert.equal(arrived.state.player.layer, TOP);
});

test('交换事务中任一实体冲突时，窗口内其他实体也不得换层（无部分生效）', () => {
  // 窗口内有玩家和两个箱子；其中一个箱子的落点是墙。
  const def = {
    id: 'atomic-multi',
    windows: [{ x: 1, y: 1, w: 4, h: 2 }],
    layers: [
      // 表层：S(1,2) 玩家起点 P(2,2)；箱子 (1,1)、(3,1)；X(4,2)
      ['######', '#B.B.#', '#SP.X#', '######'],
      // 下层：(1,1) 是墙（A 换层必撞），其余可走
      ['######', '##...#', '#....#', '######'],
    ],
  };
  const arrived = runLabels(def, ['left']); // P(2,2)->S(1,2)
  assert.equal(arrived.results[0].ok, true);
  const snapshot = JSON.stringify(arrived.state);
  const result = planAction(def, arrived.state, { type: 'swap' });
  assert.equal(result.ok, false);
  assert.equal(JSON.stringify(arrived.state), snapshot, '失败后状态序列化完全一致');
  // 所有实体仍在表层原处
  assert.equal(arrived.state.player.layer, TOP);
  assert.deepEqual(arrived.state.boxes.map((b) => [b.id, b.x, b.y, b.layer]),
    [['box-0', 1, 1, TOP], ['box-1', 3, 1, TOP]]);
});

// --- 跨层门状态 -------------------------------------------------------------

test('门状态严格匹配两层实际占用：同坐标不同层不算压住机关', () => {
  const level = parseLevel(CROSS_DOOR_LEVEL);
  const door = level.doors[0];
  const plate = level.plates[0];
  assert.equal(door.layer, TOP);
  assert.equal(plate.layer, BOTTOM);

  const empty = createInitialState(level); // 下层已有箱子在 (2,1)，不在机关 (3,1)
  assert.equal(platePressed(level, empty, plate).pressed, false);
  assert.equal(doorIsOpen(level, empty, door), false);

  // 箱子在机关同坐标但位于表层 -> 不压下层机关，门仍关
  const wrongLayer = {
    ...empty,
    boxes: [{ id: 'box-0', x: plate.x, y: plate.y, layer: TOP }],
  };
  assert.equal(platePressed(level, wrongLayer, plate).pressed, false);
  assert.equal(doorIsOpen(level, wrongLayer, door), false);

  // 箱子在机关同坐标且同层（下层）-> 门开
  const rightLayer = {
    ...empty,
    boxes: [{ id: 'box-0', x: plate.x, y: plate.y, layer: BOTTOM }],
  };
  assert.equal(platePressed(level, rightLayer, plate).pressed, true);
  assert.equal(doorIsOpen(level, rightLayer, door), true);
});

test('关闭的门挡住移动；门开后可穿过并到达同层出口', () => {
  const closed = runLabels(CROSS_DOOR_LEVEL, ['right', 'right']);
  assert.equal(closed.results[1].ok, false); // (2,1)->(3,1) 撞关闭的 A
  assert.equal(closed.results[1].reason, 'blocked-door');
  assert.deepEqual({ x: closed.state.player.x, y: closed.state.player.y }, { x: 2, y: 1 });

  // 直接构造「下层箱子压住下层机关」的局面，表层门应开，玩家可一路到 X
  const level = parseLevel(CROSS_DOOR_LEVEL);
  const openState = {
    turn: 0,
    player: { x: 1, y: 1, layer: TOP },
    boxes: [{ id: 'box-0', x: 3, y: 1, layer: BOTTOM }],
  };
  assert.equal(doorIsOpen(level, openState, level.doors[0]), true);
  let state = openState;
  for (const label of ['right', 'right', 'right']) {
    const r = planAction(level, state, { type: 'move', dir: label });
    assert.equal(r.ok, true, `开门后第 ${label} 步应成功：${r.reason ?? ''}`);
    state = r.state;
  }
  assert.equal(isWon(level, state), true);
  assert.deepEqual({ x: state.player.x, y: state.player.y, layer: state.player.layer },
    { x: 4, y: 1, layer: TOP });
});

test('箱子推上同层机关开门、角色补压、离开后门关闭', () => {
  const { level, state, results } = runLabels(PUSH_PLATE_LEVEL, ['right', 'right', 'left']);
  // 第 1 步：箱子 (2,1)->(3,1) 机关；第 2 步：箱子 ->(4,1)，玩家站上机关；
  // 第 3 步：玩家离开机关到 (2,1)
  assert.ok(results.every((r) => r.ok), results.map((r) => r.reason).join(','));
  const door = level.doors[0];
  const plate = level.plates[0];

  const afterPush = runLabels(PUSH_PLATE_LEVEL, ['right']).state;
  assert.equal(platePressed(level, afterPush, plate).by, 'box-0');
  assert.equal(doorIsOpen(level, afterPush, door), true, '下层箱子压机关，表层门开');

  const afterPlayerTakesPlate = runLabels(PUSH_PLATE_LEVEL, ['right', 'right']).state;
  assert.equal(platePressed(level, afterPlayerTakesPlate, plate).by, 'player');
  assert.equal(doorIsOpen(level, afterPlayerTakesPlate, door), true);

  assert.equal(platePressed(level, state, plate).pressed, false);
  assert.equal(doorIsOpen(level, state, door), false, '占用解除后门立即关闭');
});

test('未知动作类型被拒绝', () => {
  const level = parseLevel(SHAPE_LEVEL);
  const state = createInitialState(level);
  assert.equal(planAction(level, state, { type: 'teleport' }).ok, false);
  assert.equal(planAction(level, state, { type: 'move', dir: 'north' }).ok, false);
  assert.equal(planAction(level, state, null).ok, false);
});
