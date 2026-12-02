import test from 'node:test';
import assert from 'node:assert/strict';
import {
  analyze,
  commitTurn,
  createInitialState,
  isWon,
  planTurn,
  setSignal,
  setSwitch,
} from '../src/engine.js';
import { GameSession, replay } from '../src/session.js';
import { deadlockLevel, passingLevel, signalLevel, tailLevel } from '../src/levels.js';

function kindFor(report, vehicleId) {
  return report.find((entry) => entry.vehicleId === vehicleId);
}

test('红灯时车辆等待且判定为可继续等待，放绿后按顺序完成清单', () => {
  let state = createInitialState(signalLevel);

  // 第一步 a1->a2 不受红灯影响，车先到信号机前
  state = commitTurn(state, planTurn(state)).state;
  assert.deepEqual(state.vehicles[0].cells, ['a2']);

  let plan = planTurn(state);
  assert.deepEqual(plan.moves, []);
  assert.equal(plan.waits[0].reason, 'signal');

  let report = analyze(state, plan);
  assert.equal(kindFor(report, 'car-A').kind, 'waiting');
  assert.equal(kindFor(report, 'car-A').controlEscape.type, 'signal');

  const opened = setSignal(state, 'sig-a2', 'green');
  assert.equal(opened.ok, true);
  state = opened.state;

  const second = commitTurn(state, planTurn(state));
  state = second.state;
  assert.equal(state.vehicles[0].cells[0], 'a3');
  assert.equal(state.vehicles[0].nextIndex, 1, '抵达清单第一站 S1');

  for (let i = 0; i < 2; i += 1) state = commitTurn(state, planTurn(state)).state;
  assert.equal(isWon(state), true);
  assert.equal(state.turn, 4);
});

test('对向换格在同回合被联锁判定拦截，两车都不动', () => {
  let state = createInitialState(deadlockLevel);
  state = setSignal(state, 'sig-east', 'green').state;
  state = setSignal(state, 'sig-west-start', 'green').state;
  state = setSignal(state, 'sig-west', 'green').state;
  // 各走一步：R 到 d2，L 到 d3
  state = commitTurn(state, planTurn(state)).state;

  const plan = planTurn(state);
  assert.deepEqual(plan.moves, []);
  const reasons = plan.waits.map((wait) => wait.reason).sort();
  assert.deepEqual(reasons, ['head-on', 'head-on']);

  const before = JSON.stringify(state.vehicles.map((v) => v.cells));
  state = commitTurn(state, plan).state;
  assert.equal(JSON.stringify(state.vehicles.map((v) => v.cells)), before, '冲突回合没有车辆位移');
});

test('抢同一格的两台车同回合都被拦下', () => {
  const level = {
    id: 'merge',
    nodes: [
      { id: 'x', x: 0, y: 0 },
      { id: 'y', x: 0, y: 1 },
      { id: 'j', x: 1, y: 0, station: 'J' },
    ],
    edges: [
      { a: 'x', b: 'j' },
      { a: 'y', b: 'j' },
    ],
    switches: [],
    signals: [],
    vehicles: [
      { id: 'p', color: '#f00', cells: ['x'], from: null, stations: ['J'] },
      { id: 'q', color: '#0f0', cells: ['y'], from: null, stations: ['J'] },
    ],
  };
  const state = createInitialState(level);
  const plan = planTurn(state);
  assert.deepEqual(plan.moves, []);
  assert.deepEqual(plan.waits.map((w) => w.reason).sort(), ['same-target', 'same-target']);
});

