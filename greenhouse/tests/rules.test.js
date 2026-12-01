import test from 'node:test';
import assert from 'node:assert/strict';
import { LEVELS } from '../src/levels.js';
import { createState, settleTurn } from '../src/engine.js';
import { Game } from '../src/game.js';

const sum = (obj) => Object.values(obj).reduce((a, b) => a + b, 0);

function assertConservation(state) {
  // 水量账：累计出水 = 管网存水 + 已浇灌 + 浪费
  assert.equal(state.emitted, sum(state.water) + sum(state.received) + state.wasted);
  for (const amount of Object.values(state.water)) assert.ok(amount >= 0);
}

// ---------- 绕环：同高度环路上的水不能同回合反复进出、凭空增加 ----------

const ringLevel = {
  id: 'ring',
  turnLimit: 99,
  wasteBudget: 999,
  priorities: { '0,1': ['E'], '1,1': ['S'], '1,2': ['W'], '0,2': ['N'] },
  cells: [
    { x: 0, y: 0, z: 2, type: 'source', rate: 3 },
    { x: 0, y: 1, z: 1, type: 'channel' },
    { x: 1, y: 1, z: 1, type: 'channel' },
    { x: 1, y: 2, z: 1, type: 'channel' },
    { x: 0, y: 2, z: 1, type: 'channel' },
    { x: 5, y: 5, z: 0, type: 'bed', id: 'X', demand: 1000, tolerance: 0 }, // 不可达，仅让关卡保持进行
  ],
};

test('绕环：同高度环路结算会终止，水每回合只净增水源出水量，不凭空复制', () => {
  const state = createState(ringLevel);
  let previous = 0;
  for (let i = 0; i < 10; i += 1) {
    settleTurn(ringLevel, state);
    const stored = sum(state.water);
    assert.equal(stored - previous, 3, `第 ${i + 1} 回合环路存水应只净增水源的 3`);
    previous = stored;
    assertConservation(state);
  }
  assert.equal(sum(state.water), 30, '10 回合后环路里恰好是 10 个水源出水量，无复制无丢失');
  assert.equal(state.wasted, 0);
});

// ---------- 并行进水：两个水源同回合汇入同一格，再按优先级与闸门限量分流 ----------

const parallelLevel = {
  id: 'parallel',
  turnLimit: 5,
  wasteBudget: 99,
  priorities: { '1,2': ['S', 'N'] },
  cells: [
    { x: 0, y: 2, z: 3, type: 'source', rate: 2 },
    { x: 2, y: 2, z: 3, type: 'source', rate: 3 },
    { x: 1, y: 2, z: 2, type: 'channel' },
    { x: 1, y: 3, z: 1, type: 'gate', id: 'GA', throughput: 2, open: true },
    { x: 1, y: 1, z: 1, type: 'gate', id: 'GB', throughput: 2, open: true },
    { x: 1, y: 4, z: 0, type: 'bed', id: 'A', demand: 99, tolerance: 99 },
    { x: 1, y: 0, z: 0, type: 'bed', id: 'B', demand: 99, tolerance: 99 },
  ],
};

test('并行进水：两股水同回合汇入汇流口，水量相加后按闸门上限分流', () => {
  const state = createState(parallelLevel);
  settleTurn(parallelLevel, state);
  const inflows = state.lastEvents.filter((e) => e.type === 'flow' && e.to === '1,2');
  assert.equal(inflows.length, 2, '两条支路同回合汇入');
  assert.equal(inflows.reduce((a, e) => a + e.amount, 0), 5, '汇入量 = 2 + 3');
  assert.equal(state.received.A, 2, '南支受闸门 throughput=2 限制');
  assert.equal(state.received.B, 2, '北支同样受 throughput=2 限制');
  assert.equal(state.water['1,2'], 1, '分不完的 1 单位留在汇流口下回合再走');
  assertConservation(state);
});

test('优先级：同一回合多支路抢水，按关卡指定的优先级结算', () => {
  const level = LEVELS[1]; // 汇流口 3,1 优先级 ['W','E','S']
  const game = new Game(level);
  game.toggleGate('GA');
  game.toggleGate('GB');
  game.endTurn();
  assert.equal(game.state.received.A, 2, '西侧支路优先，拿满闸门上限 2');
  assert.equal(game.state.received.B, 1, '东侧支路只分到剩下的 1');

  const flipped = { ...level, priorities: { '3,1': ['E', 'W', 'S'] } };
  const game2 = new Game(flipped);
  game2.toggleGate('GA');
  game2.toggleGate('GB');
  game2.endTurn();
  assert.equal(game2.state.received.B, 2, '优先级翻转后东侧先拿满');
  assert.equal(game2.state.received.A, 1);
});

// ---------- 通行限制：关闸挡水、单向槽只沿箭头方向 ----------

test('闸门关闭时完全挡水，水改走优先级中的下一条出口', () => {
  const level = LEVELS[1];
  const game = new Game(level); // GA、GB 初始均关闭
  game.endTurn();
  assert.equal(game.state.received.A ?? 0, 0);
  assert.equal(game.state.received.B ?? 0, 0);
  assert.equal(game.state.wasted, 3, '两支路都关着，水从南侧排水口流走并记账');
  assertConservation(game.state);
});

