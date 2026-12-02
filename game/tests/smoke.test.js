import test from 'node:test';
import assert from 'node:assert/strict';
import { GameSession, replay } from '../src/session.js';
import { deadlockLevel, levels, passingLevel, signalLevel, tailLevel } from '../src/levels.js';

// 无头模拟演示界面的完整交互序列：每个关卡都能在纯数据层面走通关键操作。
test('全部关卡可构造会话并给出合法的下一回合预览', () => {
  for (const level of levels) {
    const session = new GameSession(level);
    const plan = session.previewTurn();
    assert.equal(plan.turn, 0);
    assert.ok(Array.isArray(plan.moves));
    assert.ok(Array.isArray(plan.waits));
    // 预览不改变状态
    assert.equal(session.state.turn, 0);
  }
});

test('信号关：模拟点击信号机放绿后通关，且可重放', () => {
  const session = new GameSession(signalLevel);
  session.commitTurn(); // a1->a2，到红灯前
  assert.equal(session.applyControl('signal', 'sig-a2', 'green').ok, true);
  while (!session.won && session.state.turn < 10) session.commitTurn();
  assert.equal(session.won, true);
  assert.equal(replay(signalLevel, session.log).won, true);
});

test('车尾关：两节车通过岔道期间扳道始终被拒，离身后才允许', () => {
  const session = new GameSession(tailLevel);
  // 车身压着岔尖的前两回合扳道都失败
  for (let i = 0; i < 2; i += 1) {
    const denied = session.applyControl('switch', 'sw', 'b');
    assert.equal(denied.ok, false);
    assert.equal(denied.reason, 'switch-occupied');
    session.commitTurn();
  }
  // 车尾离开后扳道成功，且不影响车辆既占格子
  const before = JSON.stringify(session.state.vehicles[0].cells);
  assert.equal(session.applyControl('switch', 'sw', 'b').ok, true);
  assert.equal(JSON.stringify(session.state.vehicles[0].cells), before);
});

test('对向冲突关：放绿产生对向拦截，重开能回到初始信号位', () => {
  const session = new GameSession(deadlockLevel);
  session.applyControl('signal', 'sig-east', 'green');
  session.applyControl('signal', 'sig-west-start', 'green');
  session.applyControl('signal', 'sig-west', 'green');
  session.commitTurn();
  const conflict = session.previewTurn();
  assert.deepEqual(conflict.waits.map((w) => w.reason).sort(), ['head-on', 'head-on']);

  session.restart();
  assert.equal(session.state.signalStates.get('sig-west'), 'red');
  assert.equal(session.state.turn, 0);
  // 重开后日志仍可重放回重开前的最后状态序列而不报错
  assert.doesNotThrow(() => replay(deadlockLevel, session.log));
});

test('会车关：模拟完整调度脚本通关，撤销回合后状态可回退', () => {
  const session = new GameSession(passingLevel);
  session.commitTurn();
  session.commitTurn();
  session.applyControl('switch', 'n2', 's');
  session.applyControl('switch', 'n4', 's');
  session.applyControl('signal', 'sig-east', 'green');
  for (let i = 0; i < 4; i += 1) session.commitTurn();
  assert.equal(session.won, true);

  const turnAtWin = session.state.turn;
  session.undoTurn();
  assert.equal(session.state.turn, turnAtWin - 1);
  assert.equal(session.won, false);
});
