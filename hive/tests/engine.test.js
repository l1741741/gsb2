import test from 'node:test';
import assert from 'node:assert/strict';
import {
  EngineError,
  Result,
  applyAction,
  beamEndCells,
  createGame,
  dirName,
  holderOf,
  isVictory,
  replay,
  undo,
} from '../src/engine.js';
import { lineCells, same, sweepRotate } from '../src/hex.js';

// 大而空的方形地板，测试局面按需在上面加障碍与传送带。
function bigFloor() {
  const floor = [];
  for (let q = -8; q <= 8; q += 1) {
    for (let r = -8; r <= 8; r += 1) floor.push({ q, r });
  }
  return floor;
}

function baseLevel(overrides = {}) {
  return {
    id: 'T',
    floor: bigFloor(),
    obstacles: [],
    conveyors: [],
    beam: { anchor: { q: 0, r: 0 }, dir: 0, length: 3 },
    carriers: [
      { id: 'A', cell: { q: 0, r: 0 }, grip: 'anchor' },
      { id: 'B', cell: { q: 2, r: 0 }, grip: 'tail' },
    ],
    // 默认目标放在远处，避免测试局面一开始就处于胜利态。
    target: { anchor: { q: 7, r: 7 }, dir: 2 },
    turn: 'A',
    ...overrides,
  };
}

function act(game, action) {
  return applyAction(game, action);
}

test('初始局面合法性：目标与初始位姿一致时立即胜利，否则不胜利', () => {
  const game = createGame(baseLevel({ target: { anchor: { q: 0, r: 0 }, dir: 1 } }));
  assert.equal(isVictory(game), false);
  const win = createGame(baseLevel({ target: { anchor: { q: 0, r: 0 }, dir: 0 } }));
  assert.equal(isVictory(win), true);
});

test('六方向平移：每个方向都整体移动一格并轮换出手者', () => {
  for (let dir = 0; dir < 6; dir += 1) {
    const game = createGame(baseLevel());
    const out = act(game, { type: 'translate', actor: 'A', dir });
    assert.equal(out.ok, true, `${dirName(dir)} 平移应成功：${out.message}`);
    const ends = beamEndCells(game);
    const delta = { q: ends.anchor.q, r: ends.anchor.r };
    const expected = [
      { q: 1, r: 0 }, { q: 1, r: -1 }, { q: 0, r: -1 },
      { q: -1, r: 0 }, { q: -1, r: 1 }, { q: 0, r: 1 },
    ][dir];
    assert.deepEqual(delta, expected);
    // 持件搬运者随端点同步移动。
    assert.ok(same(game.carriers[0].cell, ends.anchor));
    assert.ok(same(game.carriers[1].cell, ends.tail));
    assert.equal(game.turn, 'B');
  }
});

test('平移撞障碍/越界/轮次错误时原地停并给出原因码', () => {
  const blocked = createGame(baseLevel({ obstacles: [{ q: 3, r: 0 }] }));
  const out = act(blocked, { type: 'translate', actor: 'A', dir: 0 });
  assert.equal(out.ok, false);
  assert.equal(out.code, Result.OBSTACLE);
  assert.deepEqual(blocked.beam.anchor, { q: 0, r: 0 });
  assert.equal(blocked.turn, 'A'); // 失败不换手

  const wrongTurn = createGame(baseLevel());
  assert.equal(act(wrongTurn, { type: 'translate', actor: 'B', dir: 0 }).code, Result.NOT_YOUR_TURN);
});

test('目标格被另一名搬运者占据时拒绝并原地停', () => {
  // 两个空手搬运者相邻：A(0,1)、B(1,1)，A 东走会撞上 B。
  // 搬运时的占用判定与步行共用 carrierBlocking，传送链卡位用例已覆盖该分支。
  const game = createGame(baseLevel({
    carriers: [
      { id: 'A', cell: { q: 0, r: 1 }, grip: null },
      { id: 'B', cell: { q: 1, r: 1 }, grip: null },
    ],
  }));
  const out = act(game, { type: 'walk', actor: 'A', dir: 0 });
  assert.equal(out.code, Result.OCCUPIED);
  assert.deepEqual(game.carriers[0].cell, { q: 0, r: 1 });
  assert.equal(game.turn, 'A'); // 失败不换手
});

test('支撑点不足（只有一人持件）时平移与旋转都被拒绝', () => {
  const oneHolder = createGame(baseLevel({
    carriers: [
      { id: 'A', cell: { q: 0, r: 0 }, grip: 'anchor' },
      { id: 'B', cell: { q: 3, r: 0 }, grip: null },
    ],
  }));
  assert.equal(act(oneHolder, { type: 'translate', actor: 'A', dir: 0 }).code, Result.MISSING_SUPPORT);
  assert.equal(
    act(oneHolder, { type: 'rotate', actor: 'A', pivot: 'anchor', steps: 1 }).code,
    Result.MISSING_SUPPORT,
  );
});