test('单向槽只允许沿箭头方向出水', () => {
  const level = {
    id: 'oneway',
    turnLimit: 5,
    wasteBudget: 99,
    cells: [
      { x: 0, y: 0, z: 2, type: 'source', rate: 2 },
      { x: 0, y: 1, z: 1, type: 'oneway', dir: 'E' },
      { x: 0, y: 2, z: 0, type: 'bed', id: 'A', demand: 99, tolerance: 99 },
      { x: 1, y: 1, z: 0, type: 'bed', id: 'B', demand: 99, tolerance: 99 },
    ],
  };
  const state = createState(level);
  settleTurn(level, state);
  settleTurn(level, state);
  assert.equal(state.received.A ?? 0, 0, '南侧虽低，但不在箭头方向上');
  assert.equal(state.received.B, 4, '两回合各 2 单位全部向东');
  assertConservation(state);
});

// ---------- 关卡可解性与两种失败 ----------

test('第一关（先蓄后放）可按蓄放节奏过关', () => {
  const game = new Game(LEVELS[0]);
  game.toggleGate('G1'); // 开 G1 蓄水
  game.endTurn(); // t1: 水槽 4/4
  assert.equal(game.state.water['3,2'], 4);
  game.toggleGate('G1'); // 关 G1，水源溢流进排水口
  game.toggleGate('G2'); // 开 G2 计量放水
  game.endTurn(); // t2: 苗床 2，水槽 2
  game.endTurn(); // t3: 苗床 4，水槽空
  game.toggleGate('G2');
  game.toggleGate('G1');
  game.endTurn(); // t4: 再蓄满
  game.toggleGate('G1');
  game.toggleGate('G2');
  game.endTurn(); // t5: 苗床 6，过关
  assert.equal(game.state.status, 'won');
  assert.equal(game.state.received.A, 6);
  assert.equal(game.state.wasted, 12);
  assert.ok(game.state.wasted <= LEVELS[0].wasteBudget);
  assertConservation(game.state);
});

test('第二关（分时供水）轮换闸门可过关', () => {
  const game = new Game(LEVELS[1]);
  game.toggleGate('GA');
  game.toggleGate('GB');
  game.endTurn(); // t1: A=2 B=1
  game.endTurn(); // t2: A=4 B=2
  game.toggleGate('GA'); // A 已满，关掉，改由 B 独享
  game.endTurn(); // t3: B=4
  assert.equal(game.state.status, 'won');
  assert.equal(game.state.received.A, 4);
  assert.equal(game.state.received.B, 4);
  assertConservation(game.state);
});

test('水量过多会失败：苗床超浇即涝死', () => {
  const game = new Game(LEVELS[1]);
  game.toggleGate('GA');
  game.toggleGate('GB');
  game.endTurn(); // A=2
  game.endTurn(); // A=4 已够
  game.endTurn(); // 忘关 GA，A=6 > 4
  assert.equal(game.state.status, 'lost');
  assert.match(game.state.failReason, /水量过多/);
});

test('供给不足会失败：回合用尽仍未浇够', () => {
  const level = {
    id: 'shortage',
    turnLimit: 3,
    wasteBudget: 99,
    cells: [
      { x: 0, y: 0, z: 2, type: 'source', rate: 1 },
      { x: 0, y: 1, z: 1, type: 'channel' },
      { x: 0, y: 2, z: 0, type: 'bed', id: 'A', demand: 5, tolerance: 0 },
    ],
  };
  const game = new Game(level);
  game.endTurn();
  game.endTurn();
  game.endTurn();
  assert.equal(game.state.status, 'lost');
  assert.match(game.state.failReason, /供给不足/);
});

// ---------- 撤销与回放 ----------

test('撤销逐步回退闸门与回合结算', () => {
  const game = new Game(LEVELS[0]);
  const fresh = structuredClone(game.state);
  game.toggleGate('G1');
  game.endTurn();
  assert.equal(game.state.turn, 1);
  game.undo(); // 撤销结算
  assert.equal(game.state.turn, 0);
  assert.equal(sum(game.state.water), 0);
  assert.equal(game.state.gates.G1, true);
  game.undo(); // 撤销拨闸
  assert.deepEqual(game.state, fresh);
  assert.equal(game.undo(), false, '没有更多历史时撤销无效');
});

// ---------- 重复载入同一局面 ----------

test('重复载入同一局面：存档载入与日志重放结果完全一致', () => {
  const level = LEVELS[0];
  const game = new Game(level);
  game.toggleGate('G1');
  game.endTurn();
  game.toggleGate('G1');
  game.toggleGate('G2');
  game.endTurn();
  const save = game.serialize();

  const rest = (g) => {
    g.endTurn();
    g.toggleGate('G2');
    g.toggleGate('G1');
    g.endTurn();
    g.toggleGate('G1');
    g.toggleGate('G2');
    g.endTurn();
  };
  // 同一存档重复载入两次，继续相同操作，结局一致
  const a = Game.restore(level, save);
  const b = Game.restore(level, save);
  rest(a);
  rest(b);
  assert.deepEqual(a.state, b.state);
  assert.equal(a.state.status, 'won');

  // 从操作日志重放整局，与原件状态一致
  const replayed = Game.replay(level, game.log);
  assert.deepEqual(replayed.state, game.state);
  const replayedAgain = Game.replay(level, JSON.parse(JSON.stringify(game.log)));
  assert.deepEqual(replayedAgain.state, game.state);
});
