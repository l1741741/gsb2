import test from 'node:test';
import assert from 'node:assert/strict';
import { GameSession } from '../src/session.js';
import {
  exportReplay,
  parseReplay,
  runReplay,
  ReplayFormatError,
  REPLAY_FORMAT,
  REPLAY_VERSION,
} from '../src/replay.js';
import { stateFingerprint } from '../src/engine.js';
import { LEVELS } from '../src/levels.js';

// 与 engine.test.js 相同的交换小关卡。
const SHAPE_LEVEL = {
  id: 'session-shape',
  name: 'session-shape',
  windows: [{ x: 1, y: 1, w: 3, h: 2 }],
  layers: [
    ['#####', '#SBX#', '#PB.#', '#####'],
    ['#####', '#...#', '#...#', '#####'],
  ],
};

const cmd = (label) => (label === 'swap' ? { type: 'swap' } : { type: 'move', dir: label });

function play(session, labels) {
  return labels.map((label) => session.apply(cmd(label)));
}

test('成功动作入历史与日志；非法动作完全不改变会话', () => {
  const session = new GameSession(SHAPE_LEVEL);
  const fp0 = session.fingerprint();
  const bad = session.apply({ type: 'move', dir: 'north' });
  assert.equal(bad.ok, false);
  assert.equal(session.commands.length, 0);
  assert.equal(session.history.length, 0);
  assert.equal(session.fingerprint(), fp0);

  const ok = session.apply(cmd('up')); // 站上交换格
  assert.equal(ok.ok, true);
  assert.equal(session.commands.length, 1);
  assert.equal(session.history.length, 1);
  assert.equal(session.state.turn, 1);
});

test('撤销回到交换前的完整状态（含回合与层），并可从同一回合继续', () => {
  const session = new GameSession(SHAPE_LEVEL);
  play(session, ['up']); // 角色到 S(1,1) 表层
  const fpAtStation = session.fingerprint();
  const turnAtStation = session.state.turn;
  assert.equal(turnAtStation, 1);

  const swapOutcome = session.apply(cmd('swap'));
  assert.equal(swapOutcome.ok, true);
  assert.equal(session.state.player.layer, 1); // 已到下层
  assert.equal(session.state.turn, 2);

  assert.equal(session.undo(), true);
  assert.equal(session.fingerprint(), fpAtStation, '撤销后状态指纹与交换前一致');
  assert.equal(session.state.turn, turnAtStation, '回合数一并回退');
  assert.equal(session.state.player.layer, 0);
  assert.deepEqual({ x: session.state.player.x, y: session.state.player.y }, { x: 1, y: 1 });
  assert.equal(session.commands.length, 1, '交换指令已从日志移除');

  // 从同一回合（第 1 回合之后）走另一条路
  const cont = session.apply(cmd('down')); // (1,1)->(1,2)
  assert.equal(cont.ok, true);
  assert.equal(session.state.turn, turnAtStation + 1);
  assert.deepEqual({ x: session.state.player.x, y: session.state.player.y }, { x: 1, y: 2 });

  // 当前日志复演必须得到同一局面
  const replay = runReplay(SHAPE_LEVEL, exportReplay(session));
  assert.equal(replay.ok, true);
  assert.equal(replay.fingerprint, session.fingerprint());
  assert.equal(replay.fingerprintMatches, true);
});

test('撤销截断被放弃的分支，回放不会走进另一局', () => {
  const session = new GameSession(SHAPE_LEVEL);
  play(session, ['up', 'swap']); // 分支 A：换层到下层
  assert.equal(session.state.player.layer, 1);

  session.undo(); // 放弃交换
  session.apply(cmd('down')); // 分支 B：从交换格下移
  assert.deepEqual(
    session.commands,
    [{ type: 'move', dir: 'up' }, { type: 'move', dir: 'down' }],
    '被撤销的 swap 不在日志中',
  );

  const replay = runReplay(SHAPE_LEVEL, exportReplay(session));
  assert.equal(replay.ok, true);
  assert.equal(replay.session.state.player.layer, 0, '回放停在分支 B，没有走进被撤销的换层');
  assert.equal(replay.fingerprint, session.fingerprint());
});

test('连续撤销可回到开局；开局时撤销返回 false', () => {
  const session = new GameSession(SHAPE_LEVEL);
  play(session, ['up', 'swap', 'up']); // 第三次动作在下层移动（(1,1)->(1,0) 是墙？）
  // 注意：交换后玩家在下层 (1,1)，up 目标 (1,0) 是边界墙 -> 该动作失败不入栈。
  assert.equal(session.commands.length, 2);
  assert.equal(session.canUndo(), true);

  assert.equal(session.undo(), true); // 撤 swap
  assert.equal(session.commands.length, 1);
  assert.equal(session.undo(), true); // 撤 up
  assert.equal(session.commands.length, 0);
  assert.equal(session.state.turn, 0);
  assert.deepEqual({ x: session.state.player.x, y: session.state.player.y, layer: 0 },
    { x: 1, y: 2, layer: 0 }); // SHAPE_LEVEL 的 P 起点
  assert.equal(session.undo(), false);
});

