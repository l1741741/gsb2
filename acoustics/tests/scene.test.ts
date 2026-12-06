import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import type { Scene } from '../src/types.js';
import {
  assertValidScene,
  doorOpenAt,
  listenerRoomAt,
  validateScene,
} from '../src/scene.js';
import { simulate } from '../src/engine.js';

const here = dirname(fileURLToPath(import.meta.url));
const dataDir = resolve(here, '..', '..', 'data');

export function loadScene(name: string): Scene {
  const raw = readFileSync(resolve(dataDir, name), 'utf8');
  return assertValidScene(JSON.parse(raw) as unknown);
}

test('门事件：同刻开关按事件表顺序逐条生效，靠后者胜出', () => {
  const edge = {
    id: 'e',
    a: 'r1',
    b: 'r2',
    delay: 10,
    initiallyOpen: true,
    attenuation: { low: 0, high: 0 },
    events: [
      { t: 100, open: false },
      { t: 100, open: true }, // 同刻，数组靠后 -> 最终开
      { t: 200, open: false },
    ],
  };
  assert.equal(doorOpenAt(edge, 99), true);
  assert.equal(doorOpenAt(edge, 100), true);
  assert.equal(doorOpenAt(edge, 199), true);
  assert.equal(doorOpenAt(edge, 200), false);

  // 反转后同刻顺序变成 [开, 关]，靠后者是关 -> 最终关
  const reversed = { ...edge, events: [...edge.events].reverse() };
  assert.equal(doorOpenAt(reversed, 100), false);
  assert.equal(doorOpenAt(reversed, 150), false);
});

test('门状态在声波“进入时刻”读取，而非到达时刻', () => {
  const scene: Scene = {
    name: 'entry-time',
    rooms: [
      { id: 'r1', label: 'r1', pos: { x: 0, y: 0 } },
      { id: 'r2', label: 'r2', pos: { x: 1, y: 0 } },
    ],
    edges: [
      {
        id: 'e',
        a: 'r1',
        b: 'r2',
        delay: 50,
        attenuation: { low: 0, high: 0 },
        initiallyOpen: true,
        // t=120 才关门；声音 t=100 进入，t=150 才到达 -> 进入时门开，应通过
        events: [{ t: 120, open: false }],
      },
    ],
    listeners: [],
    sounds: [
      {
        id: 's',
        label: 's',
        t: 100,
        room: 'r1',
        level: { low: 10, high: 10 },
        echoWindow: 0,
      },
    ],
  };
  const result = simulate(scene);
  assert.deepEqual(result.blockedAttempts, []);
  assert.ok(result.wavefronts.some((w) => w.room === 'r2' && w.arrivalTime === 150));
});

test('监听员位置按到达时刻的时间线读取，移动在刻度瞬间完成', () => {
  const timeline = [
    { t: 0, room: 'a' },
    { t: 100, room: 'b' },
    { t: 200, room: 'c' },
  ];
  assert.equal(listenerRoomAt(timeline, 0), 'a');
  assert.equal(listenerRoomAt(timeline, 99), 'a');
  assert.equal(listenerRoomAt(timeline, 100), 'b');
  assert.equal(listenerRoomAt(timeline, 150), 'b');
  assert.equal(listenerRoomAt(timeline, 200), 'c');
  assert.equal(listenerRoomAt(timeline, 999), 'c');
});

test('场景校验：拒绝负值、未知房间引用、乱序时间线', () => {
  const bad = JSON.parse(JSON.stringify(loadScene('scene-patrol.json'))) as Scene;
  assert.deepEqual(validateScene(bad), []);

  bad.sounds[0]!.level.low = -1;
  assert.ok(validateScene(bad).some((m) => m.includes('level.low')));

  const bad2 = JSON.parse(JSON.stringify(loadScene('scene-patrol.json'))) as Scene;
  bad2.edges[0]!.a = 'ghost';
  assert.ok(validateScene(bad2).some((m) => m.includes('ghost')));

  const bad3 = JSON.parse(JSON.stringify(loadScene('scene-patrol.json'))) as Scene;
  bad3.listeners[0]!.timeline = [
    { t: 100, room: 'lounge' },
    { t: 50, room: 'pantry' },
  ];
  assert.ok(validateScene(bad3).some((m) => m.includes('升序')));
});

test('两个示例场景均通过校验', () => {
  assert.doesNotThrow(() => loadScene('scene-patrol.json'));
  assert.doesNotThrow(() => loadScene('scene-swap.json'));
});
