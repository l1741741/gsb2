import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildTrack } from '../src/track.js';
import { cutShot, shotToLocalMs, shotToSourceMs, sampleShotWeights } from '../src/shot.js';
import { sampleWeights } from '../src/weights.js';
import { buildDemoData } from '../src/demo.js';

test('片段本地时间与源时间互逆映射，重设起点后仍成立', () => {
  const demo = buildDemoData();
  const { track } = buildTrack(demo.characterId, demo.segments, demo.poseTable, demo.options);
  const shot = cutShot(track, demo.shots[1]!); // newStartMs = 500
  assert.equal(shot.durationMs, 500);
  assert.equal(shotToSourceMs(shot, 500), 600);
  assert.equal(shotToLocalMs(shot, 600), 500);
  assert.equal(shotToSourceMs(shot, 1000), 1100);
});

test('同一源时间点：源轨道与片段权重逐位相等', () => {
  const demo = buildDemoData();
  const { track } = buildTrack(demo.characterId, demo.segments, demo.poseTable, demo.options);
  const shot = cutShot(track, demo.shots[0]!);
  for (const sourceMs of [1450, 1480, 1500, 1600, 1750, 1899.5]) {
    const localMs = shotToLocalMs(shot, sourceMs);
    const fromTrack = sampleWeights(track, sourceMs);
    const fromShot = sampleShotWeights(shot, localMs);
    assert.deepEqual(fromShot, fromTrack, `sourceMs=${sourceMs}`);
  }
});

test('切点从重音内部穿过：片段头部姿势为闭唇锁 M=1，而非张着嘴', () => {
  const demo = buildDemoData();
  const { track } = buildTrack(demo.characterId, demo.segments, demo.poseTable, demo.options);
  const shot = cutShot(track, demo.shots[0]!); // 1450 切入，s11 M(1420–1500) 内部
  assert.equal(shot.head.closureLocked, true);
  assert.equal(shot.head.weights.M, 1);
  assert.equal(shot.head.openness, 0);
  // 头部与同时间的源轨一致
  assert.deepEqual(shot.head.weights, sampleWeights(track, 1450));
});

test('末尾携带源轨道在切点结束时刻的姿势', () => {
  const demo = buildDemoData();
  const { track } = buildTrack(demo.characterId, demo.segments, demo.poseTable, demo.options);
  const shot = cutShot(track, demo.shots[2]!);
  assert.deepEqual(shot.tail.weights, sampleWeights(track, 2700));
  assert.equal(shot.tail.dominantViseme, 'O');
});

test('超出轨道或反向区间的镜头定义被拒绝', () => {
  const demo = buildDemoData();
  const { track } = buildTrack(demo.characterId, demo.segments, demo.poseTable, demo.options);
  assert.throws(() => cutShot(track, { id: 'bad', sourceStartMs: 0, sourceEndMs: 99999 }));
  assert.throws(() => cutShot(track, { id: 'bad', sourceStartMs: 500, sourceEndMs: 400 }));
});