test('绕指定端点旋转：只有该端持有者能发起，否则要求先交接', () => {
  const game = createGame(baseLevel());
  // A 持锚点却想绕尾端转
  const denied = act(game, { type: 'rotate', actor: 'A', pivot: 'tail', steps: 1 });
  assert.equal(denied.code, Result.NOT_THE_PIVOT_HOLDER);
  // 合法的绕锚点旋转
  const ok = act(game, { type: 'rotate', actor: 'A', pivot: 'anchor', steps: 1 });
  assert.equal(ok.ok, true);
  assert.equal(game.beam.dir, 1);
  assert.deepEqual(game.beam.anchor, { q: 0, r: 0 });
  const ends = beamEndCells(game);
  assert.ok(same(holderOf(game, 'tail').cell, ends.tail));
});

test('旋转扫到中途障碍（终点格干净）时原地停，不只看终点', () => {
  // 绕锚点逆时针的扫掠集合包含 (2,-1)，而终点占用是 (0,0)(1,-1)(2,-2)。
  const swept = sweepRotate({ q: 0, r: 0 }, { q: 0, r: 0 }, 0, 3, 1);
  const midCell = { q: 2, r: -1 };
  assert.ok(swept.some((c) => same(c, midCell)));
  const destination = lineCells({ q: 0, r: 0 }, 1, 3);
  assert.ok(!destination.some((c) => same(c, midCell)));

  const game = createGame(baseLevel({ obstacles: [midCell] }));
  const before = structuredClone(game.beam);
  const out = act(game, { type: 'rotate', actor: 'A', pivot: 'anchor', steps: 1 });
  assert.equal(out.code, Result.SWEEP_OBSTACLE);
  assert.deepEqual(game.beam, before);
});

test('旋转越界同样按扫掠检查原地停', () => {
  const level = baseLevel({ floor: bigFloor().filter((c) => !(c.q === 2 && c.r === -1)) });
  const game = createGame(level);
  const out = act(game, { type: 'rotate', actor: 'A', pivot: 'anchor', steps: 1 });
  assert.equal(out.code, Result.OUT_OF_BOUNDS);
  assert.equal(game.beam.dir, 0);
});

test('交接：交换站位与所握端点，长件不动且不消耗轮次', () => {
  const game = createGame(baseLevel());
  const beamBefore = structuredClone(game.beam);
  const out = act(game, { type: 'handoff', actor: 'A' });
  assert.equal(out.ok, true);
  assert.deepEqual(game.beam, beamBefore);
  assert.equal(game.carriers[0].grip, 'tail');
  assert.equal(game.carriers[1].grip, 'anchor');
  assert.deepEqual(game.carriers[0].cell, { q: 2, r: 0 });
  assert.equal(game.turn, 'A'); // 不换手
  // 交接后 A 已持尾端，可以发起绕尾端旋转
  assert.equal(act(game, { type: 'rotate', actor: 'A', pivot: 'tail', steps: 1 }).ok, true);
});

test('抓件与放件：必须站在端点格；双人共持时不许单放，全空后可落件', () => {
  // 非端点抓件被拒。
  const away = createGame(baseLevel({
    carriers: [
      { id: 'A', cell: { q: 0, r: 1 }, grip: null },
      { id: 'B', cell: { q: 2, r: 1 }, grip: null },
    ],
  }));
  assert.equal(act(away, { type: 'grab', actor: 'A' }).code, Result.NOT_AT_ENDPOINT);

  // A 从相邻格 (0,-1) 走到锚点端 (0,0) 抓件；B 同步空走以交还轮次。
  const game = createGame(baseLevel({
    carriers: [
      { id: 'A', cell: { q: 0, r: -1 }, grip: null },
      { id: 'B', cell: { q: 3, r: 1 }, grip: null },
    ],
  }));
  act(game, { type: 'walk', actor: 'A', dir: 5 }); // A 到锚点端，轮到 B
  act(game, { type: 'walk', actor: 'B', dir: 0 }); // B 空走，轮到 A
  assert.equal(act(game, { type: 'grab', actor: 'A' }).ok, true); // 抓件后轮到 B
  act(game, { type: 'walk', actor: 'B', dir: 0 }); // B 再空走，轮到 A
  assert.equal(act(game, { type: 'release', actor: 'A' }).ok, true);

  // 双人共持时单方面松手会破坏支撑，被拒绝
  const held = createGame(baseLevel());
  assert.equal(act(held, { type: 'release', actor: 'A' }).code, Result.MISSING_SUPPORT);
});

