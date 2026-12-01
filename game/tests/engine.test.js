import test from 'node:test';
import assert from 'node:assert/strict';
import {
  POLARITY,
  Session,
  applyAction,
  createGame,
  parseLevel,
  resolveField,
  resolveIntents,
} from '../src/engine.js';

/** 手工构造一个最小局面（无目标格，除非另外指定）。 */
function makeState({ cart, polarity = POLARITY.attract, parts = [], poles = [], walls = [], targets = {} }) {
  const level = {
    name: 'test',
    width: 12,
    height: 12,
    walls: new Set(walls),
    poles,
    parts: parts.map((p) => ({ ...p })),
    targets: new Map(Object.entries(targets)),
    cart: { ...cart },
    polarity,
  };
  return {
    level,
    cart: { ...cart },
    polarity,
    parts: parts.map((p) => ({ ...p })),
    turn: 0,
    won: false,
  };
}

function movesOf(result) {
  return result.moves.map((m) => `${m.id}->${m.to.x},${m.to.y}`).sort();
}

function blocksOf(result) {
  return result.blocks.map((b) => `${b.id}:${b.reason}`).sort();
}

/* ---------------- 基本受力 ---------------- */

test('吸极把同列零件拉近一格，斥极推远一格', () => {
  const base = { cart: { x: 5, y: 5 }, parts: [{ id: 'A', x: 5, y: 2 }] };
  const attract = resolveField(makeState({ ...base, polarity: POLARITY.attract }));
  assert.deepEqual(movesOf(attract), ['A->5,3']);
  const repel = resolveField(makeState({ ...base, polarity: POLARITY.repel }));
  assert.deepEqual(movesOf(repel), ['A->5,1']);
});

test('不同行也不同列的零件不受力', () => {
  const state = makeState({ cart: { x: 5, y: 5 }, parts: [{ id: 'A', x: 2, y: 3 }] });
  assert.deepEqual(resolveField(state).moves, []);
});

test('墙阻断磁力视线', () => {
  const state = makeState({
    cart: { x: 5, y: 5 },
    parts: [{ id: 'A', x: 5, y: 2 }],
    walls: ['5,4'],
  });
  assert.deepEqual(resolveField(state).moves, []);
});

test('零件被墙挡住时报告 wall，被推车挡住时报告 cart', () => {
  const walled = makeState({ cart: { x: 5, y: 5 }, parts: [{ id: 'A', x: 5, y: 0 }], polarity: POLARITY.repel });
  // 斥极把 A 推向界外，界外即墙
  assert.deepEqual(blocksOf(resolveField(walled)), ['A:wall']);

  const nearCart = makeState({ cart: { x: 5, y: 5 }, parts: [{ id: 'A', x: 5, y: 4 }] });
  assert.deepEqual(blocksOf(resolveField(nearCart)), ['A:cart']);
});

test('永久磁桩是固定极性的磁源，且零件不能进入磁桩格', () => {
  const state = makeState({
    cart: { x: 0, y: 0 },
    parts: [{ id: 'A', x: 5, y: 2 }],
    poles: [{ x: 8, y: 2, polarity: POLARITY.attract }],
  });
  assert.deepEqual(movesOf(resolveField(state)), ['A->6,2']);

  const adjacent = makeState({
    cart: { x: 0, y: 0 },
    parts: [{ id: 'A', x: 7, y: 2 }],
    poles: [{ x: 8, y: 2, polarity: POLARITY.attract }],
  });
  assert.deepEqual(blocksOf(resolveField(adjacent)), ['A:pole']);
});

test('多个磁源方向冲突时零件僵持（torn）', () => {
  const state = makeState({
    cart: { x: 5, y: 5 }, // 把车 A 向下拉
    parts: [{ id: 'A', x: 5, y: 2 }],
    poles: [{ x: 1, y: 2, polarity: POLARITY.attract }], // 同时把 A 向左拉
  });
  const result = resolveField(state);
  assert.deepEqual(result.moves, []);
  assert.deepEqual(blocksOf(result), ['A:torn']);
});

/* ---------------- resolveIntents：冲突规则（纯函数，直接喂意图图） ---------------- */

const noSolid = () => false;

