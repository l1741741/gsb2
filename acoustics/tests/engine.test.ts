import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Scene } from '../src/types.js';
import { simulate, enumerateSound, evaluateArrivals, buildTimeline } from '../src/engine.js';
import { loadScene } from './scene.test.js';

function hearing(scene: Scene, listenerId: string, soundId: string) {
  return simulate(scene).hearings.filter(
    (h) => h.listenerId === listenerId && h.soundId === soundId,
  );
}

test('近路重门 vs 远路轻门：储藏室翻箱被休息室巡逻员经远路听见', () => {
  const scene = loadScene('scene-patrol.json');
  const result = simulate(scene);
  const guardBox = result.hearings.filter(
    (h) => h.listenerId === 'guard' && h.soundId === 'box',
  );

  assert.equal(guardBox.length, 1);
  const record = guardBox[0]!;
  // 远路轻门 store->lounge：delay 60，衰减 low 10 / high 15
  assert.equal(record.arrivalTime, 1060);
  assert.equal(record.level.low, 60);
  assert.equal(record.level.high, 45);
  assert.deepEqual(record.bandsHeard.sort(), ['high', 'low']);

  const lowRoute = record.selectedRoutes.low!;
  assert.equal(lowRoute.length, 1);
  assert.equal(lowRoute[0]!.edgeId, 'dLight');
  assert.equal(lowRoute[0]!.enterAt, 1000);

  // 同一场景中近路重门也有波前到达，但两频段都更弱，不会被选中
  const nearWave = result.wavefronts.find(
    (w) =>
      w.soundId === 'box' &&
      w.room === 'lounge' &&
      w.hops.length === 3 &&
      w.hops[0]!.edgeId === 'dSH',
  );
  assert.ok(nearWave !== undefined);
  assert.ok(nearWave.level.low < record.level.low);
});

test('两扇门可闻：岗哨沿 store->hall->postA 收到储藏室声音', () => {
  const scene = loadScene('scene-patrol.json');
  const result = simulate(scene);
  const sentryBox = result.hearings.filter(
    (h) => h.listenerId === 'sentry' && h.soundId === 'box',
  );
  assert.equal(sentryBox.length, 1);
  const record = sentryBox[0]!;
  assert.equal(record.arrivalTime, 1040); // 20 + 20
  assert.equal(record.level.low, 56); // 70-8-6
  assert.equal(record.level.high, 38); // 60-12-10
  assert.deepEqual(record.selectedRoutes.low!.map((h) => h.edgeId), ['dSH', 'dHP']);
});

test('走廊拐角脚步：岗哨同房间听见，休息室巡逻员两频段都未越阈', () => {
  const scene = loadScene('scene-patrol.json');
  const result = simulate(scene);

  const sentrySteps = hearing(scene, 'sentry', 'steps');
  assert.equal(sentrySteps.length, 1);
  assert.equal(sentrySteps[0]!.arrivalTime, 2020);
  assert.equal(sentrySteps[0]!.room, 'postA');

  const guardMiss = result.misses.filter(
    (m) => m.listenerId === 'guard' && m.soundId === 'steps',
  );
  const loungeMiss = guardMiss.find((m) => m.room === 'lounge')!;
  // 唯一抵达 lounge 的路线 hall->store->lounge：25-8-10=7（<12），20-12-15 钳 0（<10）
  assert.equal(loungeMiss.arrivalTime, 2080);
  assert.equal(loungeMiss.level.low, 7);
  assert.equal(loungeMiss.level.high, 0);
  assert.ok(loungeMiss.level.low < loungeMiss.thresholds.low);
  assert.ok(loungeMiss.level.high < loungeMiss.thresholds.high);
  assert.equal(hearing(scene, 'guard', 'steps').length, 0);
});

test('边界关门：knock 在 t=1500 进入重门，同刻关闭事件阻断近路', () => {
  const scene = loadScene('scene-patrol.json');
  const result = simulate(scene);
  const blocked = result.blockedAttempts.find(
    (b) => b.soundId === 'knock' && b.edgeId === 'dHeavy',
  );
  assert.ok(blocked !== undefined);
  assert.equal(blocked!.enterAt, 1500);
  assert.equal(blocked!.from, 'hall');
  assert.equal(blocked!.to, 'pantry');

  // 近路被阻断后，不存在“经重门进入 pantry”的波前；
  // 但 pantry 仍可由远路 hall->store->lounge->pantry 收到（多路径模型的正确行为）
  const viaHeavy = result.wavefronts.filter(
    (w) => w.soundId === 'knock' && w.hops.some((h) => h.edgeId === 'dHeavy'),
  );
  assert.equal(viaHeavy.length, 0);
  const pantryFar = result.wavefronts.find(
    (w) => w.soundId === 'knock' && w.room === 'pantry',
  );
  assert.ok(pantryFar !== undefined);
  assert.deepEqual(
    pantryFar!.hops.map((h) => h.edgeId),
    ['dSH', 'dLight', 'dPL'],
  );
});

