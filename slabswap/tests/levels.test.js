import test from 'node:test';
import assert from 'node:assert/strict';
import { LEVELS } from '../src/levels.js';
import { parseLevel, isWon, doorIsOpen } from '../src/engine.js';
import { solveLevel } from '../src/solver.js';
import { GameSession } from '../src/session.js';
import { exportReplay, runReplay } from '../src/replay.js';

const toCommands = (labels) => labels.map((label) => (
  label === 'swap' ? { type: 'swap' } : { type: 'move', dir: label }
));

// 人工设计、与关卡提示叙事一致的固定通关序列（已用引擎逐条验证）。
const HAND_SOLUTIONS = {
  'level-1-relay': [
    'down', 'down', 'right', 'swap',
    'down', 'down', 'down', 'right', 'right', 'right', 'right', 'right', 'up', 'swap',
    'down', 'right',
  ],
  'level-2-weight': [
    'down', 'down', 'down', 'down', 'down', 'right', 'swap',
    'left', 'up', 'up', 'up', 'up',
    'right', 'right', 'right',
    'up', 'right', 'down', 'down',
    'left', 'down', 'down', 'down', 'down', 'swap',
    'right', 'up', 'up', 'up', 'right', 'right', 'down', 'down', 'right', 'right', 'right',
  ],
};

test('两道原创关卡结构合法：窗口、交换格、门与机关齐备', () => {
  assert.equal(LEVELS.length, 2);
  for (const def of LEVELS) {
    const level = parseLevel(def);
    assert.ok(level.windows.length >= 2, `${def.name} 至少两个交换窗口`);
    assert.ok(level.stations.length >= 2, `${def.name} 至少两个交换格`);
    for (const station of level.stations) {
      assert.ok(station.windowId >= 0 && station.windowId < level.windows.length);
    }
    assert.ok(level.exits.length >= 1);
    assert.ok(level.playerStart);
  }
  // 第二关确实包含跨层门与下层重量机关
  const level2 = parseLevel(LEVELS[1]);
  assert.ok(level2.doors.some((d) => d.layer === 0 && d.id === 'a'), '第二关表层有门 A');
  assert.ok(level2.plates.some((p) => p.layer === 1 && p.id === 'a'), '第二关下层有机关 a');
});

test('BFS 求解器能为每道关卡找到通关路径，且路径复演一致', () => {
  for (const def of LEVELS) {
    const solved = solveLevel(def);
    assert.equal(solved.ok, true, `${def.name} 应可求解：${solved.reason ?? ''}`);
    assert.ok(solved.commands.length > 0);

    const session = new GameSession(def);
    for (const command of solved.commands) {
      const outcome = session.apply(command);
      assert.equal(outcome.ok, true, `求解路径指令 ${JSON.stringify(command)} 应合法：${outcome.reason}`);
    }
    assert.equal(isWon(session.level, session.state), true, `${def.name} 求解路径应到达出口`);

    const replay = runReplay(def, exportReplay(session));
    assert.equal(replay.ok, true);
    assert.equal(replay.fingerprintMatches, true);
  }
});

for (const def of LEVELS) {
  test(`固定解法通关「${def.name}」且回放与实走一致`, () => {
    const labels = HAND_SOLUTIONS[def.id];
    assert.ok(labels, `缺少 ${def.id} 的固定解法`);
    const session = new GameSession(def);
    labels.forEach((label, index) => {
      const outcome = session.apply(toCommands([label])[0]);
      assert.equal(outcome.ok, true,
        `第 ${index + 1} 步 ${label} 应成功，实际 ${outcome.reason}${outcome.conflicts ? `：${JSON.stringify(outcome.conflicts)}` : ''}`);
    });
    assert.equal(isWon(session.level, session.state), true);
    assert.equal(session.state.turn, labels.length);

    const replay = runReplay(def, exportReplay(session));
    assert.equal(replay.ok, true);
    assert.equal(replay.fingerprint, session.fingerprint());
    assert.equal(replay.replay.summary.won, true);
  });
}

test('第二关核心机制：箱子留守下层压住机关，玩家穿过跨层开启的门', () => {
  const def = LEVELS[1];
  const level = parseLevel(def);
  const doorA = level.doors.find((d) => d.id === 'a');
  const plateA = level.plates.find((p) => p.id === 'a');
  const session = new GameSession(def);

  const crossedDoorStates = [];
  let boxOnPlate = false;
  for (const label of HAND_SOLUTIONS[def.id]) {
    const outcome = session.apply(toCommands([label])[0]);
    assert.equal(outcome.ok, true, `${label} 失败：${outcome.reason}`);
    const p = session.state.player;
    if (p.layer === doorA.layer && p.x === doorA.x && p.y === doorA.y) {
      crossedDoorStates.push({ turn: session.state.turn, open: doorIsOpen(level, session.state, doorA) });
    }
    const box = session.state.boxes[0];
    if (box.layer === plateA.layer && box.x === plateA.x && box.y === plateA.y) boxOnPlate = true;
  }

  // 玩家确实经过表层门 A，且经过时门由下层箱子保持开启
  assert.ok(crossedDoorStates.length >= 1, '通关路径应穿过门 A');
  assert.ok(crossedDoorStates.every((s) => s.open), '穿过门时门必须处于开启状态');
  assert.ok(boxOnPlate, '过程中箱子应被推上下层机关 a');
  const finalBox = session.state.boxes[0];
  assert.deepEqual({ x: finalBox.x, y: finalBox.y, layer: finalBox.layer },
    { x: plateA.x, y: plateA.y, layer: plateA.layer },
    '通关时重量箱子仍留在另一层（下层）压住机关');
  assert.equal(doorIsOpen(level, session.state, doorA), true);

  // 对照：若把箱子从机关上移走（同坐标改到表层），门必须关闭——跨层占用不匹配
  const mismatched = {
    ...session.state,
    boxes: [{ ...finalBox, layer: 0 }],
  };
  assert.equal(doorIsOpen(level, mismatched, doorA), false, '箱子在同坐标但位于表层时不压下层机关');
});

test('第一关的两次交换都真实发生层切换，最终玩家在表层出口', () => {
  const def = LEVELS[0];
  const session = new GameSession(def);
  let swaps = 0;
  let layerAfterFirstSwap = null;
  for (const label of HAND_SOLUTIONS[def.id]) {
    session.apply(toCommands([label])[0]);
    if (label === 'swap') {
      swaps += 1;
      if (swaps === 1) layerAfterFirstSwap = session.state.player.layer;
    }
  }
  assert.equal(swaps, 2);
  assert.equal(layerAfterFirstSwap, 1, '第一次交换把角色送到下层');
  assert.equal(session.state.player.layer, 0, '第二次交换回到表层');
  assert.equal(isWon(session.level, session.state), true);
});
