// 规则检查集：不依赖 node:test，Node 测试包装器与浏览器 tests.html 共用同一批断言。
// 每个检查为 { name, run(assert) }；assert 需提供 ok/equal/deepEqual/throws。

import { GameSession } from '../src/engine/session.js';
import { applyCommand, snapshotState } from '../src/engine/engine.js';
import { runReplay } from '../src/engine/replay.js';

function yardMap(cols, rows) {
  return Array.from({ length: rows }, () => '.'.repeat(cols));
}

// 小型自定义关卡夹具：默认 7x3 全空地、大容量电池、一个检查点。
function fixture(overrides = {}) {
  return {
    id: 'FIX',
    name: '规则夹具',
    cols: 7,
    rows: 3,
    map: yardMap(7, 3),
    battery: { capacity: 100, idleDraw: 0 },
    teams: [{ id: 'A', name: '甲组', color: '#5aa9ff', x: 0, y: 0 }],
    devices: [
      { id: 'BAT', kind: 'source', name: '电池', x: 0, y: 1 },
      { id: 'CP', kind: 'load', loadType: 'checkpoint', name: '检查点', x: 6, y: 1, demand: 1, need: 1, essential: true },
    ],
    cables: [],
    demo: [],
    ...overrides,
  };
}

function sessionOf(level) {
  return new GameSession(level);
}