test('争抢同格：两个零件想要同一格，双方都停住', () => {
  const parts = [{ id: 'A', x: 0, y: 0 }, { id: 'B', x: 2, y: 0 }];
  const intents = new Map([['A', { x: 1, y: 0 }], ['B', { x: 1, y: 0 }]]);
  const result = resolveIntents(parts, intents, noSolid);
  assert.deepEqual(result.moves, []);
  assert.deepEqual(blocksOf(result), ['A:contest', 'B:contest']);
});

test('互相拉扯换位：A 想去 B 的格子而 B 想去 A 的格子，双方停住', () => {
  const parts = [{ id: 'A', x: 0, y: 0 }, { id: 'B', x: 1, y: 0 }];
  const intents = new Map([['A', { x: 1, y: 0 }], ['B', { x: 0, y: 0 }]]);
  const result = resolveIntents(parts, intents, noSolid);
  assert.deepEqual(result.moves, []);
  assert.deepEqual(blocksOf(result), ['A:mutual', 'B:mutual']);
});

test('串联推挤：前方零件也移动则跟随；前方不动则被顶住', () => {
  // A 跟着 B 走，B 前面是空格 -> 都动
  const chain = resolveIntents(
    [{ id: 'A', x: 0, y: 0 }, { id: 'B', x: 1, y: 0 }],
    new Map([['A', { x: 1, y: 0 }], ['B', { x: 2, y: 0 }]]),
    noSolid,
  );
  assert.deepEqual(movesOf(chain), ['A->1,0', 'B->2,0']);

  // B 不动 -> A 被顶住（jammed）
  const jammed = resolveIntents(
    [{ id: 'A', x: 0, y: 0 }, { id: 'B', x: 1, y: 0 }],
    new Map([['A', { x: 1, y: 0 }]]),
    noSolid,
  );
  assert.deepEqual(jammed.moves, []);
  assert.deepEqual(blocksOf(jammed), ['A:jammed']);

  // B 想动但撞墙 -> A 连锁受阻（chain）
  const chained = resolveIntents(
    [{ id: 'A', x: 0, y: 0 }, { id: 'B', x: 1, y: 0 }],
    new Map([['A', { x: 1, y: 0 }], ['B', { x: 2, y: 0 }]]),
    (x, y) => x === 2 && y === 0,
  );
  assert.deepEqual(chained.moves, []);
  assert.deepEqual(blocksOf(chained), ['A:chain', 'B:solid']);
});

test('意图成环：环上零件全部停住', () => {
  const parts = [{ id: 'A', x: 0, y: 0 }, { id: 'B', x: 1, y: 0 }, { id: 'C', x: 1, y: 1 }];
  const intents = new Map([['A', { x: 1, y: 0 }], ['B', { x: 1, y: 1 }], ['C', { x: 0, y: 0 }]]);
  // C 想去 (0,0) 即 A 的格子，形成 A->B->C->A 的环
  const result = resolveIntents(parts, intents, noSolid);
  assert.deepEqual(result.moves, []);
  assert.deepEqual(blocksOf(result), ['A:loop', 'B:loop', 'C:loop']);
});

/* ---------------- 顺序无关性 ---------------- */

function permutations(array) {
  if (array.length <= 1) return [array];
  const out = [];
  for (let i = 0; i < array.length; i += 1) {
    for (const rest of permutations([...array.slice(0, i), ...array.slice(i + 1)])) {
      out.push([array[i], ...rest]);
    }
  }
  return out;
}

test('resolveIntents 的结果与零件遍历顺序无关', () => {
  // 混合局面：串联 + 争抢 + 被顶住 + 自由移动
  const parts = [
    { id: 'A', x: 0, y: 0 }, // -> (1,0) 跟随 B
    { id: 'B', x: 1, y: 0 }, // -> (2,0) 自由
    { id: 'C', x: 4, y: 0 }, // -> (3,0) 与 D 争抢
    { id: 'D', x: 2, y: 0 }, // -> (3,0) 与 C 争抢
    { id: 'E', x: 0, y: 2 }, // -> (0,3) 被 F 顶住
    { id: 'F', x: 0, y: 3 }, // 不动
    { id: 'G', x: 5, y: 5 }, // -> (5,6) 自由
  ];
  const intents = new Map([
    ['A', { x: 1, y: 0 }],
    ['B', { x: 2, y: 0 }],
    ['C', { x: 3, y: 0 }],
    ['D', { x: 3, y: 0 }],
    ['E', { x: 0, y: 3 }],
    ['G', { x: 5, y: 6 }],
  ]);
  const baseline = resolveIntents(parts, intents, noSolid);
  const sortMoves = (r) => r.moves.map((m) => `${m.id}:${m.to.x},${m.to.y}`).sort();
  const sortBlocks = (r) => r.blocks.map((b) => `${b.id}:${b.reason}`).sort();
  for (const perm of permutations(parts)) {
    const result = resolveIntents(perm, intents, noSolid);
    assert.deepEqual(sortMoves(result), sortMoves(baseline));
    assert.deepEqual(sortBlocks(result), sortBlocks(baseline));
  }
});