test('同刻开关顺序决定边界结果：事件表改为“先关后开”则近路放行', () => {
  const scene = loadScene('scene-patrol.json');
  const heavy = scene.edges.find((e) => e.id === 'dHeavy')!;
  heavy.events = [
    { t: 1500, open: false },
    { t: 1500, open: true },
  ];
  const result = simulate(scene);
  assert.ok(
    !result.blockedAttempts.some((b) => b.soundId === 'knock' && b.edgeId === 'dHeavy'),
  );
  // pantry 收到 knock：80 响度过一道重门后 low 45 / high 35
  const pantry = result.wavefronts.find((w) => w.soundId === 'knock' && w.room === 'pantry');
  assert.ok(pantry !== undefined);
  assert.equal(pantry!.arrivalTime, 1520);
  assert.equal(pantry!.level.low, 45);
  assert.equal(pantry!.level.high, 35);
});

test('回声合并窗口：窗内多条到达只保留最强，窗口后重新开窗', () => {
  const scene = loadScene('scene-patrol.json');
  const result = simulate(scene);
  // clank 90/90 @store t=1200，窗 1000ms
  // 远路 light 1260 到 lounge(low 80)，近路重门链 1270 到 pantry，再 1300 到 lounge
  const guardClank = result.hearings.filter(
    (h) => h.listenerId === 'guard' && h.soundId === 'clank',
  );
  assert.equal(guardClank.length, 1, '同一窗口内只保留一条');
  const winner = guardClank[0]!;
  assert.equal(winner.windowStart, 1260);
  assert.equal(winner.windowEnd, 2260);
  // 远路 light low=80 是最强 low 记录
  assert.equal(winner.level.low, 80);
  assert.equal(winner.selectedRoutes.low!.length, 1);
  assert.equal(winner.selectedRoutes.low![0]!.edgeId, 'dLight');

  // 近路重门链 t=1300 抵达 lounge 的可听记录落在同一窗内，被合并并留痕
  const suppressed = result.suppressed.filter(
    (s) => s.listenerId === 'guard' && s.soundId === 'clank',
  );
  assert.equal(suppressed.length, 1);
  assert.equal(suppressed[0]!.arrivalTime, 1270);
  assert.equal(suppressed[0]!.winnerArrivalTime, 1260);
  assert.equal(suppressed[0]!.windowEnd, 2260);
});

test('回声窗口结束后越过阈值的信号开启下一窗', () => {
  // 小型确定性场景：两条延迟差很大的路径，窗长短于差值
  const scene: Scene = {
    name: 'window-reopen',
    rooms: [
      { id: 's', label: 's', pos: { x: 0, y: 0 } },
      {
        id: 'm',
        label: 'm',
        pos: { x: 1, y: 0 },
      },
      { id: 'l', label: 'l', pos: { x: 2, y: 0 } },
    ],
    edges: [
      { id: 'fast', a: 's', b: 'l', delay: 10, attenuation: { low: 10, high: 10 } },
      { id: 'e1', a: 's', b: 'm', delay: 5, attenuation: { low: 0, high: 0 } },
      { id: 'e2', a: 'm', b: 'l', delay: 200, attenuation: { low: 20, high: 20 } },
    ],
    listeners: [
      {
        id: 'p',
        label: 'p',
        thresholds: { low: 5, high: 5 },
        timeline: [{ t: 0, room: 'l' }],
      },
    ],
    sounds: [
      {
        id: 'snd',
        label: 'snd',
        t: 0,
        room: 's',
        level: { low: 100, high: 100 },
        echoWindow: 100,
      },
    ],
  };
  const result = simulate(scene);
  const records = result.hearings.filter((h) => h.listenerId === 'p');
  assert.equal(records.length, 2);
  assert.equal(records[0]!.arrivalTime, 10); // fast 路径
  assert.equal(records[0]!.windowStart, 10);
  assert.equal(records[1]!.arrivalTime, 205); // 5+200，落在窗外
  assert.equal(records[1]!.windowStart, 205);
});

test('同刻多路线按频段各自选最强，两频段可选中不同路线', () => {
  // 两条等延迟路径：一条保低段、一条保高段
  const scene: Scene = {
    name: 'per-band-pick',
    rooms: [
      { id: 's', label: 's', pos: { x: 0, y: 0 } },
      { id: 'a', label: 'a', pos: { x: 1, y: 0 } },
      { id: 'b', label: 'b', pos: { x: 1, y: 1 } },
      { id: 'l', label: 'l', pos: { x: 2, y: 0 } },
    ],
    edges: [
      { id: 'loPath', a: 's', b: 'l', delay: 10, attenuation: { low: 5, high: 40 } },
      { id: 'e1', a: 's', b: 'a', delay: 5, attenuation: { low: 0, high: 0 } },
      { id: 'e2', a: 'a', b: 'l', delay: 5, attenuation: { low: 40, high: 5 } },
      { id: 'dead', a: 's', b: 'b', delay: 100, attenuation: { low: 0, high: 0 } },
    ],
    listeners: [
      {
        id: 'p',
        label: 'p',
        thresholds: { low: 1, high: 1 },
        timeline: [{ t: 0, room: 'l' }],
      },
    ],
    sounds: [
      {
        id: 'snd',
        label: 'snd',
        t: 0,
        room: 's',
        level: { low: 50, high: 50 },
        echoWindow: 0,
      },
    ],
  };
  const result = simulate(scene);
  const record = result.hearings.find((h) => h.listenerId === 'p')!;
  assert.equal(record.routeCount >= 2, true);
  assert.equal(record.selectedRoutes.low![0]!.edgeId, 'loPath');
  assert.deepEqual(record.selectedRoutes.high!.map((h) => h.edgeId), ['e1', 'e2']);
  assert.equal(record.level.low, 45);
  assert.equal(record.level.high, 45);
});

