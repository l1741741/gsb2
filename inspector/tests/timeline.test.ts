import test from 'node:test';
import assert from 'node:assert/strict';
import { buildSampleChart, EXPECTED_TIME_TABLE } from '../src/sample.ts';
import { validateChart } from '../src/validate.ts';
import { createTimeline, formatClock, formatMs } from '../src/timeline.ts';

function sampleTimeline() {
  return createTimeline(validateChart(buildSampleChart()));
}

test('测试表中每个节拍/格的预期毫秒值都与唯一时间换算一致', () => {
  const timeline = sampleTimeline();
  for (const row of EXPECTED_TIME_TABLE) {
    if (row.viaTimeInverse) {
      // 停拍出口这类「同一谱面格对应两个播放器时间」的行：从时间反查谱面位置。
      const pos = timeline.tickAtTime(row.expectedMs);
      assert.equal(
        pos.tick,
        row.tick,
        `时间 ${row.expectedMs} ms 应仍落在 tick=${row.tick}（${row.context}），实际 tick=${pos.tick}`,
      );
      const band = timeline.stopBands.find((b) => b.tick === row.tick);
      assert.ok(band);
      assert.equal(band?.exitTimeMs, row.expectedMs);
      continue;
    }
    const actual = timeline.timeAtTick(row.tick);
    assert.equal(
      actual,
      row.expectedMs,
      `tick=${row.tick}（${row.context}）预期 ${row.expectedMs} ms，实际 ${actual} ms`,
    );
  }
});

test('关键节拍值固定为设计值（125→150→100 BPM 与 500ms 停拍）', () => {
  const timeline = sampleTimeline();
  assert.equal(timeline.timeAtTick(0), 0);
  assert.equal(timeline.timeAtTick(8), 480);   // 125 BPM: 60ms/格
  assert.equal(timeline.timeAtTick(32), 1920); // 变速边界
  assert.equal(timeline.timeAtTick(40), 2320); // 150 BPM: 50ms/格
  // tick48 是停拍锚点：触发时刻 = 停拍入口 2720，而不是出口
  assert.equal(timeline.timeAtTick(48), 2720);
  const band = timeline.stopBands.find((b) => b.tick === 48);
  assert.ok(band);
  assert.equal(band.entryTimeMs, 2720);
  assert.equal(band.exitTimeMs, 3220);
  assert.equal(timeline.timeAtTick(56), 3820); // 3220 + 8*75
  assert.equal(timeline.timeAtTick(64), 4420);
  assert.equal(timeline.timeAtTick(69), 4795); // n14
  assert.equal(timeline.timeAtTick(80), 5620);
  assert.equal(timeline.durationMs, 6820);
});

test('停拍区间内播放器时间前进而谱面位置锁定在当前拍点', () => {
  const timeline = sampleTimeline();
  const inside1 = timeline.tickAtTime(2800);
  assert.equal(inside1.inStop, true);
  assert.equal(inside1.tick, 48);
  assert.equal(inside1.stopRemainingMs, 420);

  const inside2 = timeline.tickAtTime(3219.999);
  assert.equal(inside2.inStop, true);
  assert.equal(inside2.tick, 48);

  // 入口时刻本身：音符在入口侧触发，位置即锚点（不算停拍平台内部）
  const atEntry = timeline.tickAtTime(2720);
  assert.equal(atEntry.tick, 48);
  assert.equal(atEntry.inStop, false);

  // 出口时刻：谱面恢复推进，tick 仍从 48 开始
  const atExit = timeline.tickAtTime(3220);
  assert.equal(atExit.inStop, false);
  assert.ok(Math.abs(atExit.tick - 48) < 1e-9);

  // 停拍之后的时间反查回到速度推进
  const after = timeline.tickAtTime(3820);
  assert.ok(Math.abs(after.tick - 56) < 1e-9);
});

test('时间正查 / 反查在速度段内互为逆映射', () => {
  const timeline = sampleTimeline();
  const band = timeline.stopBands.find((b) => b.tick === 48);
  assert.ok(band);
  const probeTimes = [0, 123.4, 480, 1920, 2320, 2720, 3000, 3220, 4420, 4795, 5620, 6820];
  for (const time of probeTimes) {
    const pos = timeline.tickAtTime(time);
    // 停拍平台及其两端边界都映射到锚点 tick=48；锚点的正查取入口侧时刻。
    if (time >= band.entryTimeMs && time <= band.exitTimeMs) {
      assert.equal(pos.tick, 48, `time=${time} 应锁定 tick48`);
      assert.equal(timeline.timeAtTick(48), band.entryTimeMs);
      continue;
    }
    const roundTripped = timeline.timeAtTick(pos.tick);
    assert.ok(
      Math.abs(roundTripped - time) < 1e-6,
      `time=${time} → tick=${pos.tick} → time=${roundTripped}`,
    );
  }
});

test('拍位置同时给出拍数与拍内整数格', () => {
  const timeline = sampleTimeline();
  assert.deepEqual(
    { beat: timeline.beatAtTick(0).beat, beatNumber: timeline.beatAtTick(0).beatNumber, cell: timeline.beatAtTick(0).cell },
    { beat: 0, beatNumber: 1, cell: 0 },
  );
  const at48 = timeline.beatAtTick(48);
  assert.equal(at48.beat, 6);
  assert.equal(at48.beatNumber, 7);
  assert.equal(at48.cell, 0);
  assert.equal(at48.beatText, '6.00');
  const at9 = timeline.beatAtTick(9);
  assert.equal(at9.beat, 1.125);
  assert.equal(at9.beatNumber, 2);
  assert.equal(at9.cell, 1);
  assert.equal(at9.beatText, '1.13'); //  HUD 用两位小数坐标；精确分数看 beat / cell
});

test('格式化输出稳定可读', () => {
  assert.equal(formatMs(4795), '4795 ms');
  assert.equal(formatMs(60.5), '60.5 ms');
  assert.equal(formatClock(4795), '00:04.795');
  assert.equal(formatClock(3220), '00:03.220');
});

test('无停拍、恒定速度的谱面按线性格换算', () => {
  const chart = validateChart({
    divisions: 4,
    initialBpm: 120,
    tracks: [{ id: 't1', name: 'T1' }],
    notes: [
      { id: 'a', trackId: 't1', type: 'tap', tick: 0 },
      { id: 'b', trackId: 't1', type: 'tap', tick: 16 },
    ],
  });
  const timeline = createTimeline(chart);
  // 120 BPM、4 格/拍 → 每格 125ms
  assert.equal(timeline.timeAtTick(4), 500);
  assert.equal(timeline.timeAtTick(8), 1000);
  assert.equal(timeline.durationMs, chart.endTick * 125);
  assert.equal(timeline.stopBands.length, 0);
});
