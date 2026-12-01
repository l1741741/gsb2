/**
 * 确定性回放测试：
 * - 同一动作日志多次重放得到逐帧深相等的状态；
 * - 回放 JSON 序列化/解析往返一致，非法输入报错；
 * - 会话日志可导出为 ReplayLog 并被 runReplay 复现；
 * - 回放帧包含初始帧与每条动作后的帧。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { LEVEL_1, LEVEL_2, L1_SOLUTION, L2_SOLUTION, getLevel } from '../src/engine/levels.ts';
import { runReplay, serializeReplay, parseReplayText, logFromSession } from '../src/engine/replay.ts';
import { GameSession } from '../src/engine/session.ts';

test('L1 回放确定性：两次重放逐帧状态深相等，且末帧通关', () => {
  const r1 = runReplay(LEVEL_1, L1_SOLUTION);
  const r2 = runReplay(LEVEL_1, structuredClone(L1_SOLUTION));
  assert.ok(r1.ok && r2.ok);
  assert.equal(r1.frames.length, L1_SOLUTION.length + 1);
  assert.equal(r2.frames.length, r1.frames.length);
  for (let i = 0; i < r1.frames.length; i += 1) {
    assert.deepEqual(r1.frames[i]!.state, r2.frames[i]!.state, `帧 ${i} 不一致`);
  }
  assert.equal(r1.finalState.status, 'won');
  // 每帧步数等于帧序号（内置方案全部成功）
  r1.frames.forEach((f, i) => assert.equal(f.state.steps, i));
});

test('L2 回放同样确定且可从导出的 JSON 文本重建', () => {
  const run = runReplay(LEVEL_2, L2_SOLUTION);
  assert.ok(run.ok);
  const log = logFromSession(LEVEL_2, L2_SOLUTION, '关卡二方案');
  const text = serializeReplay(log);
  const parsed = parseReplayText(text);
  assert.equal(parsed.levelId, LEVEL_2.id);
  assert.equal(parsed.name, '关卡二方案');
  assert.deepEqual(parsed.actions, L2_SOLUTION);
  const replayed = runReplay(getLevel(parsed.levelId), parsed.actions);
  assert.ok(replayed.ok);
  assert.deepEqual(replayed.finalState, run.finalState);
});

test('parseReplayText 拒绝非法 JSON 与缺字段内容', () => {
  assert.throws(() => parseReplayText('not json'), /JSON/);
  assert.throws(() => parseReplayText('{"levelId":"x"}'), /actions/);
  assert.throws(() => parseReplayText('{"actions":[]}'), /levelId/);
  assert.throws(() => parseReplayText('{"levelId":"x","actions":[{"noKind":1}]}'), /动作格式/);
});

test('玩家会话的真实日志可导出并逐帧复现其对局结果（含中途失败不入库）', () => {
  const session = new GameSession(LEVEL_1);
  // 若干成功动作
  session.dispatch(L1_SOLUTION[0]!); // lower A
  session.dispatch(L1_SOLUTION[1]!); // grab
  // 一条必然失败的指令（高度/碰撞无关：空 B 落放）
  const failed = session.dispatch({ kind: 'release', crane: 'B' });
  assert.equal(failed.ok, false);
  session.dispatch(L1_SOLUTION[2]!); // move A -1
  assert.equal(session.log.length, 3); // 失败动作不在日志里

  const log = logFromSession(LEVEL_1, session.log, '玩家片段');
  const replay = runReplay(LEVEL_1, log.actions);
  assert.ok(replay.ok);
  assert.deepEqual(replay.finalState, session.state);

  // 撤销后日志与状态一致地回退
  session.undo();
  assert.equal(session.log.length, 2);
  const replayAfterUndo = runReplay(LEVEL_1, session.log);
  assert.deepEqual(replayAfterUndo.finalState, session.state);
});

test('回放遇到非法动作时报告位置且保留已产生的帧', () => {
  const run = runReplay(LEVEL_1, [
    { kind: 'lower', crane: 'A' },
    { kind: 'release', crane: 'B' }, // B 空钩 → 失败，位于第 2 条（index 1）
  ]);
  assert.equal(run.ok, false);
  assert.equal(run.failure?.index, 1);
  assert.equal(run.failure?.result.code, 'CRANE_EMPTY');
  assert.equal(run.frames.length, 2); // 初始帧 + 第一条成功帧
});
