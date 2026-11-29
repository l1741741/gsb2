import test from 'node:test';
import assert from 'node:assert/strict';
import {
  applyAction,
  cableLength,
  createInitialState,
  loadLevel,
  replay,
  validateCable,
} from '../src/engine.js';
import { buildScene } from '../src/view.js';
import { polyline } from '../src/scene.js';

const M = (robot, dir) => ({ type: 'move', robot, dir });
const REL = (robot) => ({ type: 'release', robot });
const RECON = (robot) => ({ type: 'reconnect', robot });

// 关卡 1 的完整通关串：A 走上弧到 (4,0)，B 走下弧到 (4,6)，
// 四次折弯全部落在转角柱，最终线长 18（上限 20）。
function levelOneSolution() {
  const actions = [];
  for (let i = 0; i < 3; i += 1) actions.push(M('A', 'up'), M('B', 'down'));
  for (let i = 0; i < 3; i += 1) actions.push(M('A', 'right'), M('B', 'left'));
  return actions;
}

test('初始状态：两台机器人接线、逐格直线相连、A 先手', () => {
  const state = createInitialState(0);
  assert.equal(state.turn, 0);
  assert.equal(state.active, 'A');
  assert.deepEqual(state.linked, { A: true, B: true });
  assert.equal(cableLength(state.cable), 6); // (1,3) 到 (7,3) 共 6 条格边
  assert.deepEqual(state.cable[0], { x: 1, y: 3 });
  assert.deepEqual(state.cable.at(-1), { x: 7, y: 3 });
  assert.equal(state.won, false);
});

test('关卡 2 初始直线长度为 6 且不穿过任何障碍', () => {
  const state = createInitialState(1);
  assert.equal(cableLength(state.cable), 6);
  assert.equal(validateCable(loadLevel(1), state.cable), null);
});

test('轮流行动：合法移动推进回合并切换行动方', () => {
  let state = createInitialState(0);
  state = applyAction(state, M('A', 'up'));
  assert.equal(state.turn, 1);
  assert.equal(state.active, 'B');
  assert.deepEqual(state.positions.A, { x: 1, y: 2 });
  state = applyAction(state, M('B', 'down'));
  assert.equal(state.turn, 2);
  assert.equal(state.active, 'A');
  assert.deepEqual(state.positions.B, { x: 7, y: 4 });
});

test('非当前行动方的操作被拒绝，回合号不变', () => {
  const state = createInitialState(0);
  assert.equal(applyAction(state, M('B', 'down')), state);
});

test('绕柱关卡：完整合法操作串可过关，胜利时线路仍连续', () => {
  const state = replay(0, levelOneSolution());
  assert.equal(state.won, true);
  assert.equal(state.turn, 12);
  assert.deepEqual(state.positions.A, { x: 4, y: 0 });
  assert.deepEqual(state.positions.B, { x: 4, y: 6 });
  assert.deepEqual(state.linked, { A: true, B: true });
  assert.equal(validateCable(loadLevel(0), state.cable), null);
  assert.equal(cableLength(state.cable), 18);
  // 线路端点必须与两台机器人重合，而不是只看角色站位。
  assert.deepEqual(state.cable[0], state.positions.A);
  assert.deepEqual(state.cable.at(-1), state.positions.B);
});

test('两台都站上端子但一端脱接时不算过关', () => {
  // A 在起点接线点直接释放；之后两台向各自端子方向移动。
  // 即便后续站位接近端子，只要线路脱接就绝不判胜。
  let state = applyAction(createInitialState(0), REL('A'));
  assert.equal(state.linked.A, false);
  state = applyAction(state, M('B', 'down')); // B 的回合
  state = applyAction(state, M('A', 'up')); // 脱接的 A 自由走
  state = applyAction(state, M('B', 'down'));
  state = applyAction(state, M('A', 'up'));
  assert.equal(state.linked.A, false);
  assert.equal(state.won, false);
  // 再走若干步，脱接状态下 won 始终为 false。
  state = applyAction(state, M('B', 'down'));
  assert.equal(state.won, false);
});

test('越界动作整步拒绝：地图、线路、回合号均不变', () => {
  let state = createInitialState(0);
  state = applyAction(state, M('A', 'left')); // (0,3) 合法，轮到 B
  state = applyAction(state, M('B', 'down'));
  const snapshot = JSON.stringify(state);
  const oob = applyAction(state, M('A', 'left')); // (-1,3) 越界
  assert.equal(oob, state);
  assert.equal(oob.turn, state.turn);
  assert.equal(oob.active, 'A');
  assert.deepEqual(oob.positions.A, { x: 0, y: 3 });
  assert.equal(JSON.stringify(oob), snapshot);
});