test('会车关卡：信号让行加侧线绕过，完成两台车的清单，且岔道占用期间锁定', () => {
  let state = createInitialState(passingLevel);

  // 回合 1：west 前进到 n4（岔尖），east 被红灯拦在 n1
  state = commitTurn(state, planTurn(state)).state;
  assert.deepEqual(state.vehicles.find((v) => v.id === 'east').cells, ['n1'], 'east 被红灯拦住');
  assert.deepEqual(state.vehicles.find((v) => v.id === 'west').cells, ['n4']);

  // west 压在岔道 n4 上，扳 n4 必须被拒绝（车身占路保护）；n2 还空着可以扳
  assert.equal(setSwitch(state, 'n4', 's').reason, 'switch-occupied');
  state = setSwitch(state, 'n2', 's').state;
  assert.equal(state.switchPositions.get('n2'), 's');
  state = setSwitch(state, 'n2', 'n3').state; // 还原，保持主线接通
  assert.equal(state.switchPositions.get('n2'), 'n3');

  // 回合 2：west n4->n3，完成主线 M 站后停车（n3 不是岔尖，不挡后续扳道）
  state = commitTurn(state, planTurn(state)).state;
  assert.equal(state.vehicles.find((v) => v.id === 'west').finished, true);
  assert.deepEqual(state.vehicles.find((v) => v.id === 'west').cells, ['n3']);

  // 两个岔道现在都不被占用，扳到侧线并放行 east
  state = setSwitch(state, 'n2', 's').state;
  state = setSwitch(state, 'n4', 's').state;
  state = setSignal(state, 'sig-east', 'green').state;

  // east 经侧线绕过停在 n3 的 west：n1->n2->s->n4->n5，依次完成 S、E
  state = commitTurn(state, planTurn(state)).state;
  assert.deepEqual(state.vehicles.find((v) => v.id === 'east').cells, ['n2']);
  state = commitTurn(state, planTurn(state)).state;
  assert.deepEqual(state.vehicles.find((v) => v.id === 'east').cells, ['s']);
  assert.equal(state.vehicles.find((v) => v.id === 'east').nextIndex, 1, '侧线 S 站已巡检');
  state = commitTurn(state, planTurn(state)).state;
  assert.deepEqual(state.vehicles.find((v) => v.id === 'east').cells, ['n4']);
  state = commitTurn(state, planTurn(state)).state;
  assert.deepEqual(state.vehicles.find((v) => v.id === 'east').cells, ['n5']);
  assert.equal(isWon(state), true);
});

test('车尾仍占岔道时禁止扳岔道，车尾脱身后恢复操作', () => {
  let state = createInitialState(tailLevel);
  assert.deepEqual(state.vehicles[0].cells, ['sw', 't1']);

  const rejected = setSwitch(state, 'sw', 'b');
  assert.equal(rejected.ok, false);
  assert.equal(rejected.reason, 'switch-occupied');

  // 前进一步：车头 sw->t3，车尾 t1->sw，岔道仍被车尾占用
  state = commitTurn(state, planTurn(state)).state;
  assert.deepEqual(state.vehicles[0].cells, ['t3', 'sw']);
  const stillRejected = setSwitch(state, 'sw', 'b');
  assert.equal(stillRejected.ok, false);
  assert.equal(stillRejected.reason, 'switch-occupied');

  // 再前进一步：车尾离开岔尖，扳岔道恢复合法，且不会把车卡出轨道
  state = commitTurn(state, planTurn(state)).state;
  assert.deepEqual(state.vehicles[0].cells, ['t4', 't3']);
  const allowed = setSwitch(state, 'sw', 'b');
  assert.equal(allowed.ok, true);
  state = allowed.state;
  assert.equal(state.switchPositions.get('sw'), 'b');
  assert.deepEqual(state.vehicles[0].cells, ['t4', 't3'], '车辆位置不受扳岔道影响');
});

test('非法岔道位与未知设备返回结构化拒绝而不是抛异常', () => {
  const state = createInitialState(tailLevel);
  assert.equal(setSwitch(state, 'sw', 'nope').ok, false);
  assert.equal(setSwitch(state, 'missing', 'b').ok, false);
  assert.equal(setSignal(state, 'missing', 'red').ok, false);
  assert.equal(setSignal(state, 'sig-mid', 'purple').ok, false);
});

