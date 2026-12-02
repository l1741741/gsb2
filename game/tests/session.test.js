import test from 'node:test';
import assert from 'node:assert/strict';
import { GameSession, replay } from '../src/session.js';
import { deadlockLevel, passingLevel, signalLevel, tailLevel } from '../src/levels.js';

function snapshot(session) {
  return JSON.stringify({
    turn: session.state.turn,
    switches: [...session.state.switchPositions.entries()],
    signals: [...session.state.signalStates.entries()],
    vehicles: session.state.vehicles.map((v) => ({ id: v.id, cells: v.cells, nextIndex: v.nextIndex, finished: v.finished })),
  });
}

test('控制动作可撤销，非法动作不进栈也不改状态', () => {
  const session = new GameSession(signalLevel);
  assert.equal(session.state.signalStates.get('sig-a2'), 'red');

  assert.equal(session.applyControl('signal', 'sig-a2', 'green').ok, true);
  assert.equal(session.state.signalStates.get('sig-a2'), 'green');
  assert.equal(session.undoControl().ok, true);
  assert.equal(session.state.signalStates.get('sig-a2'), 'red');

  const bad = session.applyControl('signal', 'nope', 'green');
  assert.equal(bad.ok, false);
  assert.equal(session.undoControl().ok, false, '非法动作没有可撤销内容');
});

test('提交回合后无法撤销控制，整回合撤销恢复提交前快照', () => {
  const session = new GameSession(signalLevel);
  session.applyControl('signal', 'sig-a2', 'green');
  session.commitTurn();

  assert.equal(session.undoControl().ok, false, '回合已提交，控制栈已清空');
  assert.equal(session.state.turn, 1);
  assert.equal(session.state.vehicles[0].cells[0], 'a2');

  assert.equal(session.undoTurn().ok, true);
  assert.equal(session.state.turn, 0);
  assert.deepEqual(session.state.vehicles[0].cells, ['a1']);
  assert.equal(session.state.signalStates.get('sig-a2'), 'green', '撤销恢复的是提交前的信号位');
});

test('车尾占路期间扳岔道被拒绝，控制日志不记录该动作', () => {
  const session = new GameSession(tailLevel);
  const result = session.applyControl('switch', 'sw', 'b');
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'switch-occupied');
  assert.equal(session.state.switchPositions.get('sw'), 't3');
  assert.deepEqual(session.controlStack, []);
});

test('重开只依赖关卡数据，回到初始局面且日志可追溯', () => {
  const session = new GameSession(deadlockLevel);
  session.applyControl('signal', 'sig-east', 'green');
  session.applyControl('signal', 'sig-west-start', 'green');
  session.applyControl('signal', 'sig-west', 'green');
  session.commitTurn();
  assert.equal(session.state.turn, 1);

  session.restart();
  assert.equal(session.state.turn, 0);
  assert.equal(session.state.signalStates.get('sig-east'), 'red');
  assert.equal(session.state.signalStates.get('sig-west'), 'red');
  assert.deepEqual(session.state.vehicles.map((v) => v.cells[0]), ['d1', 'd4']);
  assert.equal(session.controlStack.length, 0);
  assert.equal(session.turnStack.length, 0);
});

test('回放同一关卡与同一日志得到逐字段一致的状态', () => {
  const session = new GameSession(deadlockLevel);
  session.applyControl('signal', 'sig-east', 'green');
  session.applyControl('signal', 'sig-west-start', 'green');
  session.applyControl('signal', 'sig-west', 'green');
  session.commitTurn(); // R d1->d2, L d4->d3，下回合将对向冲突
  session.commitTurn(); // 冲突回合：两车都不动
  session.undoTurn(); // 撤销冲突回合
  session.restart();
  session.applyControl('signal', 'sig-east', 'green');
  session.applyControl('signal', 'sig-west-start', 'green');
  session.applyControl('signal', 'sig-west', 'green');
  session.commitTurn();

  const replayed = replay(deadlockLevel, session.log);
  assert.equal(snapshot(replayed), snapshot(session));
  assert.equal(replayed.state.turn, session.state.turn);
});

test('回放日志包含整回合撤销时同样能恢复局面', () => {
  const session = new GameSession(signalLevel);
  session.applyControl('signal', 'sig-a2', 'green');
  session.commitTurn();
  session.commitTurn(); // 抵达 S1
  const afterTwo = snapshot(session);
  session.undoTurn();
  const log = [...session.log];

  const replayed = replay(signalLevel, log);
  assert.equal(snapshot(replayed), snapshot(session));
  assert.notEqual(snapshot(replayed), afterTwo);
  assert.equal(replayed.state.turn, 1);
});

test('完整通关流程：会车关卡通过操作日志回放后同样获胜', () => {
  const session = new GameSession(passingLevel);
  // west 独自通过会车区，在 n3 完成主线 M 后停车，east 红灯等待
  session.commitTurn(); // west n5->n4
  session.commitTurn(); // west n4->n3（完成 M）
  // 扳到侧线并放行 east
  session.applyControl('switch', 'n2', 's');
  session.applyControl('switch', 'n4', 's');
  session.applyControl('signal', 'sig-east', 'green');
  session.commitTurn(); // east n1->n2
  session.commitTurn(); // n2->s（完成 S）
  session.commitTurn(); // s->n4
  session.commitTurn(); // n4->n5（完成 E）

  assert.equal(session.won, true);
  const replayed = replay(session.level, session.log);
  assert.equal(replayed.won, true);
  assert.equal(snapshot(replayed), snapshot(session));
});