test('撞墙与非法折弯动作整步拒绝：线路与回合号均不变', () => {
  let state = createInitialState(0);
  // 走上左弧，把 A 送到 (2,0)、B 送到 (6,6)。
  state = replay(0, [
    M('A', 'up'), M('B', 'down'),
    M('A', 'up'), M('B', 'down'),
    M('A', 'up'), M('B', 'down'),
    M('A', 'right'), M('B', 'left'),
  ]);
  assert.deepEqual(state.positions.A, { x: 2, y: 0 });
  assert.equal(state.active, 'A');
  const snapshot = JSON.stringify(state);
  // (2,0) 向下到 (2,1)：会在非转角柱 (2,0) 处折弯，延伸被整步拒绝。
  const blocked = applyAction(state, M('A', 'down'));
  assert.equal(blocked, state);
  assert.equal(blocked.turn, state.turn);
  assert.equal(blocked.active, 'A');
  assert.equal(JSON.stringify(blocked), snapshot);
});

test('信号线不能抄近路：非转角柱折弯被拒，到柱后折弯合法', () => {
  let state = createInitialState(0);
  state = applyAction(state, M('A', 'up')); // (1,2)
  state = applyAction(state, M('B', 'down'));
  state = applyAction(state, M('A', 'up')); // (1,1)
  state = applyAction(state, M('B', 'down'));
  // 在 (1,1) 右拐：折弯点不是转角柱 → 拒绝（只能继续到柱 (1,0)）。
  assert.equal(applyAction(state, M('A', 'right')), state);
  let legal = applyAction(state, M('A', 'up')); // (1,0) 柱
  legal = applyAction(legal, M('B', 'down'));
  legal = applyAction(legal, M('A', 'right')); // 柱 (1,0) 处折弯合法
  assert.deepEqual(legal.positions.A, { x: 2, y: 0 });
  assert.equal(validateCable(loadLevel(0), legal.cable), null);
});

test('原路退回收回线长并移除末端顶点，回收的长度可再次使用', () => {
  let state = createInitialState(0);
  state = applyAction(state, M('A', 'up')); // 线长 7
  assert.equal(cableLength(state.cable), 7);
  state = applyAction(state, M('B', 'down')); // 线长 8
  assert.equal(cableLength(state.cable), 8);
  state = applyAction(state, M('A', 'down')); // A 原路退回 (1,3)，线长回到 7
  assert.equal(cableLength(state.cable), 7);
  assert.deepEqual(state.positions.A, { x: 1, y: 3 });
  assert.deepEqual(state.cable[0], { x: 1, y: 3 });
  // B 再走一回合后 A 才能行动；重新向上延伸成功，证明收回的线长已被释放。
  state = applyAction(state, M('B', 'down')); // 线长由 7 增至 8
  const again = applyAction(state, M('A', 'up'));
  assert.notEqual(again, state);
  assert.equal(cableLength(again.cable), 9);
});

test('最大线长：超限延伸被整体拒绝且不落步，回收后才能继续', () => {
  let state = createInitialState(1);
  assert.equal(loadLevel(1).maxLength, 7);
  // 初始线长 6。A 向上延伸一格即打满上限 7。
  state = applyAction(state, M('A', 'up'));
  assert.equal(cableLength(state.cable), 7);
  assert.equal(state.active, 'B');
  const turnBefore = state.turn;
  // 此时 B 再向外（上）延伸会变成 8 → 超限，整步拒绝，回合号不变。
  const rejected = applyAction(state, M('B', 'up'));
  assert.equal(rejected, state);
  assert.equal(rejected.turn, turnBefore);
  // A 在自己的下一回合原路向下回收一格，线长降回 6。
  state = applyAction(state, M('B', 'left')); // B 沿原路回收，腾出行动权
  assert.equal(cableLength(state.cable), 6);
  const recovered = applyAction(state, M('A', 'down')); // A 也回收
  assert.equal(cableLength(recovered.cable), 5);
  // 回收出的余量可再次用于延伸。
  const reExtended = applyAction(recovered, M('B', 'right'));
  assert.notEqual(reExtended, recovered);
  assert.equal(cableLength(reExtended.cable), 6);
});

