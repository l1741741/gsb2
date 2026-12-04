import test from 'node:test';
import assert from 'node:assert/strict';
import { buildSampleChart } from '../src/sample.ts';
import { validateChart } from '../src/validate.ts';
import { createTimeline } from '../src/timeline.ts';
import { Transport, sortNotesForNavigation, stepNote } from '../src/transport.ts';

function setup() {
  const chart = validateChart(buildSampleChart());
  const timeline = createTimeline(chart);
  const transport = new Transport(timeline);
  const ordered = sortNotesForNavigation(chart.notes, timeline);
  return { chart, timeline, transport, ordered };
}

test('播放、拖动、单步跳到同一音符都落在同一份时间换算的相同位置', () => {
  const { timeline, transport, ordered } = setup();
  const target = chart_n14(ordered);
  assert.ok(target);
  const expectedTime = timeline.timeAtTick(target.tick); // 4795

  // 路径 A：单步跳到 n14
  transport.seekNote(target);
  assert.equal(transport.timeMs, expectedTime);
  assert.equal(transport.snapshot().tick, timeline.tickAtTime(expectedTime).tick);

  // 路径 B：暂停后拖动到同一谱面格（画布拖动等价于 seekTick / seekTime）
  transport.pause();
  transport.seekTime(1234); // 先拖到别处
  transport.seekTick(target.tick);
  assert.equal(transport.timeMs, expectedTime);

  // 路径 C：播放推进到同一播放器时间
  transport.reset();
  transport.play(0);
  // 模拟若干 rAF 帧，每帧 16ms，直到越过目标
  let now = 0;
  while (transport.timeMs < expectedTime && now < 20_000) {
    now += 16;
    transport.advance(now);
  }
  assert.ok(Math.abs(transport.timeMs - expectedTime) <= 16,
    `播放停在 ${transport.timeMs}，目标 ${expectedTime}`);
  // 再用 seekTime 精确对齐（拖动定位的等价操作）
  transport.seekTime(expectedTime);
  assert.equal(transport.timeMs, expectedTime);
  assert.ok(Math.abs(transport.snapshot().tick - timeline.tickAtTime(expectedTime).tick) < 1e-9);
});

function chart_n14(ordered: ReturnType<typeof sortNotesForNavigation>) {
  return ordered.find((note) => note.id === 'n14') ?? null;
}

test('单步跳转按时间排序遍历全部音符，边界返回 null', () => {
  const { ordered } = setup();
  const first = ordered[0];
  assert.equal(first?.id, 'n01'); // n01/n02 同在 0ms，id 排序 n01 在前
  const fromFirst = stepNote(ordered, first?.id, 1);
  assert.ok(fromFirst);
  assert.equal(fromFirst?.id, 'n02'); // 同刻另一轨 n02
  const afterN14 = stepNote(ordered, 'n14', 1);
  assert.equal(afterN14?.id, 'n15'); // n14@4795 → n15@5020
  const beforeN14 = stepNote(ordered, 'n14', -1);
  assert.equal(beforeN14?.id, 'n13');
  // 从末尾再下一步为空；从头前一步为最后一个
  const last = ordered[ordered.length - 1];
  assert.equal(stepNote(ordered, last?.id, 1), null);
  assert.equal(stepNote(ordered, undefined, 1)?.id, 'n01');
  assert.equal(stepNote(ordered, undefined, -1)?.id, last?.id);
});

test('停拍期间走带时间继续增长且快照谱面位置锁定 tick48', () => {
  const { transport } = setup();
  transport.seekTime(2700); // 停拍入口前 20ms
  transport.play(1000);
  transport.advance(1016); // +16 → 2716
  assert.equal(transport.timeMs, 2716);
  transport.advance(1032); // +16 → 2732，进入停拍 [2720,3220)
  const snap = transport.snapshot();
  assert.equal(snap.timeMs, 2732);
  assert.equal(snap.tick, 48);
  assert.equal(snap.inStop, true);
  transport.advance(1600); // 帧间隔被截断到 250ms：2732+250=2982，仍在停拍
  assert.equal(transport.timeMs, 2982);
  assert.equal(transport.snapshot().tick, 48);
  assert.equal(transport.snapshot().inStop, true);
});

test('播放到谱面末尾自动暂停并停在 duration', () => {
  const { transport, timeline } = setup();
  transport.play(0);
  let now = 0;
  for (let i = 0; i < 1000 && transport.playing; i += 1) {
    now += 100;
    transport.advance(now);
  }
  assert.equal(transport.playing, false);
  assert.equal(transport.timeMs, timeline.durationMs);
});

test('seek 后帧基准重置不会产生时间跳变', () => {
  const { transport } = setup();
  transport.play(0);
  transport.advance(16); // time ≈ 16
  transport.seekTime(1000);
  transport.advance(32); // 上一帧基准被清空 → 以 32 为基准，本帧不推进
  assert.equal(transport.timeMs, 1000);
  transport.advance(48); // +16
  assert.equal(transport.timeMs, 1016);
});
