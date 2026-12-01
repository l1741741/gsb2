import test from 'node:test';
import assert from 'node:assert/strict';
import {
  TOP,
  BOTTOM,
  createGame,
  move,
  swap,
  undo,
  replay,
  hashState,
  isWon,
  doorOpen,
  platePressed,
  wallAt,
  parseLevel,
} from '../src/engine.js';
import { LEVELS } from '../src/levels.js';

function run(game, actions) {
  const results = [];
  for (const a of actions) {
    results.push(a === 'swap' ? swap(game) : move(game, a));
  }
  return results;
}

// --- 测试用微型关卡 -------------------------------------------------------

// 交换成功：窗口内实体整体换层，局部形状与坐标不变。
const SWAP_LEVEL = {
  name: 'swap-basic',
  windows: [{ x: 1, y: 1, w: 3, h: 2 }],
  layers: [
    [
      '#####',
      '#SBX#',
      '#PB.#',
      '#####',
    ],
    [
      '#####',
      '#...#',
      '#...#',
      '#####',
    ],
  ],
};

// 交换冲突：窗口里的箱子换层后落点是墙。
const BOX_WALL_CONFLICT = {
  name: 'box-wall-conflict',
  windows: [{ x: 1, y: 1, w: 2, h: 2 }],
  layers: [
    [
      '#####',
      '#BX.#',
      '#SP.#',
      '#####',
    ],
    [
      '#####',
      '##..#',
      '#...#',
      '#####',
    ],
  ],
};

// 交换冲突：角色自己换层后落点是墙。
const PLAYER_WALL_CONFLICT = {
  name: 'player-wall-conflict',
  windows: [{ x: 1, y: 1, w: 2, h: 2 }],
  layers: [
    [
      '#####',
      '#SX.#',
      '#P..#',
      '#####',
    ],
    [
      '#####',
      '##..#',
      '#...#',
      '#####',
    ],
  ],
};

// 交换冲突：角色换层后落点是关闭的门。
const DOOR_CONFLICT = {
  name: 'door-conflict',
  windows: [{ x: 1, y: 1, w: 2, h: 2 }],
  layers: [
    [
      '#####',
      '#SX.#',
      '#P..#',
      '#####',
    ],
    [
      '#####',
      '#A..#',
      '#a..#',
      '#####',
    ],
  ],
};

// 跨层门：机关在下层，门在表层。
const CROSS_LAYER_DOOR = {
  name: 'cross-layer-door',
  windows: [],
  layers: [
    [
      '######',
      '#P.AX#',
      '#....#',
      '######',
    ],
    [
      '######',
      '#.Ba.#',
      '#....#',
      '######',
    ],
  ],
};

// 角色在下层推箱压机关。
const PLATE_PUSH = {
  name: 'plate-push',
  windows: [],
  layers: [
    [
      '######',
      '#..AX#',
      '#....#',
      '######',
    ],
    [
      '######',
      '#PBa.#',
      '#....#',
      '######',
    ],
  ],
};

// --- 基础移动与层归属 -----------------------------------------------------

test('角色与箱子每回合都有明确的层归属', () => {
  const game = createGame(PLATE_PUSH);
  assert.equal(game.state.player.layer, BOTTOM);
  assert.equal(game.state.boxes[0].layer, BOTTOM);
  const r = move(game, 'right'); // 推箱
  assert.equal(r.ok, true);
  assert.deepEqual(
    { x: game.state.boxes[0].x, y: game.state.boxes[0].y, layer: game.state.boxes[0].layer },
    { x: 3, y: 1, layer: BOTTOM },
    '箱子被推动后仍停留在原层',
  );
  assert.equal(game.state.player.layer, BOTTOM);
  assert.equal(game.state.turn, 1);
});

test('墙与边界阻挡不动，推箱撞墙不动', () => {
  const game = createGame(PLATE_PUSH);
  assert.equal(move(game, 'up').ok, false, '下层 (1,0) 是墙');
  assert.equal(move(game, 'left').ok, false, '下层 (0,1) 是墙');
  move(game, 'right'); // 箱子到 (3,1)
  move(game, 'right'); // 箱子到 (4,1)
  assert.equal(move(game, 'right').ok, false, '箱子贴着墙，推不动');
  assert.equal(game.state.turn, 2, '失败的行动不消耗回合');
});

// --- 交换规则 -------------------------------------------------------------