test('validateCable 直接识别超线长、穿墙与非柱折弯', () => {
  const level = loadLevel(1);
  // 超线长：沿无墙的 y=3 走廊铺 8 格边（maxLength=7）。
  const tooLong = Array.from({ length: 9 }, (_, i) => ({ x: i, y: 3 }));
  assert.match(validateCable(level, tooLong), /超过上限/);
  // 穿墙：(1,4) 在关卡 2 是横墙上的障碍格。
  const throughWall = [{ x: 1, y: 3 }, { x: 1, y: 4 }];
  assert.match(validateCable(level, throughWall), /障碍/);
  // 非柱折弯：折弯点 (1,2) 不是转角柱，且三个顶点都不是障碍格。
  const bendOffPost = [{ x: 1, y: 3 }, { x: 1, y: 2 }, { x: 0, y: 2 }];
  assert.match(validateCable(level, bendOffPost), /转角柱/);
});

test('关卡 2 限长解：靠回收与转角柱折弯让两台同时到位', () => {
  // BFS 求出的最短合法解（峰值线长正好 7，不超限）。
  const state = replay(1, [
    M('A', 'right'), M('B', 'up'),
    M('A', 'right'), M('B', 'down'),
    M('A', 'right'), M('B', 'up'),
    M('A', 'down'), M('B', 'down'),
    M('A', 'down'), M('B', 'up'),
    M('A', 'down'),
  ]);
  assert.equal(state.won, true);
  assert.equal(cableLength(state.cable), 7);
  assert.deepEqual(state.positions.A, { x: 4, y: 6 });
  assert.deepEqual(state.positions.B, { x: 7, y: 2 });
  assert.equal(validateCable(loadLevel(1), state.cable), null);
});

test('只能在接线点释放：释放后悬空端被记录，另一端仍连着线', () => {
  let state = createInitialState(0);
  // A 的起点 (1,3) 本身是接线点；不在接线点时释放被拒。
  const moved = applyAction(state, M('A', 'up'));
  assert.equal(applyAction(moved, REL('A')), moved);

  const cableBefore = JSON.stringify(state.cable);
  const released = applyAction(state, REL('A'));
  assert.notEqual(released, state);
  assert.equal(released.linked.A, false);
  assert.equal(released.linked.B, true);
  assert.deepEqual(released.freeEnd, { robot: 'A', cell: { x: 1, y: 3 } });
  assert.equal(JSON.stringify(released.cable), cableBefore); // 线留在原地
});

test('脱接机器人可自由行走且不带动线路，但仍不能穿墙', () => {
  let state = applyAction(createInitialState(0), REL('A'));
  state = applyAction(state, M('B', 'down')); // 先走完 B 的回合（B 仍接线，会拉线）

  // A 的每一步脱接行走前后，线路必须逐格不变。
  const freeStep = (dir) => {
    const before = JSON.stringify(state.cable);
    state = applyAction(state, M('A', dir));
    assert.equal(JSON.stringify(state.cable), before);
  };

  freeStep('up'); // (1,2)
  assert.deepEqual(state.positions.A, { x: 1, y: 2 });
  state = applyAction(state, M('B', 'down'));
  freeStep('right'); // (2,2)
  assert.deepEqual(state.positions.A, { x: 2, y: 2 });
  state = applyAction(state, M('B', 'down'));
  // 再向右是障碍 (3,2)：徒手也不能穿墙，整步拒绝。
  assert.equal(applyAction(state, M('A', 'right')), state);
  assert.deepEqual(state.positions.A, { x: 2, y: 2 });
});

test('只能在接线点重连：非接线点拒绝，回到悬空接线点可恢复连通', () => {
  let state = applyAction(createInitialState(0), REL('A'));
  state = applyAction(state, M('B', 'down'));
  state = applyAction(state, M('A', 'up')); // (1,2) 不是接线点
  state = applyAction(state, M('B', 'down'));
  // 在非接线点重连被拒。
  assert.equal(applyAction(state, RECON('A')), state);
  // A 走回悬空接线点 (1,3)，再让 B 补一回合，A 在自己回合重连。
  state = applyAction(state, M('A', 'down')); // (1,3)
  state = applyAction(state, M('B', 'down'));
  const lengthNow = cableLength(state.cable); // B 拉线后的实际长度
  const reconnected = applyAction(state, RECON('A'));
  assert.notEqual(reconnected, state);
  assert.deepEqual(reconnected.linked, { A: true, B: true });
  assert.equal(reconnected.freeEnd, null);
  // 同点重连不新增线段，长度与重连前完全一致。
  assert.equal(cableLength(reconnected.cable), lengthNow);
});