test('分析器区分红灯等待、循环等待堵死与完成态', () => {
  // 初始：两车都被各自方向的红灯挡住（可继续等待，有控制出口）
  let state = createInitialState(deadlockLevel);
  let report = analyze(state, planTurn(state));
  for (const id of ['car-R', 'car-L']) {
    const entry = report.find((r) => r.vehicleId === id);
    assert.equal(entry.kind, 'waiting');
    assert.equal(entry.reason, 'signal');
    assert.equal(entry.controlEscape.type, 'signal');
  }

  // 放绿后两车顶到相邻格，下回合对向换格冲突，构成循环等待堵死
  state = setSignal(state, 'sig-east', 'green').state;
  state = setSignal(state, 'sig-west-start', 'green').state;
  state = setSignal(state, 'sig-west', 'green').state;
  state = commitTurn(state, planTurn(state)).state; // R d1->d2, L d4->d3
  report = analyze(state, planTurn(state));
  for (const id of ['car-R', 'car-L']) {
    assert.equal(report.find((r) => r.vehicleId === id).kind, 'deadlocked');
  }

  // 重新在会车区入口拦下 L 方向：L 有控制出口（红灯），R 虽被 L 挡路但等待可由玩家解除，
  // 因此两车都属于"可继续等待"，而不是无解堵死。
  state = setSignal(state, 'sig-west', 'red').state;
  report = analyze(state, planTurn(state));
  const lEntry = report.find((r) => r.vehicleId === 'car-L');
  assert.equal(lEntry.kind, 'waiting');
  assert.equal(lEntry.reason, 'signal');
  assert.equal(lEntry.controlEscape.id, 'sig-west');
  const rEntry = report.find((r) => r.vehicleId === 'car-R');
  assert.equal(rEntry.kind, 'waiting', 'R 等 L，而 L 的红灯可由玩家解除');
  assert.equal(rEntry.blockers[0], 'car-L');
});

test('无任何控制出口的对向僵局判定为堵死', () => {
  // 去掉所有信号机：两车在单线对向顶死，玩家无信号可切、无岔道可扳。
  const level = {
    id: 'pure-deadlock',
    nodes: [
      { id: 'p1', x: 0, y: 0, station: 'P' },
      { id: 'p2', x: 1, y: 0 },
      { id: 'p3', x: 2, y: 0 },
      { id: 'p4', x: 3, y: 0, station: 'Q' },
    ],
    edges: [
      { a: 'p1', b: 'p2' },
      { a: 'p2', b: 'p3' },
      { a: 'p3', b: 'p4' },
    ],
    switches: [],
    signals: [],
    vehicles: [
      { id: 'r', color: '#f00', cells: ['p2'], from: 'p1', stations: ['Q'] },
      { id: 'l', color: '#0f0', cells: ['p3'], from: 'p4', stations: ['P'] },
    ],
  };
  const state = createInitialState(level);
  const plan = planTurn(state);
  assert.deepEqual(plan.waits.map((w) => w.reason).sort(), ['head-on', 'head-on']);
  const report = analyze(state, plan);
  for (const id of ['r', 'l']) {
    const entry = report.find((x) => x.vehicleId === id);
    assert.equal(entry.kind, 'deadlocked');
    assert.equal(entry.controlEscape, null, '没有信号或岔道可供玩家解除');
  }
});

test('岔道位导致目标不可达时判定堵死，扳回后解除', () => {
  let state = createInitialState(tailLevel);
  // 车走两步离开岔道后，把岔道扳到支线 b
  state = commitTurn(state, planTurn(state)).state;
  state = commitTurn(state, planTurn(state)).state;
  const flipped = setSwitch(state, 'sw', 'b');
  assert.equal(flipped.ok, true);
  state = flipped.state;
  // 车在 t3 前方是死端，且目标站 T 已完成 -> finished，不参与堵死
  assert.equal(state.vehicles[0].finished, true);

  // 构造未完成且不可达：另起一个目标在支线上的关卡
  const level = {
    id: 'unreachable',
    nodes: [
      { id: 'u1', x: 0, y: 0 },
      { id: 'u2', x: 1, y: 0 },
      { id: 'u3', x: 2, y: 0 },
      { id: 'u4', x: 1, y: 1, station: 'U' },
    ],
    edges: [
      { a: 'u1', b: 'u2' },
      { a: 'u2', b: 'u3' },
      { a: 'u2', b: 'u4' },
    ],
    switches: [{ id: 'u2', facing: 'u1', initial: 'u3' }],
    signals: [],
    vehicles: [{ id: 'c', color: '#fff', cells: ['u1'], from: null, stations: ['U'] }],
  };
  const blocked = createInitialState(level);
  const entry = analyze(blocked, planTurn(blocked)).find((r) => r.vehicleId === 'c');
  assert.equal(entry.kind, 'deadlocked');
  assert.equal(entry.reason, 'unreachable');
  const fixed = setSwitch(blocked, 'u2', 'u4').state;
  assert.equal(analyze(fixed, planTurn(fixed))[0].kind, 'ready');
});