test('交换保持局部形状与层间坐标，墙体固定不动', () => {
  const game = createGame(SWAP_LEVEL);
  move(game, 'up'); // 站上交换格 (1,1)
  const before = hashState(game.state);
  const r = swap(game);
  assert.equal(r.ok, true);
  assert.notEqual(hashState(game.state), before);

  const { level, state } = game;
  // 窗口内两个箱子与角色一起换层，坐标不变、相互位置不变。
  assert.deepEqual(
    { x: state.player.x, y: state.player.y, layer: state.player.layer },
    { x: 1, y: 1, layer: BOTTOM },
  );
  assert.deepEqual({ ...state.boxes[0] }, { x: 2, y: 1, layer: BOTTOM });
  assert.deepEqual({ ...state.boxes[1] }, { x: 2, y: 2, layer: BOTTOM });
  assert.equal(state.boxes[0].x - state.player.x, 1, '局部形状：箱子仍在角色右侧一格');
  assert.equal(state.boxes[1].y - state.boxes[0].y, 1, '局部形状：两箱子仍相邻');
  // 墙体固定于所属层，交换前后完全一致。
  for (let layer = 0; layer < 2; layer += 1) {
    for (let y = 0; y < level.height; y += 1) {
      for (let x = 0; x < level.width; x += 1) {
        const expectWall = level.walls[layer][y * level.width + x] === 1;
        assert.equal(wallAt(level, layer, x, y), expectWall);
      }
    }
  }
  assert.equal(state.turn, 2);
});

test('不在交换格上不能交换', () => {
  const game = createGame(SWAP_LEVEL); // 角色起点 (1,2) 不在交换格上
  const before = hashState(game.state);
  const r = swap(game);
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'no-swap-tile');
  assert.equal(hashState(game.state), before);
});

test('交换冲突：箱子换层撞墙，整个操作原子作废', () => {
  const game = createGame(BOX_WALL_CONFLICT);
  move(game, 'left'); // 角色走到交换格 (1,2)
  const before = hashState(game.state);
  const logLen = game.log.length;
  const r = swap(game);
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'wall-collision');
  assert.equal(hashState(game.state), before, '状态必须完全不变，不得部分生效');
  assert.equal(game.log.length, logLen, '失败的交换不进日志');
  assert.equal(game.state.turn, 1, '回合数不变');
  assert.deepEqual(
    { ...game.state.boxes[0] },
    { x: 1, y: 1, layer: TOP },
    '箱子仍在表层原处',
  );
});

test('交换冲突：角色换层撞墙，整个操作原子作废', () => {
  const game = createGame(PLAYER_WALL_CONFLICT);
  move(game, 'up'); // 站上交换格
  const before = hashState(game.state);
  const r = swap(game);
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'wall-collision');
  assert.equal(hashState(game.state), before);
  assert.equal(game.state.player.layer, TOP);
});

test('交换冲突：换层后落进关闭的门，整个操作原子作废', () => {
  const game = createGame(DOOR_CONFLICT);
  move(game, 'up'); // 站上交换格
  const before = hashState(game.state);
  const r = swap(game);
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'door-collision');
  assert.equal(hashState(game.state), before);
});

// --- 跨层门状态 -----------------------------------------------------------

test('门状态与两层实际占用匹配：下层压机关开表层的门', () => {
  const game = createGame(PLATE_PUSH);
  const door = game.level.doors[0];
  const plate = game.level.plates[0];
  assert.equal(plate.layer, BOTTOM);
  assert.equal(door.layer, TOP);
  assert.equal(doorOpen(game.level, game.state, door), false, '初始门关闭');

  move(game, 'right'); // 箱子 (2,1)->(3,1) 压住下层机关
  assert.equal(platePressed(game.level, game.state, plate), true);
  assert.equal(doorOpen(game.level, game.state, door), true, '下层箱子压机关，表层门开');

  move(game, 'right'); // 箱子 (3,1)->(4,1) 离开机关，但角色跟进站上机关
  assert.equal(platePressed(game.level, game.state, plate), true);
  assert.equal(doorOpen(game.level, game.state, door), true, '角色也能压住机关');

  move(game, 'left'); // 角色离开机关，机关彻底空出
  assert.equal(platePressed(game.level, game.state, plate), false);
  assert.equal(doorOpen(game.level, game.state, door), false, '占用解除后门重新关闭');
});

test('关闭的门挡住角色', () => {
  const game = createGame(CROSS_LAYER_DOOR);
  const door = game.level.doors[0];
  assert.equal(doorOpen(game.level, game.state, door), false);
  move(game, 'right');
  move(game, 'right');
  assert.deepEqual(
    { x: game.state.player.x, y: game.state.player.y },
    { x: 2, y: 1 },
    '角色被关闭的门挡在 (2,1)',
  );
  assert.equal(game.state.turn, 1, '撞门不算回合');
});

// --- 撤销与回放 -----------------------------------------------------------

test('撤销回到交换前，并从同一回合继续', () => {
  const game = createGame(SWAP_LEVEL);
  move(game, 'up'); // 站上交换格
  const preSwap = hashState(game.state);
  const preTurn = game.state.turn;
  swap(game);
  assert.equal(game.state.player.layer, BOTTOM);
  assert.equal(game.state.turn, preTurn + 1);

  assert.equal(undo(game), true);
  assert.equal(hashState(game.state), preSwap, '撤销后回到交换前');
  assert.equal(game.state.turn, preTurn, '回合数一并回退');
  assert.equal(game.state.player.layer, TOP);

  // 从同一回合继续走另一条路。
  move(game, 'down');
  assert.equal(game.state.turn, preTurn + 1);
  const r = replay(SWAP_LEVEL, game.log);
  assert.equal(r.ok, true);
  assert.equal(hashState(r.game.state), hashState(game.state), '回放复演的是当前时间线');
});

