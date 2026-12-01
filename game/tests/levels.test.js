import test from 'node:test';
import assert from 'node:assert/strict';
import { Session, applyAction, createGame, parseLevel, resolveField } from '../src/engine.js';
import { LEVELS } from '../src/levels.js';
import { solve } from './solver.js';

test('两个关卡都可解', () => {
  assert.equal(LEVELS.length, 2);
  for (const level of LEVELS) {
    const result = solve(level);
    assert.equal(result.solved, true, `${level.name} 不可解`);
    assert.ok(result.moves <= 40, `${level.name} 解过长: ${result.moves}`);

    // 把求解路径在 Session 里重放一遍，必须以胜利收场
    const session = new Session(level);
    for (const action of result.path) {
      const r = session.act(action);
      assert.equal(r.ok, true, `${level.name} 回放失败`);
    }
    assert.equal(session.state.won, true, `${level.name} 按解路径走完未胜利`);
  }
});

/* ---------------- 对称局面 ---------------- */

// 左右镜像对称：A(1,3) <-> B(5,3)，b(2,1) <-> a(4,1)，推车居中。
const SYM = parseLevel({
  name: '对称测试',
  map: `
#######
#.b.a.#
#.....#
#A.C.B#
#.....#
#.....#
#######
`,
});

const MIRROR_X = 6; // width - 1

function normalize(state) {
  return JSON.stringify({
    cart: state.cart,
    polarity: state.polarity,
    parts: state.parts.map((p) => [p.id, p.x, p.y]).sort(),
  });
}

/** 镜像变换：x 翻转，零件 A<->B（目标也随之互换）。 */
function mirror(state) {
  const swap = { A: 'B', B: 'A' };
  return {
    ...state,
    cart: { x: MIRROR_X - state.cart.x, y: state.cart.y },
    parts: state.parts.map((p) => ({ id: swap[p.id] ?? p.id, x: MIRROR_X - p.x, y: p.y })),
  };
}

test('对称局面：镜像的动作产生镜像的结果', () => {
  const base = createGame(SYM);
  assert.equal(normalize(mirror(base)), normalize(base), '初始局面应当自身镜像对称');

  const pairs = [
    [{ type: 'move', dir: 'left' }, { type: 'move', dir: 'right' }],
    [{ type: 'toggle' }, { type: 'toggle' }],
    [{ type: 'move', dir: 'up' }, { type: 'move', dir: 'up' }],
  ];
  for (const [actionA, actionB] of pairs) {
    const ra = applyAction(base, actionA);
    const rb = applyAction(base, actionB);
    assert.equal(ra.ok, rb.ok, `动作 ${JSON.stringify(actionA)} 镜像结果不一致`);
    if (ra.ok) {
      assert.equal(
        normalize(mirror(ra.state)),
        normalize(rb.state),
        `动作 ${JSON.stringify(actionA)} 后局面不镜像对称`,
      );
    }
  }
});

test('对称局面：磁力结算结果镜像对称且与零件顺序无关', () => {
  const state = createGame(SYM);
  const result = resolveField(state);

  // A 与 B 的移动应当互为镜像
  const moveA = result.moves.find((m) => m.id === 'A');
  const moveB = result.moves.find((m) => m.id === 'B');
  assert.ok(moveA && moveB, '对称局面下 A 和 B 都应受力');
  assert.equal(MIRROR_X - moveA.to.x, moveB.to.x);
  assert.equal(moveA.to.y, moveB.to.y);

  // 交换零件数组顺序，结算结果不变
  const swapped = { ...state, parts: [...state.parts].reverse() };
  const result2 = resolveField(swapped);
  const key = (r) => JSON.stringify({
    moves: r.moves.map((m) => [m.id, m.to.x, m.to.y]).sort(),
    blocks: r.blocks.map((b) => [b.id, b.reason]).sort(),
  });
  assert.equal(key(result2), key(result));
});

test('对称局面：对称动作序列全程保持对称', () => {
  // 先吸后斥再吸：每一步后局面都应保持镜像对称
  const session = new Session(SYM);
  for (const action of [
    { type: 'toggle' },
    { type: 'toggle' },
    { type: 'move', dir: 'up' },
    { type: 'move', dir: 'down' },
  ]) {
    const r = session.act(action);
    assert.equal(r.ok, true);
    assert.equal(
      normalize(mirror(session.state)),
      normalize(session.state),
      `动作 ${JSON.stringify(action)} 后失去对称性`,
    );
  }
});
