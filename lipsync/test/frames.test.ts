import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildTrack } from '../src/track.js';
import { cutShot } from '../src/shot.js';
import { frameCountFor, sampleFrames, shotFrameOwner, trackFrameOwner } from '../src/frames.js';
import { buildFrameExport } from '../src/export.js';
import { buildDemoData } from '../src/demo.js';
import { frameToMs } from '../src/time.js';

const demo = buildDemoData();
const built = buildTrack(demo.characterId, demo.segments, demo.poseTable, demo.options);
const track = built.track;

test('帧时间规则：帧 N 位于 N*1000/fps，24fps 与 60fps 时间关系正确', () => {
  assert.equal(frameToMs(0, 24), 0);
  assert.ok(Math.abs(frameToMs(1, 24) - 1000 / 24) < 1e-12);
  assert.ok(Math.abs(frameToMs(30, 60) - 500) < 1e-12);
  const count24 = frameCountFor(track.durationMs, 24);
  const count60 = frameCountFor(track.durationMs, 60);
  assert.equal(count24, Math.ceil((2700 * 24) / 1000));
  assert.equal(count60, 162);
});

test('预览采样与导出结构使用同一份 sampleFrames 输出（同一规则）', () => {
  const owner = trackFrameOwner(track);
  const frames = sampleFrames(owner, 24);
  const exported = buildFrameExport(owner, 24, frames);
  assert.equal(exported.frames.length, frames.length);
  assert.equal(exported.samplingRule.frameTimeMs, 'frame * 1000 / fps');
  for (const row of exported.frames) {
    const source = frames[row.frame]!;
    assert.equal(row.localMs, Math.round(source.localMs * 1e6) / 1e6);
    assert.equal(row.sourceMs, Math.round(source.sourceMs * 1e6) / 1e6);
    assert.equal(row.dominantViseme, source.dominantViseme);
    // 权重列顺序与声明的 visemeKeys 一致
    assert.equal(row.weights.length, exported.visemeKeys.length);
  }
});

test('每帧权重合计为 1，且合唇锁帧闭唇键独占权重', () => {
  for (const fps of demo.frameRates) {
    const frames = sampleFrames(trackFrameOwner(track), fps);
    for (const f of frames) {
      const sum = Object.values(f.weights).reduce((a, b) => a + b, 0);
      assert.ok(Math.abs(sum - 1) < 1e-9, `fps=${fps} frame=${f.frame} sum=${sum}`);
      if (f.closureLocked) {
        assert.equal(f.dominantViseme === 'M' || f.dominantViseme === 'P', true);
        assert.equal(f.weights[f.dominantViseme], 1);
      }
    }
  }
});

test('24fps 与 60fps 下都至少有一帧落在重音 s11 的合唇窗内', () => {
  // s11: M 1420–1500，合唇窗 1400–1520
  for (const fps of demo.frameRates) {
    const frames = sampleFrames(trackFrameOwner(track), fps);
    const locked = frames.filter(
      (f) => f.sourceMs >= 1400 && f.sourceMs <= 1520 && f.closureLocked,
    );
    assert.ok(locked.length > 0, `fps=${fps} 合唇窗内无采样帧`);
    assert.ok(locked.every((f) => f.weights.M === 1));
  }
});

test('镜头帧：sourceMs = 切点起点 + (本地时间 - newStartMs)，权重与源轨同时刻一致', () => {
  const shot = cutShot(track, demo.shots[0]!);
  const owner = shotFrameOwner(shot);
  const frames = sampleFrames(owner, 24);
  const exported = buildFrameExport(owner, 24, frames, shot);
  assert.equal(exported.owner.shot?.sourceStartMs, 1450);
  for (const f of frames) {
    assert.ok(Math.abs(f.sourceMs - (1450 + (f.localMs - shot.newStartMs))) < 1e-9);
    const trackWeights = sampleFrames(trackFrameOwner(track), 24);
    const sameSource = trackWeights.find(
      (g) => Math.abs(g.localMs - f.sourceMs) < 1e-9,
    );
    if (sameSource) assert.deepEqual(f.weights, sameSource.weights);
  }
  // 第 0 帧就是切点头部姿势
  assert.equal(frames[0]!.closureLocked, true);
  assert.equal(frames[0]!.weights.M, 1);
});

test('重设起点的镜头：本地 0 帧对应 newStartMs，源时间换算正确', () => {
  const shot = cutShot(track, demo.shots[1]!); // newStartMs=500, source 600–1100
  const frames = sampleFrames(shotFrameOwner(shot), 60);
  assert.equal(frames[0]!.localMs, 500);
  assert.equal(frames[0]!.sourceMs, 600);
});