test('单条路线同一房间只经过一次：环图路线数有界且无重复房间', () => {
  const scene: Scene = {
    name: 'cycle',
    rooms: [
      { id: 'a', label: 'a', pos: { x: 0, y: 0 } },
      { id: 'b', label: 'b', pos: { x: 1, y: 0 } },
      { id: 'c', label: 'c', pos: { x: 2, y: 0 } },
    ],
    edges: [
      { id: 'ab', a: 'a', b: 'b', delay: 1, attenuation: { low: 1, high: 1 } },
      { id: 'bc', a: 'b', b: 'c', delay: 1, attenuation: { low: 1, high: 1 } },
      { id: 'ca', a: 'c', b: 'a', delay: 1, attenuation: { low: 1, high: 1 } },
    ],
    listeners: [],
    sounds: [
      {
        id: 's',
        label: 's',
        t: 0,
        room: 'a',
        level: { low: 100, high: 100 },
        echoWindow: 0,
      },
    ],
  };
  const result = simulate(scene);
  // 三角形从 a 出发的全部简单路线：
  // [a], [a,b], [a,b,c], [a,c], [a,c,b] —— 共 5 条波前，无 [a,b,c,a] 类回头路
  const paths = result.wavefronts.map((wf) => [
    ...wf.hops.map((h) => h.from),
    wf.room,
  ]);
  const pathKeys = paths.map((p) => p.join('->')).sort();
  assert.deepEqual(pathKeys, ['a', 'a->b', 'a->b->c', 'a->c', 'a->c->b']);
  for (const wf of result.wavefronts) {
    const rooms = new Set<string>([wf.room, ...wf.hops.map((h) => h.from)]);
    assert.equal(rooms.size, wf.hops.length + 1);
  }
});

test('响度按非负单位钳制，衰减不会产生负值', () => {
  const scene: Scene = {
    name: 'clamp',
    rooms: [
      { id: 's', label: 's', pos: { x: 0, y: 0 } },
      { id: 'l', label: 'l', pos: { x: 1, y: 0 } },
    ],
    edges: [
      { id: 'e', a: 's', b: 'l', delay: 5, attenuation: { low: 999, high: 999 } },
    ],
    listeners: [
      {
        id: 'p',
        label: 'p',
        thresholds: { low: 0, high: 0 },
        timeline: [{ t: 0, room: 'l' }],
      },
    ],
    sounds: [
      {
        id: 'snd',
        label: 'snd',
        t: 0,
        room: 's',
        level: { low: 10, high: 10 },
        echoWindow: 0,
      },
    ],
  };
  const result = simulate(scene);
  const wf = result.wavefronts.find((w) => w.room === 'l')!;
  assert.equal(wf.level.low, 0);
  assert.equal(wf.level.high, 0);
  // 阈值为 0，响度 0 仍按 >= 判定可听
  assert.equal(result.hearings.length, 1);
});

test('时间轴：共用跳只出现一次，阻断事件与监听员轨迹齐全', () => {
  const scene = loadScene('scene-patrol.json');
  const knock = scene.sounds.find((s) => s.id === 'knock')!;
  const enumerated = enumerateSound(scene, knock);
  const groups = evaluateArrivals(scene, [enumerated]);
  const timeline = buildTimeline(scene, enumerated, groups);

  const enters = timeline.events.filter((e) => e.kind === 'door-enter');
  const keys = enters.map((e) =>
    e.kind === 'door-enter' ? `${e.edgeId}|${e.enterAt}` : '',
  );
  assert.equal(new Set(keys).size, keys.length, '门进入事件不应重复');

  const blocked = timeline.events.filter((e) => e.kind === 'door-blocked');
  assert.equal(blocked.length, 1);
  if (blocked[0]?.kind === 'door-blocked') {
    assert.equal(blocked[0].edgeId, 'dHeavy');
    assert.equal(blocked[0].enterAt, 1500);
  }

  const tracks = new Map(timeline.listenerTracks.map((t) => [t.listenerId, t.points]));
  assert.ok(tracks.get('guard')!.some((p) => p.t === 3000 && p.room === 'pantry'));
  assert.equal(tracks.get('sentry')!.length, 1);
});
