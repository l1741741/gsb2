import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { analyzeGraph } from '../src/graph.ts';
import { loadConfigFile, normalizeConfig, ConfigError } from '../src/config.ts';
import type { GraphDef } from '../src/types.ts';

const here = dirname(fileURLToPath(import.meta.url));
const fixtures = (name: string) => join(here, '..', 'fixtures', name);

test('演示关卡图：11 房间 / 11 边 / DAG / 恰好两条汇合路线 / 无断开', () => {
  const raw = loadConfigFile(fixtures('demo-level.json'));
  const norm = normalizeConfig(raw);
  const a = analyzeGraph(norm.raw.graph);

  assert.equal(a.roomCount, 11);
  assert.equal(a.edgeCount, 11);
  assert.equal(a.isDag, true);
  assert.equal(a.cycles.length, 0);
  assert.equal(a.disconnected.length, 0);
  assert.equal(a.routes.length, 2);
  assert.deepEqual(a.routes[0]!.roomIds, [
    'start', 'L1', 'L2', 'L3', 'merge', 'M1', 'M2', 'exit',
  ]);
  assert.deepEqual(a.routes[1]!.roomIds, [
    'start', 'R1', 'R2', 'R3', 'merge', 'M1', 'M2', 'exit',
  ]);
  // 汇合段与共享主路必须被两条路线同时包含
  for (const shared of ['merge', 'M1', 'M2', 'exit']) {
    assert.ok(a.routes[0]!.roomIds.includes(shared));
    assert.ok(a.routes[1]!.roomIds.includes(shared));
  }
  assert.equal(a.relevantRoomIds.size, 11);
  assert.ok(a.relevantEdgeKeys.has('merge->M1'));
});

test('环图被明确识别并给出环上房间序列', () => {
  const graph: GraphDef = {
    startId: 's',
    exitId: 'e',
    rooms: [
      { id: 's', name: '起点', allowedEvents: ['rest'] },
      { id: 'a', name: 'A', allowedEvents: ['rest'] },
      { id: 'b', name: 'B', allowedEvents: ['rest'] },
      { id: 'e', name: '出口', allowedEvents: ['rest'] },
    ],
    edges: [
      { from: 's', to: 'a' },
      { from: 'a', to: 'b' },
      { from: 'b', to: 'a' }, // a<->b 环
      { from: 'a', to: 'e' },
    ],
  };
  const a = analyzeGraph(graph);
  assert.equal(a.isDag, false);
  assert.ok(a.cycles.length >= 1, '应枚举到至少一个环');
  const cycleText = a.cycles.map((c) => c.roomIds.join('->')).join(' | ');
  assert.ok(cycleText.includes('a') && cycleText.includes('b'), `环序列应包含 a,b，实际: ${cycleText}`);
  // 环图不枚举 start->exit 路线（不受支持）
  assert.equal(a.routes.length, 0);
});

test('断开房间按可达性分类报告', () => {
  const graph: GraphDef = {
    startId: 's',
    exitId: 'e',
    rooms: [
      { id: 's', name: '起点', allowedEvents: ['rest'] },
      { id: 'a', name: '主路房', allowedEvents: ['rest'] },
      { id: 'e', name: '出口', allowedEvents: ['rest'] },
      { id: 'b', name: '孤岛入口', allowedEvents: ['rest'] },
      { id: 'c', name: '孤岛死路', allowedEvents: ['rest'] },
    ],
    edges: [
      { from: 's', to: 'a' },
      { from: 'a', to: 'e' },
      { from: 'b', to: 'c' },
    ],
  };
  const a = analyzeGraph(graph);
  assert.equal(a.routes.length, 1);
  assert.deepEqual(a.routes[0]!.roomIds, ['s', 'a', 'e']);
  const ids = a.disconnected.map((d) => d.roomId).sort();
  assert.deepEqual(ids, ['b', 'c']);
  for (const d of a.disconnected) {
    assert.equal(d.reachableFromStart, false);
    assert.equal(d.canReachExit, false);
    assert.ok(d.reasons.length >= 1);
  }
});

test('超过 18 个房间触发上限报告且不枚举路线', () => {
  const rooms = [];
  const edges = [];
  for (let i = 0; i < 19; i += 1) {
    rooms.push({ id: `r${i}`, name: `房间${i}`, allowedEvents: ['rest'] });
    if (i > 0) edges.push({ from: `r${i - 1}`, to: `r${i}` });
  }
  const graph: GraphDef = { startId: 'r0', exitId: 'r18', rooms, edges };
  const a = analyzeGraph(graph);
  assert.equal(a.roomCount, 19);
  assert.equal(a.roomLimitExceeded, true);
  assert.equal(a.isDag, true);
  assert.equal(a.routes.length, 0);
});

test('配置校验：锁定事件不在房间白名单时抛出含全部问题的 ConfigError', () => {
  const raw = loadConfigFile(fixtures('demo-solvable.json'));
  raw.locks = { ...raw.locks, start: 'elite' }; // start 不允许 elite
  assert.throws(
    () => normalizeConfig(raw),
    (err: unknown) => err instanceof ConfigError && err.issues.some((i) => i.includes('锁定冲突')),
  );
});

test('base 覆盖文件合并：场景配置共享 demo-level 的图与事件表', () => {
  const solvable = normalizeConfig(loadConfigFile(fixtures('demo-solvable.json')));
  assert.equal(solvable.id, 'demo-solvable');
  assert.equal(solvable.rooms.length, 11);
  assert.equal(solvable.events.length, 7);
  assert.equal(solvable.locks.size, 4);
  assert.equal(solvable.locks.get('start'), 'rest');
  assert.equal(solvable.seed, 64);

  const unsat = normalizeConfig(loadConfigFile(fixtures('demo-unsat.json')));
  assert.equal(unsat.locks.size, 5);
  assert.equal(unsat.locks.get('merge'), 'elite');
  // 约束来自基础文件
  assert.ok(unsat.constraints.some((c) => c.type === 'supply-window'));
});
