import test from 'node:test';
import assert from 'node:assert/strict';
import { getLevel, LEVELS } from '../src/engine/levels.js';
import { GameSession } from '../src/engine/session.js';
import {
  REPLAY_FORMAT,
  REPLAY_VERSION,
  parseReplay,
  runReplay,
  replayFileName,
  ReplayFormatError,
} from '../src/engine/replay.js';

test('回放导出包含格式标识、关卡 id 与指令序列', () => {
  const level = getLevel('L1');
  const session = new GameSession(level);
  session.apply(level.demo[0]);
  const replay = session.toReplay();
  assert.equal(replay.format, REPLAY_FORMAT);
  assert.equal(replay.version, REPLAY_VERSION);
  assert.equal(replay.levelId, 'L1');
  assert.equal(replay.commands.length, 1);
  assert.equal(replay.summary.turns, 1);
});

test('parseReplay 拒绝错误格式、错误版本与缺失字段', () => {
  assert.throws(() => parseReplay(JSON.stringify({ format: 'nope', version: 1 })), ReplayFormatError);
  assert.throws(
    () => parseReplay({ format: REPLAY_FORMAT, version: 99, levelId: 'L1', commands: [] }),
    /版本/,
  );
  assert.throws(
    () => parseReplay({ format: REPLAY_FORMAT, version: REPLAY_VERSION, commands: [] }),
    /levelId/,
  );
  assert.throws(
    () => parseReplay({ format: REPLAY_FORMAT, version: REPLAY_VERSION, levelId: 'L1', commands: {} }),
    /commands/,
  );
  assert.throws(() => parseReplay('{不是json'), SyntaxError);
});

test('回放绑定关卡：在错误关卡上重放被拒绝', () => {
  const l1 = getLevel('L1');
  const l2 = getLevel('L2');
  const session = new GameSession(l1);
  for (const cmd of l1.demo) session.apply(cmd);
  const replay = session.toReplay();
  assert.throws(() => runReplay(l2, replay), /属于关卡 L1/);
});

test('篡改回放指令（加入非法动作）时重放报告失败且不产生通关', () => {
  const level = getLevel('L1');
  const replay = parseReplay({
    format: REPLAY_FORMAT,
    version: REPLAY_VERSION,
    levelId: 'L1',
    commands: [
      { t: 'move', team: 'A', dir: 'W' }, // 甲组出生 (1,2)，向西到 (0,2) 合法……
    ],
  });
  // 用一条确定非法的指令：把不存在的小队写进去。
  replay.commands[0] = { t: 'move', team: 'GHOST', dir: 'E' };
  const result = runReplay(level, replay);
  assert.equal(result.ok, false);
  assert.equal(result.results[0].ok, false);
  assert.equal(result.results[0].error.code, 'UNKNOWN_TEAM');
  assert.equal(result.session.state.turn, 0);
});

test('撤销后的导出只包含当前有效指令序列（可作为干净回放）', () => {
  const level = getLevel('L1');
  const session = new GameSession(level);
  session.apply(level.demo[0]); // 甲组第一步移动：(1,2)->(1,3)
  session.apply({ t: 'move', team: 'B', dir: 'N' }); // 乙组从 (1,4) 向北到电池车格 (1,3)
  const before = session.commands.length;
  session.undo(); // 撤销乙组移动
  assert.equal(session.commands.length, before - 1);
  const replay = session.toReplay();
  const rerun = runReplay(level, replay);
  assert.equal(rerun.ok, true);
  assert.equal(rerun.session.state.turn, 1);
  assert.deepEqual(
    rerun.session.state.teams.find((t) => t.id === 'B').x,
    1,
  );
  assert.deepEqual(
    rerun.session.state.teams.find((t) => t.id === 'B').y,
    4,
  );
});

test('replayFileName 生成带关卡与时间戳的文件名', () => {
  const name = replayFileName({ levelId: 'L3' }, new Date(2026, 0, 2, 3, 4));
  assert.match(name, /^replay-L3-20260102-0304\.json$/);
});

test('所有关卡的 demo 回放都能通过 runReplay 完整复现', () => {
  for (const level of LEVELS) {
    const session = new GameSession(level);
    for (const cmd of level.demo) session.apply(cmd);
    const result = runReplay(level, session.toReplay());
    assert.equal(result.ok, true, `${level.id} 回放重放存在失败指令`);
    assert.equal(result.session.state.status, 'won', `${level.id} 回放应通关`);
    assert.equal(result.session.state.turn, level.demo.length);
  }
});
