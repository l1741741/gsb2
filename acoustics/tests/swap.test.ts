import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Scene } from '../src/types.js';
import { simulate } from '../src/engine.js';
import { loadScene } from './scene.test.js';

test('位置互换：互换前甲在北房直接听见，乙要经走廊；互换后对调', () => {
  const scene = loadScene('scene-swap.json');
  const result = simulate(scene);

  // early: t=1000 北房发声，甲 t<2000 在北房 -> t=1000 原地听见
  const earlyP1 = result.hearings.find(
    (h) => h.soundId === 'early' && h.listenerId === 'p1',
  )!;
  assert.equal(earlyP1.arrivalTime, 1000);
  assert.equal(earlyP1.room, 'north');
  assert.equal(earlyP1.selectedRoutes.low!.length, 0);

  // 乙在南房：north->corr(30)->south(30)，t=1060
  const earlyP2 = result.hearings.find(
    (h) => h.soundId === 'early' && h.listenerId === 'p2',
  )!;
  assert.equal(earlyP2.arrivalTime, 1060);
  assert.deepEqual(earlyP2.selectedRoutes.low!.map((h) => h.edgeId), ['dNC', 'dCS']);

  // late: t=5000 北房发声，甲已到南房，乙已到北房
  const lateP2 = result.hearings.find(
    (h) => h.soundId === 'late' && h.listenerId === 'p2',
  )!;
  assert.equal(lateP2.arrivalTime, 5000);
  assert.equal(lateP2.room, 'north');

  const lateP1 = result.hearings.find(
    (h) => h.soundId === 'late' && h.listenerId === 'p1',
  )!;
  assert.equal(lateP1.arrivalTime, 5060);
  assert.equal(lateP1.room, 'south');
});

test('单向通风口：只能 north->duct，duct 侧没有反向波前', () => {
  const scene = loadScene('scene-swap.json');
  const result = simulate(scene);

  // breath 在北房，低段衰减少 -> duct 在 t=1540 收到 low 45（无监听员，仅波前）
  const ductWave = result.wavefronts.find(
    (w) => w.soundId === 'breath' && w.room === 'duct',
  );
  assert.ok(ductWave !== undefined);
  assert.equal(ductWave!.arrivalTime, 1540);
  assert.equal(ductWave!.level.low, 45);
  assert.equal(ductWave!.level.high, 10); // 40-30

  // 从任何声音出发都不应存在 duct -> north 的跳
  for (const wf of result.wavefronts) {
    for (const hop of wf.hops) {
      assert.notDeepEqual([hop.from, hop.to], ['duct', 'north']);
    }
  }
});

test('单向边在反向尝试时不可进入（构造反向发声验证）', () => {
  const scene = loadScene('scene-swap.json');
  scene.sounds.push({
    id: 'backflow',
    label: '反向试探',
    t: 6000,
    room: 'duct',
    level: { low: 80, high: 80 },
    echoWindow: 0,
  });
  const result = simulate(scene);
  const rooms = result.wavefronts
    .filter((w) => w.soundId === 'backflow')
    .map((w) => w.room);
  // duct 是死路（唯一连接是只进不出的单向门），波前停在 duct
  assert.deepEqual(rooms.sort(), ['duct']);
});

test('互换期间两人同在走廊：信号到达走廊时两人都在场评估', () => {
  const scene: Scene = loadScene('scene-swap.json') as Scene;
  // 新增一个 t=3000 北房声音，30ms 后到走廊，两人 2000~4000 都在走廊
  scene.sounds.push({
    id: 'mid',
    label: '互换中响动',
    t: 3000,
    room: 'north',
    level: { low: 60, high: 60 },
    echoWindow: 0,
  });
  const result = simulate(scene);
  const mid = result.hearings.filter((h) => h.soundId === 'mid');
  assert.equal(mid.length, 2);
  for (const record of mid) {
    assert.equal(record.room, 'corr');
    assert.equal(record.arrivalTime, 3030);
    assert.equal(record.level.low, 45);
  }
});