test('撤销截断日志，回放不会走出被放弃的另一局', () => {
  const game = createGame(SWAP_LEVEL);
  move(game, 'up');
  swap(game); // 分支 A：换层
  undo(game); // 放弃分支 A
  move(game, 'down'); // 分支 B
  assert.equal(game.log.length, 2, '被撤销的交换已从日志截断');
  assert.deepEqual(game.log[1], { type: 'move', dir: 'down' });

  const r = replay(SWAP_LEVEL, game.log);
  assert.equal(r.ok, true);
  assert.equal(hashState(r.game.state), hashState(game.state));
  assert.equal(r.game.state.player.layer, TOP, '回放不会走进被撤销的换层分支');
});

test('回放检测到分歧：日志中混入不合法步骤', () => {
  const game = createGame(SWAP_LEVEL);
  move(game, 'up');
  swap(game);
  const log = [...game.log, { type: 'swap' }]; // 换层后脚下无交换格
  const r = replay(SWAP_LEVEL, log);
  assert.equal(r.ok, false);
  assert.equal(r.at, 2);
  assert.equal(r.reason, 'no-swap-tile');
});

// --- 原创关卡可解性（同时验证回放一致） ------------------------------------

test('第一关可解，且回放与实走一致', () => {
  const def = LEVELS[0];
  const game = createGame(def);
  const actions = [
    'down', 'down', 'swap', // 表层交换格：障碍墙翻去下层，角色落到下层
    'right', 'right', 'down', 'down', 'right', 'right', // 下层绕开翻下来的墙
    'swap', // 下层交换格：翻回表层
    'right', 'right', 'up', 'up', 'up', 'up', // 走到出口
  ];
  for (const [i, r] of run(game, actions).entries()) {
    assert.equal(r.ok, true, `第 ${i} 步 ${actions[i]} 应成功`);
  }
  assert.equal(isWon(game.level, game.state), true);

  const r = replay(def, game.log);
  assert.equal(r.ok, true);
  assert.equal(hashState(r.game.state), hashState(game.state));
});

test('第二关可解：重量机关留在下层，跨层开门', () => {
  const def = LEVELS[1];
  const game = createGame(def);
  const door = game.level.doors[0];
  assert.equal(door.layer, TOP, '门在表层');
  assert.equal(game.level.plates[0].layer, BOTTOM, '机关在下层');

  const actions = [
    'down', 'down', 'down', 'down', 'right', 'swap', // 表层 -> 下层
    'up', 'up', 'left', 'up', // 绕到箱子左侧
    'right', 'right', // 把箱子推到机关正上方
    'up', 'right', 'down', // 绕到箱子上方，把箱子推下压住机关
    'right', 'down', 'down', 'left', 'down', // 走到下层交换格
    'swap', // 翻回表层（箱子不在窗口内，留在下层压机关）
    'right', 'up', 'up', 'right', 'right', 'up', 'up', 'right', // 穿过打开的门到出口
  ];
  for (const [i, r] of run(game, actions).entries()) {
    assert.equal(r.ok, true, `第 ${i} 步 ${actions[i]} 应成功`);
  }
  assert.equal(isWon(game.level, game.state), true);
  assert.deepEqual(
    { ...game.state.boxes[0] },
    { x: 4, y: 3, layer: BOTTOM },
    '通关时箱子仍留在下层压住机关',
  );
  assert.equal(doorOpen(game.level, game.state, door), true);

  const r = replay(def, game.log);
  assert.equal(r.ok, true);
  assert.equal(hashState(r.game.state), hashState(game.state));
});

test('第二关中交换窗口不波及机关上的箱子（重量必须留守）', () => {
  const def = LEVELS[1];
  const game = createGame(def);
  run(game, [
    'down', 'down', 'down', 'down', 'right', 'swap',
    'up', 'up', 'left', 'up',
    'right', 'right',
    'up', 'right', 'down',
    'right', 'down', 'down', 'left', 'down',
  ]);
  const plate = game.level.plates[0];
  assert.equal(platePressed(game.level, game.state, plate), true);
  const r = swap(game);
  assert.equal(r.ok, true);
  assert.equal(game.state.boxes[0].layer, BOTTOM, '箱子不在窗口内，交换不换层');
  assert.equal(platePressed(game.level, game.state, plate), true, '机关仍被压住');
});

// --- 关卡定义合法性 -------------------------------------------------------

test('两道原创关卡定义合法', () => {
  for (const def of LEVELS) {
    const level = parseLevel(def);
    assert.ok(level.swapTiles.length >= 2, `${def.name} 至少两个交换格`);
    assert.ok(level.windows.length >= 1);
  }
  assert.equal(LEVELS[1].layers[0].join('').includes('A'), true, '第二关表层有门');
});