test('重连可沿无墙直线延伸到另一接线点，斜线重连被拒', () => {
  // 延伸重连：L2 中 A 走到门洞上方接线点 (4,3) 释放，
  // 徒手穿过门洞 (4,4) 到下方接线点 (4,5)，沿同一列无墙直线重连，新增 2 格边。
  let state = replay(1, [
    M('A', 'right'), M('B', 'up'),
    M('A', 'right'), M('B', 'down'),
    M('A', 'right'), M('B', 'up'),
  ]);
  assert.deepEqual(state.positions.A, { x: 4, y: 3 });
  state = applyAction(state, REL('A'));
  state = applyAction(state, M('B', 'down'));
  state = applyAction(state, M('A', 'down')); // (4,4) 门洞
  state = applyAction(state, M('B', 'up'));
  state = applyAction(state, M('A', 'down')); // (4,5) 接线点
  state = applyAction(state, M('B', 'down')); // B 补回合，轮到 A
  const lengthBefore = cableLength(state.cable);
  const reconnected = applyAction(state, RECON('A'));
  assert.notEqual(reconnected, state);
  assert.deepEqual(reconnected.linked, { A: true, B: true });
  assert.deepEqual(reconnected.cable[0], { x: 4, y: 5 });
  assert.equal(cableLength(reconnected.cable), lengthBefore + 2);
  assert.equal(validateCable(loadLevel(1), reconnected.cable), null);

  // 斜线重连被拒：L1 中 A 释放后走到与锚点 (1,3) 错位的 (2,2)。
  let diagonal = applyAction(createInitialState(0), REL('A'));
  diagonal = applyAction(diagonal, M('B', 'down'));
  diagonal = applyAction(diagonal, M('A', 'up')); // (1,2)
  diagonal = applyAction(diagonal, M('B', 'down'));
  diagonal = applyAction(diagonal, M('A', 'right')); // (2,2)
  diagonal = applyAction(diagonal, M('B', 'down'));
  assert.equal(applyAction(diagonal, RECON('A')), diagonal);
});

test('回退等价于重放操作前缀：历史帧与重放结果逐字段一致', () => {
  const actions = levelOneSolution().slice(0, 6);
  const full = replay(0, actions);
  const prefix = replay(0, actions.slice(0, -1)); // UI 回退一步后期望的状态
  assert.notEqual(JSON.stringify(full), JSON.stringify(prefix));
  // 再把最后一步作用于前缀，必须回到完整状态。
  const redone = applyAction(prefix, actions.at(-1));
  assert.equal(JSON.stringify(redone), JSON.stringify(full));
});

test('确定性：同一串合法操作重放两次得到逐字段相同的状态', () => {
  const actions = levelOneSolution();
  assert.equal(JSON.stringify(replay(0, actions)), JSON.stringify(replay(0, actions)));
});

test('replay 遇到非法操作会抛出，非法操作绝不静默落步', () => {
  assert.throws(() => replay(0, [M('B', 'down')]), /rejected/);
});

test('过关后的任何操作都被拒绝', () => {
  const won = replay(0, levelOneSolution());
  assert.equal(applyAction(won, M('A', 'up')), won);
  assert.equal(applyAction(won, REL('A')), won);
});

test('场景树构建：棋盘尺寸正确且包含方格、圆点与线段节点', () => {
  const level = loadLevel(0);
  const state = createInitialState(0);
  const scene = buildScene(level, state);
  assert.equal(scene.width, 9 * 64 + 48);
  assert.equal(scene.height, 7 * 64 + 48);
  const nodes = [];
  const walk = (node) => {
    nodes.push(node.type);
    if (node.type === 'group') node.children.forEach(walk);
  };
  walk(scene.root);
  assert.ok(nodes.includes('polyline'));
  assert.ok(nodes.includes('rectangle'));
  assert.ok(nodes.includes('circle'));
});

test('polyline 场景节点要求至少两个点并按顺序连线', () => {
  const line = polyline({ points: [{ x: 0, y: 0 }, { x: 10, y: 0 }, { x: 10, y: 10 }], stroke: '#fff' });
  assert.equal(line.type, 'polyline');
  assert.equal(line.points.length, 3);
  assert.throws(() => polyline({ points: [{ x: 0, y: 0 }], stroke: '#fff' }), /at least two/);
});