test('reset 清空局面、历史与日志', () => {
  const session = new GameSession(SHAPE_LEVEL);
  play(session, ['up', 'swap']);
  session.reset();
  assert.equal(session.state.turn, 0);
  assert.equal(session.history.length, 0);
  assert.equal(session.commands.length, 0);
  assert.equal(session.canUndo(), false);
});

test('可从指令日志恢复会话，且恢复后仍能逐步撤销', () => {
  const commands = [{ type: 'move', dir: 'up' }, { type: 'swap' }];
  const restored = new GameSession(SHAPE_LEVEL, { commands });
  assert.equal(restored.state.player.layer, 1);
  assert.equal(restored.commands.length, 2);
  assert.equal(restored.history.length, 2);
  assert.equal(restored.undo(), true);
  assert.equal(restored.state.player.layer, 0);
  assert.equal(restored.commands.length, 1);
});

test('回放检测分歧：日志混入交换后无法执行的步骤', () => {
  const replayData = {
    format: REPLAY_FORMAT,
    version: REPLAY_VERSION,
    levelId: SHAPE_LEVEL.id,
    commands: [{ type: 'move', dir: 'up' }, { type: 'swap' }, { type: 'swap' }],
  };
  const result = runReplay(SHAPE_LEVEL, replayData);
  assert.equal(result.ok, false);
  assert.equal(result.divergenceAt, 2);
  assert.equal(result.steps[2].reason, 'no-station', '换层后脚下（下层）没有交换格');
});

test('回放格式校验与关卡匹配', () => {
  assert.throws(() => parseReplay('not-json{'), SyntaxError);
  assert.throws(() => parseReplay({ format: 'other', version: 1, levelId: 'x', commands: [] }),
    ReplayFormatError, /格式标识/);
  assert.throws(() => parseReplay({ format: REPLAY_FORMAT, version: 99, levelId: 'x', commands: [] }),
    ReplayFormatError, /版本/);
  assert.throws(() => parseReplay({ format: REPLAY_FORMAT, version: REPLAY_VERSION, commands: [] }),
    ReplayFormatError, /levelId/);
  assert.throws(() => parseReplay({
    format: REPLAY_FORMAT, version: REPLAY_VERSION, levelId: 'x', commands: [{ type: 'wait' }],
  }), ReplayFormatError, /指令类型未知/);
  assert.throws(() => runReplay(SHAPE_LEVEL, {
    format: REPLAY_FORMAT, version: REPLAY_VERSION, levelId: 'different-level', commands: [],
  }), ReplayFormatError, /属于关卡/);
});

test('导出的回放 JSON 可离线往返，逐步指纹与实走一致', () => {
  const session = new GameSession(LEVELS[0]);
  const seq = ['down', 'down', 'right', 'swap', 'down', 'down', 'right', 'right',
    'right', 'right', 'right', 'swap', 'down', 'right'];
  play(session, seq);
  assert.equal(session.state.turn, seq.length);

  const json = JSON.stringify(exportReplay(session));
  const parsed = parseReplay(json);
  assert.equal(parsed.format, REPLAY_FORMAT);
  const result = runReplay(LEVELS[0], parsed);
  assert.equal(result.ok, true);
  assert.equal(result.fingerprint, session.fingerprint());
  assert.equal(result.fingerprintMatches, true);
  assert.equal(result.replay.summary.won, true);
});

test('同一指令序列在两个独立会话上逐拍得到相同指纹（确定性）', () => {
  const seq = ['down', 'down', 'down', 'right', 'up', 'swap', 'left', 'right'];
  const a = new GameSession(LEVELS[1]);
  const b = new GameSession(LEVELS[1]);
  const fpsA = [a.fingerprint()];
  const fpsB = [b.fingerprint()];
  for (const label of seq) {
    a.apply(cmd(label));
    b.apply(cmd(label));
    fpsA.push(a.fingerprint());
    fpsB.push(b.fingerprint());
  }
  assert.deepEqual(fpsA, fpsB);
});

test('状态指纹对层归属敏感（另一局不会被误判为同一局面）', () => {
  const session = new GameSession(SHAPE_LEVEL);
  play(session, ['up']);
  const atStation = session.fingerprint();
  session.apply(cmd('swap'));
  assert.notEqual(session.fingerprint(), atStation);
  assert.ok(stateFingerprint(session.state).includes('"layer":1'));
});
