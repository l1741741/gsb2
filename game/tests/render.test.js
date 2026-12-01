import test from 'node:test';
import assert from 'node:assert/strict';
import { LEVELS } from '../src/engine/levels.js';
import { GameSession } from '../src/engine/session.js';
import { renderBoard, pickAt, badgeCenter, cellCenter, CELL } from '../src/ui/board-render.js';

// 桩 Canvas 2D 上下文：记录调用，所有绘制方法为空操作，属性可读写。
// 用于在 Node 中验证渲染/命中代码在任意游戏状态下都不抛异常。
function createStubContext() {
  const calls = [];
  const store = {};
  const ctx = new Proxy({}, {
    get(target, prop) {
      if (prop in store) return store[prop];
      if (prop === 'canvas') return { width: 768, height: 512 };
      return (...args) => { calls.push([prop, ...args]); };
    },
    set(target, prop, value) {
      store[prop] = value;
      return true;
    },
  });
  return { ctx, calls };
}

function renderAt(level, state, hover = null, selectedTeamId = 'A') {
  const { ctx } = createStubContext();
  assert.doesNotThrow(() => {
    renderBoard(ctx, level, state, { selectedTeamId, hover, time: 1234 }, 1234);
  });
  return ctx;
}

test('每个关卡在初始、中途、终态渲染均不抛异常，且每帧发出绘制调用', () => {
  for (const level of LEVELS) {
    const session = new GameSession(level);
    renderAt(level, session.state);
    for (const [i, cmd] of level.demo.entries()) {
      const result = session.apply(cmd);
      assert.ok(result.ok, `${level.id} demo 第 ${i + 1} 条指令应合法：${result.error?.message}`);
      if (i % 4 === 0 || i === level.demo.length - 1) {
        const { ctx, calls } = (() => {
          const stub = createStubContext();
          renderBoard(stub.ctx, level, session.state, {
            selectedTeamId: session.state.teams[0].id, hover: null, time: 1000 + i,
          }, 1000 + i);
          return stub;
        })();
        assert.ok(calls.length > 20, `${level.id} 第 ${i} 步应有大量绘制调用`);
        assert.ok(ctx, 'context 可用');
      }
    }
    assert.equal(session.state.status, 'won', `${level.id} demo 应通关`);
    renderAt(level, session.state);
  }
});

test('所有命中类型（队徽/设备/电缆边/格子）在渲染悬停高亮时不抛异常', () => {
  const level = LEVELS[0];
  const session = new GameSession(level);
  const state = session.state;
  // 队徽：甲组出生 (1,2)，徽记在右下角偏移。
  const teamA = state.teams[0];
  const badge = badgeCenter(teamA);
  const teamPick = pickAt(level, state, badge.x, badge.y);
  assert.equal(teamPick.kind, 'team');
  renderAt(level, state, teamPick);

  // 设备：电池车 (1,3) 中心。
  const bat = level.devices.find((d) => d.id === 'BAT');
  const bc = cellCenter(bat.x, bat.y);
  const devicePick = pickAt(level, state, bc.x, bc.y);
  assert.equal(devicePick.kind, 'device');
  assert.equal(devicePick.deviceId, 'BAT');
  renderAt(level, state, devicePick);

  // 空电缆边中点 (1,3)-(2,3)。
  const edgeMid = { x: (cellCenter(1, 3).x + cellCenter(2, 3).x) / 2, y: cellCenter(1, 3).y };
  const edgePick = pickAt(level, state, edgeMid.x, edgeMid.y);
  assert.equal(edgePick.kind, 'edge');
  assert.equal(edgePick.exists, false);
  renderAt(level, state, edgePick);

  // 普通格子 (3,0) 的角区（避开穿过格心的电缆边命中走廊）。
  const cellPoint = { x: 3 * CELL + 4, y: 0 * CELL + 8 };
  const cellPick = pickAt(level, state, cellPoint.x, cellPoint.y);
  assert.equal(cellPick.kind, 'cell');
  assert.deepEqual([cellPick.x, cellPick.y], [3, 0]);
  renderAt(level, state, cellPick);
});

test('L4 预制孤立环路的已存在电缆边可被命中且 exists=true', () => {
  const l4 = LEVELS.find((l) => l.id === 'L4');
  const session = new GameSession(l4);
  const [a, b] = l4.cables[0];
  const mid = { x: (cellCenter(a.x, a.y).x + cellCenter(b.x, b.y).x) / 2, y: (cellCenter(a.x, a.y).y + cellCenter(b.x, b.y).y) / 2 };
  const pick = pickAt(l4, session.state, mid.x, mid.y);
  assert.equal(pick.kind, 'edge');
  assert.equal(pick.exists, true);
  renderAt(l4, session.state, pick);
});

test('全部设备图标类型与状态组合都能绘制（含未被关卡使用的风机/标牌）', () => {
  // 构造一个覆盖所有 kind/loadType 与通断状态的合成关卡。
  const devices = [
    { id: 'BAT', kind: 'source', name: '电池', x: 0, y: 0 },
    { id: 'SWc', kind: 'switch', name: '闭合刀闸', x: 1, y: 0, closed: true },
    { id: 'SWo', kind: 'switch', name: '断开刀闸', x: 2, y: 0, closed: false },
    { id: 'Kc', kind: 'contactor', name: '闭合接触器', x: 3, y: 0 },
    { id: 'Ko', kind: 'contactor', name: '断开接触器', x: 4, y: 0 },
    { id: 'CP', kind: 'load', loadType: 'checkpoint', name: '检查点', x: 5, y: 0, need: 3 },
    { id: 'LAMP', kind: 'load', loadType: 'lamp', name: '灯塔', x: 6, y: 0, demand: 2 },
    { id: 'PUMP', kind: 'load', loadType: 'pump', name: '水泵', x: 7, y: 0, demand: 2 },
    { id: 'FAN', kind: 'load', loadType: 'fan', name: '风机', x: 8, y: 0, demand: 1 },
    { id: 'MON', kind: 'load', loadType: 'monitor', name: '监控屏', x: 9, y: 0, demand: 1 },
    { id: 'LAMPOFF', kind: 'load', loadType: 'lamp', name: '断开灯塔', x: 0, y: 1, demand: 2, enabled: false },
  ];
  const level = {
    id: 'RENDER', cols: 10, rows: 2,
    map: Array.from({ length: 2 }, () => '.'.repeat(10)),
    battery: { capacity: 100, idleDraw: 1 },
    teams: [{ id: 'A', name: '甲组', color: '#5aa9ff', x: 0, y: 1 }],
    devices, cables: [], demo: [],
  };
  const session = new GameSession(level);
  // 手动设置各种运行时状态。
  session.state.devices.Kc.closed = true;
  session.state.devices.Kc.powered = true;
  session.state.devices.Ko.closed = false;
  session.state.devices.CP.powered = true;
  session.state.devices.CP.progress = 2;
  for (const id of ['LAMP', 'PUMP', 'FAN', 'MON']) session.state.devices[id].powered = true;
  session.state.devices.LAMPOFF.powered = true;
  // 给 lastReport 提供 poweredCells，让电缆带电分支也覆盖（此处无电缆，主要覆盖设备配色）。
  session.state.lastReport = { poweredCells: devices.map((d) => `${d.x},${d.y}`) };
  assert.doesNotThrow(() => renderAt(level, session.state, null, 'A'));
});