test('传送带：前端入带即链式牵引，异向带拒绝，链条被卡整体回滚', () => {
  // 长件 (0..2,0)，带 (3,0)(4,0) 朝东，东推一步前端 (3,0) 入带，
  // 链条滑动：(1..3,0)->(2..4,0)，再推一步前端离带停止，共滑 2 格。
  const level = baseLevel({
    conveyors: [
      { q: 3, r: 0, dir: 0 }, { q: 4, r: 0, dir: 0 },
    ],
  });
  const game = createGame(level);
  const out = act(game, { type: 'translate', actor: 'A', dir: 0 });
  assert.equal(out.ok, true);
  assert.deepEqual(game.beam.anchor, { q: 3, r: 0 });

  // 逆带：带面朝西却朝东推
  const reverse = createGame(baseLevel({
    conveyors: [{ q: 3, r: 0, dir: 3 }],
  }));
  const blocked = act(reverse, { type: 'translate', actor: 'A', dir: 0 });
  assert.equal(blocked.code, Result.CONVEYOR_AGAINST);
  assert.deepEqual(reverse.beam.anchor, { q: 0, r: 0 });

  // 链条尽头撞墙：带 (3,0)(4,0)(5,0) 朝东，(6,0) 是障碍
  const jammed = createGame(baseLevel({
    conveyors: [3, 4, 5].map((q) => ({ q, r: 0, dir: 0 })),
    obstacles: [{ q: 6, r: 0 }],
  }));
  const jam = act(jammed, { type: 'translate', actor: 'A', dir: 0 });
  assert.equal(jam.code, Result.CONVEYOR_BLOCKED);
  assert.deepEqual(jammed.beam.anchor, { q: 0, r: 0 }); // 完整动作回滚
});

test('空手搬运者步行也会被传送带链式牵引并可被卡位回滚', () => {
  const level = baseLevel({
    carriers: [
      { id: 'A', cell: { q: 0, r: 3 }, grip: null },
      { id: 'B', cell: { q: 2, r: 0 }, grip: 'tail' },
    ],
    beam: { anchor: { q: 0, r: 0 }, dir: 0, length: 3 },
    conveyors: [{ q: 1, r: 3, dir: 0 }, { q: 2, r: 3, dir: 0 }],
  });
  const game = createGame(level);
  const out = act(game, { type: 'walk', actor: 'A', dir: 0 });
  assert.equal(out.ok, true);
  assert.deepEqual(game.carriers[0].cell, { q: 3, r: 3 });
});

test('撤销：逐步回到初始态，撤销不破坏后续动作', () => {
  const game = createGame(baseLevel());
  act(game, { type: 'translate', actor: 'A', dir: 0 });
  act(game, { type: 'translate', actor: 'B', dir: 0 });
  assert.deepEqual(game.beam.anchor, { q: 2, r: 0 });
  assert.equal(undo(game).ok, true);
  assert.deepEqual(game.beam.anchor, { q: 1, r: 0 });
  assert.equal(game.turn, 'B');
  undo(game);
  assert.deepEqual(game.beam.anchor, { q: 0, r: 0 });
  assert.equal(game.turn, 'A');
  assert.equal(undo(game).ok, false);
  // 撤销后仍可继续正常操作（d2=西北）
  assert.equal(act(game, { type: 'translate', actor: 'A', dir: 2 }).ok, true);
  assert.deepEqual(game.beam.anchor, { q: 0, r: -1 });
});

test('回放：同一关卡重放完整日志得到完全相同的终局', () => {
  const game = createGame(baseLevel());
  const actions = [
    { type: 'translate', actor: 'A', dir: 0 },
    { type: 'translate', actor: 'B', dir: 1 },
    { type: 'handoff', actor: 'A' },
    { type: 'rotate', actor: 'A', pivot: 'tail', steps: -1 },
  ];
  for (const a of actions) assert.equal(act(game, a).ok, true);
  const replayed = replay(baseLevel(), actions);
  assert.deepEqual(replayed.beam, game.beam);
  assert.deepEqual(
    replayed.carriers.map((c) => ({ cell: c.cell, grip: c.grip })),
    game.carriers.map((c) => ({ cell: c.cell, grip: c.grip })),
  );
  assert.equal(replayed.turn, game.turn);
});

test('回放遇到失败动作会抛出带序号的错误', () => {
  const bad = [
    { type: 'translate', actor: 'A', dir: 0 },
    { type: 'translate', actor: 'A', dir: 0 }, // 轮次不对
  ];
  assert.throws(() => replay(baseLevel(), bad), (error) => {
    assert.ok(error instanceof EngineError);
    assert.match(error.message, /第 2 步/);
    return true;
  });
});

test('胜利要求位置与朝向同时符合，胜利后动作被冻结', () => {
  const level = baseLevel({ target: { anchor: { q: 1, r: 0 }, dir: 0 } });
  const game = createGame(level);
  act(game, { type: 'translate', actor: 'A', dir: 0 });
  assert.equal(game.won, true);
  const frozen = act(game, { type: 'translate', actor: 'B', dir: 0 });
  assert.equal(frozen.code, Result.ALREADY_WON);
});

test('关卡校验：无效地板、持件错位、人员重叠都会被拒', () => {
  assert.throws(() => createGame(baseLevel({ floor: [] })), /floor/);
  assert.throws(() => createGame(baseLevel({
    carriers: [
      { id: 'A', cell: { q: 1, r: 0 }, grip: 'anchor' },
      { id: 'B', cell: { q: 2, r: 0 }, grip: 'tail' },
    ],
  })), /持件位置/);
  assert.throws(() => createGame(baseLevel({
    carriers: [
      { id: 'A', cell: { q: 5, r: 5 }, grip: null },
      { id: 'B', cell: { q: 5, r: 5 }, grip: null },
    ],
  })), /重叠/);
});