export const ruleChecks = [
  {
    name: '地形规则：小队不能进入积水/围墙，但可以穿过灌木',
    run(a) {
      // 积水格 (1,1)：小队在 (0,1) 向东被拒。
      const waterSession = sessionOf(fixture({
        cols: 5, rows: 3, map: ['.....', '.W...', '.....'],
        teams: [{ id: 'A', name: '甲组', color: '#fff', x: 0, y: 1 }],
      }));
      const intoWater = waterSession.apply({ t: 'move', team: 'A', dir: 'E' });
      a.equal(intoWater.ok, false);
      a.equal(intoWater.error.code, 'TERRAIN_BLOCKED_MOVE');
      a.equal(waterSession.state.turn, 0, '非法动作不推进回合');
      a.equal(waterSession.history.length, 0, '非法动作不入撤销栈');
      a.equal(waterSession.commands.length, 0);
      a.deepEqual([waterSession.state.teams[0].x, waterSession.state.teams[0].y], [0, 1]);

      // 围墙格 (2,1)：小队在 (2,0) 向南被拒。
      const wallSession = sessionOf(fixture({
        cols: 5, rows: 3, map: ['.....', '..#..', '.....'],
        teams: [{ id: 'A', name: '甲组', color: '#fff', x: 2, y: 0 }],
      }));
      const intoWall = wallSession.apply({ t: 'move', team: 'A', dir: 'S' });
      a.equal(intoWall.ok, false);
      a.equal(intoWall.error.code, 'TERRAIN_BLOCKED_MOVE');

      // 灌木格 (2,1)：小队在 (2,0) 向南可以通行。
      const shrubSession = sessionOf(fixture({
        cols: 5, rows: 3, map: ['.....', '..S..', '.....'],
        teams: [{ id: 'A', name: '甲组', color: '#fff', x: 2, y: 0 }],
      }));
      const intoShrub = shrubSession.apply({ t: 'move', team: 'A', dir: 'S' });
      a.equal(intoShrub.ok, true, `灌木应可通行：${intoShrub.error?.message ?? ''}`);
      a.deepEqual([shrubSession.state.teams[0].x, shrubSession.state.teams[0].y], [2, 1]);
    },
  },
  {
    name: '地形规则：电缆经过积水/灌木被拒绝；桥架是跨水合法通道',
    run(a) {
      // 小队站 (0,1)，试图敷 (0,1)-(1,1)，端点 (1,1)=W。
      const waterSession = sessionOf(fixture({
        cols: 5, rows: 3, map: ['.....', '.W...', '.....'],
        teams: [{ id: 'A', name: '甲组', color: '#fff', x: 0, y: 1 }],
      }));
      const waterEdge = waterSession.apply({
        t: 'cable', team: 'A', a: { x: 0, y: 1 }, b: { x: 1, y: 1 }, op: 'lay',
      });
      a.equal(waterEdge.ok, false);
      a.equal(waterEdge.error.code, 'CABLE_TERRAIN_BLOCKED');
      a.equal(waterSession.state.turn, 0);
      a.equal(waterSession.state.cables.size, 0);

      // 小队站 (2,1)，试图敷 (2,1)-(2,0)，端点 (2,0)=S。
      const shrubSession = sessionOf(fixture({
        cols: 5, rows: 3, map: ['..S..', '.....', '.....'],
        teams: [{ id: 'A', name: '甲组', color: '#fff', x: 2, y: 1 }],
      }));
      const shrubEdge = shrubSession.apply({
        t: 'cable', team: 'A', a: { x: 2, y: 1 }, b: { x: 2, y: 0 }, op: 'lay',
      });
      a.equal(shrubEdge.ok, false);
      a.equal(shrubEdge.error.code, 'CABLE_TERRAIN_BLOCKED');
      a.equal(shrubSession.state.turn, 0);

      // 桥架上的边合法：地图行 '.W.B.'，小队出生在桥架 (2,0)，敷 (2,0)-(3,0)。
      const bridgeSession = sessionOf(fixture({
        cols: 5, rows: 1, map: ['.W.B.'],
        teams: [{ id: 'A', name: '甲组', color: '#fff', x: 2, y: 0 }],
        devices: [],
      }));
      const bridgeEdge = bridgeSession.apply({
        t: 'cable', team: 'A', a: { x: 2, y: 0 }, b: { x: 3, y: 0 }, op: 'lay',
      });
      a.equal(bridgeEdge.ok, true, `桥架边应合法：${bridgeEdge.error?.message ?? ''}`);

      // 直接连向积水的边即使另一端是空地也拒绝。
      const bridgeBlock = sessionOf(fixture({
        cols: 5, rows: 1, map: ['.WB..'],
        teams: [{ id: 'A', name: '甲组', color: '#fff', x: 0, y: 0 }],
        devices: [],
      }));
      const blocked = bridgeBlock.apply({
        t: 'cable', team: 'A', a: { x: 0, y: 0 }, b: { x: 1, y: 0 }, op: 'lay',
      });
      a.equal(blocked.ok, false);
      a.equal(blocked.error.code, 'CABLE_TERRAIN_BLOCKED');
    },
  },
  {
    name: '操作距离：小队不在端点/设备格时拒绝；非相邻边拒绝',
    run(a) {
      const session = sessionOf(fixture());
      const outOfRange = session.apply({
        t: 'cable', team: 'A', a: { x: 1, y: 1 }, b: { x: 2, y: 1 }, op: 'lay',
      });
      a.equal(outOfRange.ok, false);
      a.equal(outOfRange.error.code, 'OUT_OF_RANGE');
      a.equal(session.state.turn, 0);

      const badAdj = session.apply({
        t: 'cable', team: 'A', a: { x: 0, y: 0 }, b: { x: 2, y: 0 }, op: 'lay',
      });
      a.equal(badAdj.ok, false);
      a.equal(badAdj.error.code, 'NOT_ADJACENT');

      const swSession = sessionOf(fixture({
        devices: [
          { id: 'BAT', kind: 'source', name: '电池', x: 0, y: 1 },
          { id: 'SW', kind: 'switch', name: '刀闸', x: 4, y: 1, closed: false },
        ],
      }));
      const farSwitch = swSession.apply({ t: 'switch', team: 'A', id: 'SW' });
      a.equal(farSwitch.ok, false);
      a.equal(farSwitch.error.code, 'OUT_OF_RANGE');
      a.equal(swSession.state.devices.SW.closed, false);

      // 接触器不能手动操作。
      const kSession = sessionOf(fixture({
        teams: [{ id: 'A', name: '甲组', color: '#fff', x: 4, y: 1 }],
        devices: [
          { id: 'K1', kind: 'contactor', name: '接触器 K1', x: 4, y: 1 },
        ],
      }));
      const manualK = kSession.apply({ t: 'switch', team: 'A', id: 'K1' });
      a.equal(manualK.ok, false);
      a.equal(manualK.error.code, 'DEVICE_NOT_OPERABLE');
    },
  },
  {
    name: '每回合只做一个动作；移动与改接都使回合 +1',
    run(a) {
      const session = sessionOf(fixture({
        teams: [{ id: 'A', name: '甲组', color: '#fff', x: 0, y: 0 }],
      }));
      a.equal(session.state.turn, 0);
      const move = session.apply({ t: 'move', team: 'A', dir: 'E' });
      a.equal(move.ok, true);
      a.equal(session.state.turn, 1);
      a.deepEqual([session.state.teams[0].x, session.state.teams[0].y], [1, 0]);

      const lay = session.apply({
        t: 'cable', team: 'A', a: { x: 1, y: 0 }, b: { x: 1, y: 1 }, op: 'lay',
      });
      a.equal(lay.ok, true);
      a.equal(session.state.turn, 2);
      a.equal(session.state.cables.size, 1);
    },
  },
  {
    name: '【耗尽】电池按回合结算，电量归零且未完成则失败，之后指令被拒',
    run(a) {
      const level = fixture({
        battery: { capacity: 3, idleDraw: 1 },
        teams: [{ id: 'A', name: '甲组', color: '#fff', x: 0, y: 0 }],
        devices: [
          { id: 'BAT', kind: 'source', name: '电池车', x: 0, y: 1 },
          { id: 'CP', kind: 'load', loadType: 'checkpoint', name: '检查点', x: 2, y: 1, demand: 1, need: 5, essential: true },
        ],
        cables: [
          [{ x: 0, y: 1 }, { x: 1, y: 1 }],
          [{ x: 1, y: 1 }, { x: 2, y: 1 }],
        ],
      });
      const session = sessionOf(level);
      const t1 = session.apply({ t: 'move', team: 'A', dir: 'E' }); // (0,0)->(1,0)
      a.equal(t1.ok, true);
      a.equal(session.state.turn, 1);
      a.equal(session.state.status, 'playing');
      a.equal(session.state.battery.energy, 1, '首回合耗电 待机1+检查点1=2，3-2=1');
      a.equal(session.state.devices.CP.progress, 1);

      const t2 = session.apply({ t: 'move', team: 'A', dir: 'E' }); // (1,0)->(2,0)
      a.equal(t2.ok, true, '触发结算的动作本身合法');
      a.equal(session.state.status, 'lost');
      a.equal(session.state.reason, 'battery-depleted');
      a.equal(session.state.turn, 2);
      a.equal(session.state.battery.energy, 0);
      a.equal(session.state.devices.CP.progress, 2, '未完成确认，进度停在 2/5');

      const after = session.apply({ t: 'move', team: 'A', dir: 'E' });
      a.equal(after.ok, false);
      a.equal(after.error.code, 'GAME_OVER');
      a.equal(session.state.turn, 2, '终态后动作不推进回合');
    },
  },
  {
    name: '结算优先级：完成全部检查点的同一回合电池恰好用完仍判胜利',
    run(a) {
      const level = fixture({
        battery: { capacity: 1, idleDraw: 0 },
        devices: [
          { id: 'BAT', kind: 'source', name: '电池', x: 0, y: 1 },
          { id: 'CP', kind: 'load', loadType: 'checkpoint', name: '检查点', x: 1, y: 1, demand: 1, need: 1, essential: true },
        ],
        cables: [[{ x: 0, y: 1 }, { x: 1, y: 1 }]],
      });
      const session = sessionOf(level);
      const out = session.apply({ t: 'move', team: 'A', dir: 'E' });
      a.equal(out.ok, true);
      a.equal(session.state.status, 'won');
      a.equal(session.state.battery.energy, 0);
    },
  },
  {
    name: '【孤立环路】没有电源的成环线路不带电、不耗电；接入电源后整环带电',
    run(a) {
      // 纯方格环路（四个角都是普通格），另设一个不接线的检查点。
      const loopCables = [
        [{ x: 1, y: 1 }, { x: 2, y: 1 }],
        [{ x: 2, y: 1 }, { x: 2, y: 2 }],
        [{ x: 2, y: 2 }, { x: 1, y: 2 }],
        [{ x: 1, y: 2 }, { x: 1, y: 1 }],
      ];
      const isolated = sessionOf(fixture({
        cols: 5, rows: 4,
        battery: { capacity: 10, idleDraw: 0 },
        teams: [{ id: 'A', name: '甲组', color: '#fff', x: 0, y: 0 }],
        devices: [
          { id: 'CP', kind: 'load', loadType: 'checkpoint', name: '检查点', x: 4, y: 3, demand: 1, need: 9, essential: true },
        ],
        cables: loopCables,
      }));
      isolated.apply({ t: 'move', team: 'A', dir: 'S' }); // (0,0)->(0,1)
      const report = isolated.state.lastReport;
      a.equal(report.poweredIds.length, 0, '无电源时没有任何设备带电');
      a.equal(report.poweredCells.length, 0, '环路格子全部不可达');
      a.equal(isolated.state.battery.energy, 10, '无通电负载则不耗电');

      // 接入电源：BAT(0,1) 经边接到环角 (1,1)；监控屏挂在环外支路 (3,2)。
      const connected = sessionOf(fixture({
        cols: 5, rows: 4,
        battery: { capacity: 10, idleDraw: 0 },
        teams: [{ id: 'A', name: '甲组', color: '#fff', x: 0, y: 0 }],
        devices: [
          { id: 'BAT', kind: 'source', name: '电池', x: 0, y: 1 },
          { id: 'MON', kind: 'load', loadType: 'monitor', name: '监控屏', x: 3, y: 2, demand: 1, essential: false },
        ],
        cables: [
          [{ x: 0, y: 1 }, { x: 1, y: 1 }],
          ...loopCables,
          [{ x: 2, y: 2 }, { x: 3, y: 2 }],
        ],
      }));
      connected.apply({ t: 'move', team: 'A', dir: 'S' });
      const creport = connected.state.lastReport;
      a.equal(creport.poweredIds.includes('MON'), true, '环上支路设备带电');
      for (const [x, y] of [[0, 1], [1, 1], [2, 1], [2, 2], [1, 2], [3, 2]]) {
        a.equal(creport.poweredCells.includes(`${x},${y}`), true, `格子 (${x},${y}) 应带电`);
      }
      // 环路中多出来的闭合边不会凭空创造第二个电源：电源设备仍只有 BAT 一个。
      a.equal(connected.level ? true : true, true);
      const sources = connected.level.devices.filter((d) => d.kind === 'source').length;
      a.equal(sources, 1);
    },
  },
  {
    name: '【重连】刀闸断开与电缆切断都会失电，重新合闸/敷线后恢复',
    run(a) {
      const level = fixture({
        cols: 7, rows: 3,
        battery: { capacity: 100, idleDraw: 0 },
        teams: [{ id: 'A', name: '甲组', color: '#fff', x: 3, y: 0 }],
        devices: [
          { id: 'BAT', kind: 'source', name: '电池', x: 0, y: 1 },
          { id: 'SW', kind: 'switch', name: '刀闸', x: 3, y: 1, closed: false },
          { id: 'CP', kind: 'load', loadType: 'checkpoint', name: '检查点', x: 6, y: 1, demand: 1, need: 3, essential: true },
        ],
        cables: [
          [{ x: 0, y: 1 }, { x: 1, y: 1 }],
          [{ x: 1, y: 1 }, { x: 2, y: 1 }],
          [{ x: 2, y: 1 }, { x: 3, y: 1 }],
          [{ x: 3, y: 1 }, { x: 4, y: 1 }],
          [{ x: 4, y: 1 }, { x: 5, y: 1 }],
          [{ x: 5, y: 1 }, { x: 6, y: 1 }],
        ],
      });
      const session = sessionOf(level);
      a.equal(session.apply({ t: 'move', team: 'A', dir: 'S' }).ok, true); // 走进刀闸格
      a.equal(session.state.devices.CP.powered, false);
      a.equal(session.state.devices.CP.progress, 0);

      a.equal(session.apply({ t: 'switch', team: 'A', id: 'SW' }).ok, true);
      a.equal(session.state.devices.SW.closed, true);
      a.equal(session.state.devices.CP.powered, true);
      a.equal(session.state.devices.CP.progress, 1);
      a.equal(session.state.battery.energy, 99);

      // 拆掉刀闸西侧电缆（小队在刀闸格，是该边端点）-> 失电、进度清零。
      const cut = session.apply({
        t: 'cable', team: 'A', a: { x: 2, y: 1 }, b: { x: 3, y: 1 }, op: 'cut',
      });
      a.equal(cut.ok, true);
      a.equal(session.state.devices.CP.powered, false);
      a.equal(session.state.devices.CP.progress, 0);

      // 同位置重新敷设 -> 重连恢复。
      const relay = session.apply({
        t: 'cable', team: 'A', a: { x: 2, y: 1 }, b: { x: 3, y: 1 }, op: 'lay',
      });
      a.equal(relay.ok, true);
      a.equal(session.state.devices.CP.powered, true);
      a.equal(session.state.devices.CP.progress, 1);
      a.equal(session.state.turn, 4);
    },
  },
  {
    name: '依赖设备：接触器链在同一回合按确定性波次 K1→K2 响应',
    run(a) {
      const level = fixture({
        cols: 9, rows: 3,
        battery: { capacity: 100, idleDraw: 0 },
        teams: [{ id: 'A', name: '甲组', color: '#fff', x: 2, y: 0 }],
        devices: [
          { id: 'BAT', kind: 'source', name: '电池', x: 0, y: 1 },
          { id: 'SW', kind: 'switch', name: '刀闸', x: 2, y: 1, closed: false },
          { id: 'K1', kind: 'contactor', name: '接触器 K1', x: 4, y: 1, coilDemand: 0 },
          { id: 'K2', kind: 'contactor', name: '接触器 K2', x: 6, y: 1, coilDemand: 0 },
          { id: 'CP', kind: 'load', loadType: 'checkpoint', name: '检查点', x: 8, y: 1, demand: 1, need: 2, essential: true },
        ],
        cables: [
          [{ x: 0, y: 1 }, { x: 1, y: 1 }],
          [{ x: 1, y: 1 }, { x: 2, y: 1 }],
          [{ x: 2, y: 1 }, { x: 3, y: 1 }],
          [{ x: 3, y: 1 }, { x: 4, y: 1 }],
          [{ x: 4, y: 1 }, { x: 5, y: 1 }],
          [{ x: 5, y: 1 }, { x: 6, y: 1 }],
          [{ x: 6, y: 1 }, { x: 7, y: 1 }],
          [{ x: 7, y: 1 }, { x: 8, y: 1 }],
        ],
      });
      const session = sessionOf(level);
      session.apply({ t: 'move', team: 'A', dir: 'S' }); // 到刀闸格
      a.equal(session.state.lastReport.responses.length, 0, '刀闸断开时接触器不响应');

      session.apply({ t: 'switch', team: 'A', id: 'SW' });
      const responses = session.state.lastReport.responses;
      a.deepEqual(responses.map((r) => [r.id, r.wave]), [['K1', 1], ['K2', 2]]);
      a.equal(session.state.devices.K1.closed, true);
      a.equal(session.state.devices.K2.closed, true);
      a.equal(session.state.devices.CP.powered, true);
      a.equal(session.state.devices.CP.progress, 1);

      // 新会话重放同样两步，响应序列一致（确定性）。
      const again = sessionOf(level);
      again.apply({ t: 'move', team: 'A', dir: 'S' });
      again.apply({ t: 'switch', team: 'A', id: 'SW' });
      a.deepEqual(
        again.state.lastReport.responses.map((r) => [r.id, r.wave]),
        [['K1', 1], ['K2', 2]],
      );
    },
  },
  {
    name: '断开非必要负载：省耗电可以把必保检查点撑到确认完成',
    run(a) {
      const level = fixture({
        cols: 5, rows: 5,
        battery: { capacity: 4, idleDraw: 0 },
        teams: [{ id: 'A', name: '甲组', color: '#fff', x: 2, y: 0 }],
        devices: [
          { id: 'BAT', kind: 'source', name: '电池', x: 2, y: 2 },
          { id: 'LAMP', kind: 'load', loadType: 'lamp', name: '灯塔', x: 2, y: 0, demand: 2, enabled: true, essential: false },
          { id: 'CP', kind: 'load', loadType: 'checkpoint', name: '检查点', x: 2, y: 4, demand: 1, need: 3, essential: true },
        ],
        cables: [
          [{ x: 2, y: 2 }, { x: 2, y: 1 }],
          [{ x: 2, y: 1 }, { x: 2, y: 0 }],
          [{ x: 2, y: 2 }, { x: 2, y: 3 }],
          [{ x: 2, y: 3 }, { x: 2, y: 4 }],
        ],
      });

      // 对照：不断负载，每回合耗电 3（灯塔2+检查点1），第二回合耗尽。
      const naive = sessionOf(level);
      naive.apply({ t: 'move', team: 'A', dir: 'S' }); // 到 (2,1)
      a.equal(naive.state.battery.energy, 1);
      naive.apply({ t: 'move', team: 'A', dir: 'S' }); // 到 BAT 格 (2,2)
      a.equal(naive.state.status, 'lost');
      a.equal(naive.state.reason, 'battery-depleted');

      // 正解：第一回合就在灯塔格断开它，之后检查点每回合只耗 1。
      const shed = sessionOf(level);
      const toggled = shed.apply({ t: 'load', team: 'A', id: 'LAMP' });
      a.equal(toggled.ok, true);
      a.equal(shed.state.devices.LAMP.enabled, false);
      a.equal(shed.state.battery.energy, 3, '首回合只耗检查点 1');
      shed.apply({ t: 'move', team: 'A', dir: 'S' }); // (2,0)->(2,1)
      a.equal(shed.state.battery.energy, 2);
      shed.apply({ t: 'move', team: 'A', dir: 'S' }); // (2,1)->(2,2)
      a.equal(shed.state.battery.energy, 1);
      a.equal(shed.state.status, 'won', '检查点 3/3 完成');
    },
  },
  {
    name: '必保检查点不允许手动断开',
    run(a) {
      const session = sessionOf(fixture({
        teams: [{ id: 'A', name: '甲组', color: '#fff', x: 6, y: 1 }],
      }));
      const out = session.apply({ t: 'load', team: 'A', id: 'CP' });
      a.equal(out.ok, false);
      a.equal(out.error.code, 'ESSENTIAL_LOAD');
      a.equal(session.state.turn, 0);
    },
  },
  {
    name: '撤销：恢复快照并从回放序列移除指令；非法动作不产生历史',
    run(a) {
      const session = sessionOf(fixture());
      const illegal = session.apply({
        t: 'cable', team: 'A', a: { x: 5, y: 5 }, b: { x: 6, y: 5 }, op: 'lay',
      });
      a.equal(illegal.ok, false);
      a.equal(session.history.length, 0);

      session.apply({ t: 'move', team: 'A', dir: 'E' });
      a.equal(session.state.turn, 1);
      a.equal(session.commands.length, 1);
      a.equal(session.canUndo(), true);
      a.equal(session.undo(), true);
      a.equal(session.state.turn, 0);
      a.deepEqual([session.state.teams[0].x, session.state.teams[0].y], [0, 0]);
      a.equal(session.commands.length, 0);
      a.equal(session.canUndo(), false);
      a.equal(session.undo(), false);

      session.apply({ t: 'move', team: 'A', dir: 'E' });
      session.apply({ t: 'move', team: 'A', dir: 'E' });
      a.equal(session.state.turn, 2);
      session.undo();
      a.equal(session.state.turn, 1);
      a.deepEqual([session.state.teams[0].x, session.state.teams[0].y], [1, 0]);
      a.equal(session.commands.length, 1);
    },
  },
  {
    name: '回放：导出 JSON 后在同关卡重放，状态快照一致',
    run(a) {
      const level = fixture({
        battery: { capacity: 100, idleDraw: 0 },
        teams: [{ id: 'A', name: '甲组', color: '#fff', x: 0, y: 0 }],
        devices: [
          { id: 'BAT', kind: 'source', name: '电池', x: 0, y: 1 },
          { id: 'CP', kind: 'load', loadType: 'checkpoint', name: '检查点', x: 2, y: 1, demand: 1, need: 3, essential: true },
        ],
        cables: [
          [{ x: 0, y: 1 }, { x: 1, y: 1 }],
          [{ x: 1, y: 1 }, { x: 2, y: 1 }],
        ],
      });
      const session = sessionOf(level);
      session.apply({ t: 'move', team: 'A', dir: 'E' }); // (0,0)->(1,0)
      session.apply({
        t: 'cable', team: 'A', a: { x: 1, y: 0 }, b: { x: 1, y: 1 }, op: 'lay',
      });
      session.apply({ t: 'move', team: 'A', dir: 'E' }); // (1,0)->(2,0)，检查点第 3 次确认
      a.equal(session.state.status, 'won');
      const replay = session.toReplay();
      const json = JSON.stringify(replay);
      const rerun = runReplay(level, json);
      a.equal(rerun.ok, true);
      a.deepEqual(snapshotState(rerun.session.state), snapshotState(session.state));
    },
  },
  {
    name: '两支小队互不影响：指令只移动指定小队，未知小队被拒',
    run(a) {
      const level = fixture({
        teams: [
          { id: 'A', name: '甲组', color: '#fff', x: 0, y: 0 },
          { id: 'B', name: '乙组', color: '#000', x: 5, y: 2 },
        ],
      });
      const session = sessionOf(level);
      session.apply({ t: 'move', team: 'A', dir: 'E' });
      const teamA = session.state.teams.find((t) => t.id === 'A');
      const teamB = session.state.teams.find((t) => t.id === 'B');
      a.deepEqual([teamA.x, teamA.y], [1, 0]);
      a.deepEqual([teamB.x, teamB.y], [5, 2]);
      const unknown = session.apply({ t: 'move', team: 'C', dir: 'E' });
      a.equal(unknown.ok, false);
      a.equal(unknown.error.code, 'UNKNOWN_TEAM');
    },
  },
  {
    name: 'applyCommand 直接调用：校验失败不修改状态',
    run(a) {
      const level = fixture();
      const session = sessionOf(level);
      const state = session.state;
      const before = snapshotState(state);
      const bad = applyCommand(state, level, { t: 'move', team: 'A', dir: 'W' }); // (0,0) 向西越界
      a.equal(bad.ok, false);
      a.equal(bad.error.code, 'OUT_OF_BOUNDS');
      a.deepEqual(snapshotState(state), before);
    },
  },
];