test('resolveField 的结果与零件数组顺序无关', () => {
  const parts = [
    { id: 'A', x: 5, y: 2 },
    { id: 'B', x: 5, y: 3 },
    { id: 'C', x: 2, y: 5 },
    { id: 'D', x: 8, y: 8 },
  ];
  const baseline = resolveField(makeState({ cart: { x: 5, y: 6 }, parts }));
  for (const perm of permutations(parts)) {
    const result = resolveField(makeState({ cart: { x: 5, y: 6 }, parts: perm }));
    assert.deepEqual(movesOf(result), movesOf(baseline));
    assert.deepEqual(blocksOf(result), blocksOf(baseline));
  }
});

/* ---------------- 回合推进与会话 ---------------- */

test('非法移动不消耗回合；切换极性与移动各算一回合', () => {
  const level = parseLevel({
    name: 't',
    map: `
#####
#.a.#
#.A.#
#.C.#
#####
`,
  });
  const state = createGame(level);

    const intoWall = applyAction(state, { type: 'move', dir: 'left' });
  assert.equal(intoWall.ok, true); // (2,3)->(1,3) 是地板
  const blockedByWall = applyAction(state, { type: 'move', dir: 'down' });
  assert.equal(blockedByWall.ok, false);
  assert.equal(blockedByWall.reason, 'wall');
  assert.equal(state.turn, 0);

  const toggled = applyAction(state, { type: 'toggle' });
  assert.equal(toggled.ok, true);
  assert.equal(toggled.state.polarity, POLARITY.repel);
  assert.equal(toggled.state.turn, 1);
});

test('推车不能走进零件格', () => {
  const state = makeState({ cart: { x: 2, y: 2 }, parts: [{ id: 'A', x: 2, y: 1 }] });
  const result = applyAction(state, { type: 'move', dir: 'up' });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'part');
});

test('全部零件到达目标格即胜利', () => {
  const level = parseLevel({
    name: 't',
    map: `
#####
#.a.#
#.A.#
#.C.#
#####
`,
  });
  // 初始为吸极：A 在 C 正上方，切到斥极把 A 推上目标
  const session = new Session(level);
  const r1 = session.act({ type: 'toggle' });
  assert.equal(r1.ok, true);
  assert.equal(session.state.won, true);
  // 胜利后拒绝继续行动
  assert.equal(session.act({ type: 'toggle' }).ok, false);
});

test('撤销、重开与回放', () => {
  const level = parseLevel({
    name: 't',
    map: `
#####
#a..#
#.A.#
#...#
#.C.#
#####
`,
  });
  const session = new Session(level);
  session.act({ type: 'toggle' }); // 斥：A (2,2)->(2,1)
  session.act({ type: 'move', dir: 'left' });
  assert.equal(session.state.turn, 2);
  const afterTwo = JSON.stringify(session.state);

  session.undo();
  assert.equal(session.state.turn, 1);
  assert.deepEqual(session.state.cart, { x: 2, y: 4 });

  session.act({ type: 'move', dir: 'left' });
  assert.equal(JSON.stringify(session.state), afterTwo); // 确定性

  // 回放：从头重放应得到完全一致的局面
  const expected = JSON.stringify(session.state);
  const recorder = session.beginReplay();
  assert.equal(session.state.turn, 0);
  while (recorder.hasNext()) recorder.step();
  assert.equal(JSON.stringify(session.state), expected);

  // 重开
  session.restart();
  assert.equal(session.state.turn, 0);
  assert.equal(session.history.length, 0);
});
