import test from 'node:test';
import assert from 'node:assert/strict';
import {
  Result,
  applyAction,
  createGame,
  isVictory,
  replay,
  restart,
  undo,
} from '../src/engine.js';
import { LEVELS, SOLUTIONS, getLevel } from '../src/levels.js';
import { key } from '../src/hex.js';

test('两关都能通过构造校验，且解题脚本逐动作成功、终局胜利', () => {
  for (const level of LEVELS) {
    const game = createGame(level);
    SOLUTIONS[level.id].forEach((action, index) => {
      const out = applyAction(game, action);
      assert.equal(out.ok, true, `${level.id} 第 ${index + 1} 步失败：${out.message}`);
    });
    assert.equal(isVictory(game), true, `${level.id} 解题脚本结束时应胜利`);
    assert.equal(game.beam.anchor.q, level.target.anchor.q);
    assert.equal(game.beam.anchor.r, level.target.anchor.r);
    assert.equal(game.beam.dir, level.target.dir);
  }
});

test('L1：传送带链式牵引——第二次东推一次跨越多格', () => {
  const game = createGame(getLevel('L1'));
  applyAction(game, { type: 'translate', actor: 'A', dir: 0 });
  assert.deepEqual(game.beam.anchor, { q: 1, r: 0 });
  const slide = applyAction(game, { type: 'translate', actor: 'B', dir: 0 });
  assert.equal(slide.ok, true);
  assert.match(slide.message, /传送/);
  // 手动 1 格到锚点 2，前端 (4,0) 入带后链滑 3 格，锚点最终 5。
  assert.deepEqual(game.beam.anchor, { q: 5, r: 0 });
});

test('L1：位置对齐但朝向错误时不算胜利', () => {
  const game = replay(getLevel('L1'), SOLUTIONS.L1.slice(0, -1));
  assert.equal(game.beam.anchor.q, 9);
  assert.equal(game.beam.anchor.r, 0);
  assert.notEqual(game.beam.dir, getLevel('L1').target.dir);
  assert.equal(isVictory(game), false);
});

test('L1：封墙 (12,0) 前持续东推最终被障碍挡住且原地停', () => {
  const game = createGame(getLevel('L1'));
  let last;
  for (let i = 0; i < 12; i += 1) {
    const actor = game.turn;
    last = applyAction(game, { type: 'translate', actor, dir: 0 });
    if (!last.ok) break;
  }
  assert.equal(last.ok, false);
  assert.equal(last.code, Result.OBSTACLE);
});

test('L2：锚点端两个旋转方向都无法达成目标（撞墙或朝向不符），必须交接', () => {
  const ccw = createGame(getLevel('L2'));
  const ccwOut = applyAction(ccw, { type: 'rotate', actor: 'A', pivot: 'anchor', steps: 1 });
  assert.equal(ccwOut.ok, false);
  assert.equal(ccwOut.code, Result.SWEEP_OBSTACLE);

  const cw = createGame(getLevel('L2'));
  const cwOut = applyAction(cw, { type: 'rotate', actor: 'A', pivot: 'anchor', steps: -1 });
  assert.equal(cwOut.ok, true);
  assert.equal(isVictory(cw), false); // 能转，但位置/朝向都不是目标

  // 不交接时 A 不持尾端，绕尾端旋转被规则拒绝
  const noHand = createGame(getLevel('L2'));
  assert.equal(
    applyAction(noHand, { type: 'rotate', actor: 'A', pivot: 'tail', steps: 1 }).code,
    Result.NOT_THE_PIVOT_HOLDER,
  );
});

test('L2：西向传送链尽头撞墙，长件整体回滚（物件过长、远端被卡）', () => {
  const game = createGame(getLevel('L2'));
  const before = structuredClone(game.beam);
  const out = applyAction(game, { type: 'translate', actor: 'A', dir: 3 });
  assert.equal(out.code, Result.CONVEYOR_BLOCKED);
  assert.deepEqual(game.beam, before);
  assert.deepEqual(game.carriers.map((c) => c.cell), [
    { q: 0, r: 0 }, { q: 2, r: 0 },
  ]);
});

test('L2：南侧传送带对步行搬运者同样链式作用，封墙处整动作回滚', () => {
  // 构造 A 空手站在南侧走廊 (1,3) 的局面（长件落在北侧不动）。
  const custom = createGame({
    ...getLevel('L2'),
    id: 'L2-walk',
    carriers: [
      { id: 'A', cell: { q: 1, r: 3 }, grip: null },
      { id: 'B', cell: { q: 3, r: 1 }, grip: null },
    ],
  });
  const out = applyAction(custom, { type: 'walk', actor: 'A', dir: 0 });
  assert.equal(out.code, Result.CONVEYOR_BLOCKED);
  assert.deepEqual(custom.carriers[0].cell, { q: 1, r: 3 });
});

test('重开回到初始态，且与回放同一日志的终局一致', () => {
  const game = replay(getLevel('L1'), SOLUTIONS.L1);
  assert.equal(isVictory(game), true);
  const fresh = restart(getLevel('L1'));
  assert.deepEqual(fresh.beam, createGame(getLevel('L1')).beam);
  assert.equal(fresh.log.length, 0);
  assert.equal(fresh.history.length, 0);
  const replayed = replay(getLevel('L1'), SOLUTIONS.L1);
  assert.deepEqual(replayed.beam, game.beam);
});

test('撤销可完整撤回解题过程，撤回后重放仍胜利（回放与撤销互操作）', () => {
  const game = createGame(getLevel('L2'));
  for (const action of SOLUTIONS.L2) applyAction(game, action);
  assert.equal(game.won, true);
  while (undo(game).ok) { /* 撤回全部 */ }
  assert.equal(game.beam.anchor.q, 0);
  assert.equal(game.beam.anchor.r, 0);
  assert.equal(game.beam.dir, 0);
  const again = replay(getLevel('L2'), SOLUTIONS.L2);
  assert.equal(isVictory(again), true);
});

test('关卡地板、障碍、传送带数据自洽：障碍在地板内，传送带不与障碍重叠', () => {
  for (const level of LEVELS) {
    const floorKeys = new Set(level.floor.map((c) => key(c.q, c.r)));
    for (const o of level.obstacles) {
      assert.ok(floorKeys.has(key(o.q, o.r)), `${level.id} 障碍应位于地板格上`);
    }
    const obstacleKeys = new Set(level.obstacles.map((c) => key(c.q, c.r)));
    for (const c of level.conveyors) {
      assert.ok(floorKeys.has(key(c.q, c.r)), `${level.id} 传送带应位于地板格上`);
      assert.ok(!obstacleKeys.has(key(c.q, c.r)), `${level.id} 传送带与障碍重叠`);
    }
  }
});
