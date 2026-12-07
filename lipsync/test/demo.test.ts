import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildTrack } from '../src/track.js';
import { cutShot } from '../src/shot.js';
import { sampleFrames, shotFrameOwner, trackFrameOwner } from '../src/frames.js';
import { buildDemoData } from '../src/demo.js';

test('端到端：合成轨包含闭唇重音、极短连发、停顿、缺标签、未知标签', () => {
  const demo = buildDemoData();
  const { track, report } = buildTrack(
    demo.characterId,
    demo.segments,
    demo.poseTable,
    demo.options,
  );

  // 三个闭唇重音（s04 M、s05 P、s11 M、s17 M）
  const accents = demo.segments.filter((s) => s.accent);
  assert.ok(accents.length >= 3);
  assert.ok(report.closureWindows.length >= 3);

  // 极短连发：s07–s10 均不超过 50ms
  const bursts = demo.segments.filter((s) => s.id >= 's07' && s.id <= 's10');
  assert.equal(bursts.length, 4);
  assert.ok(bursts.every((s) => s.endMs - s.startMs <= 50));

  // 停顿存在：s03 结束 520，s04 开始 680
  assert.equal(track.segments[3]!.id, 's04');
  assert.equal(track.segments[3]!.startMs, 680);

  // 缺标签与未知标签
  assert.deepEqual(report.missingLabel.map((x) => x.segmentId), ['s14']);
  assert.deepEqual(report.unknownLabel.map((x) => x.segmentId), ['s15']);

  // 两种帧率都能导出全部镜头
  for (const fps of demo.frameRates) {
    assert.ok([24, 60].includes(fps));
    const trackFrames = sampleFrames(trackFrameOwner(track), fps);
    assert.ok(trackFrames.length > 0);
    for (const shotInput of demo.shots) {
      const shot = cutShot(track, shotInput);
      const shotFrames = sampleFrames(shotFrameOwner(shot), fps);
      assert.ok(shotFrames.length > 0, `shot ${shotInput.id} @ ${fps}fps 无帧`);
    }
  }
});

test('端到端：切点穿过重音内部的镜头在两种帧率下首帧均为全闭 M', () => {
  const demo = buildDemoData();
  const { track } = buildTrack(demo.characterId, demo.segments, demo.poseTable, demo.options);
  const shot = cutShot(track, demo.shots[0]!);
  for (const fps of demo.frameRates) {
    const first = sampleFrames(shotFrameOwner(shot), fps)[0]!;
    assert.equal(first.weights.M, 1, `fps=${fps} 首帧未保持闭唇`);
    assert.equal(first.closureLocked, true);
  }
});
