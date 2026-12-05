import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { SCENARIOS } from '../src/scenarios.ts';
import { ReplayPlayer } from '../src/replay.ts';

interface GoldenFrame {
  step: number;
  time: number;
  positions: Array<[number, number]>;
  broken: string[];
}

interface GoldenFile {
  scenario: string;
  fixedDt: number;
  duration: number;
  frames: GoldenFrame[];
  breakEvents: Array<{ linkId: string; time: number; step: number }>;
  failure: { reason: string; obstacleId: string | null; time: number; step: number } | null;
}

const GOLDEN_DIR = join(import.meta.dirname, 'golden');

async function loadGolden(id: string): Promise<GoldenFile> {
  return JSON.parse(await readFile(join(GOLDEN_DIR, `${id}.json`), 'utf8')) as GoldenFile;
}

for (const definition of SCENARIOS) {
  test(`金标准 ${definition.id}：重建重放与提交指纹逐位一致`, async () => {
    const golden = await loadGolden(definition.id);
    const built = definition.build();
    const player = new ReplayPlayer(built.spec, structuredClone(built.script));

    for (const frame of golden.frames) {
      player.advance(frame.time);
      const state = player.state();
      // 失败时引擎停在出错前的已完成步号与时刻；错误本身的时刻在 failure.time。
      if (state.failure) {
        assert.equal(Number(state.failure.time.toFixed(9)), frame.time);
      } else {
        assert.equal(state.step, frame.step);
        assert.equal(Number(state.time.toFixed(9)), frame.time);
      }
      assert.deepEqual(
        state.positions.map((point) => [Number(point.x.toFixed(9)), Number(point.y.toFixed(9))]),
        frame.positions,
      );
      assert.deepEqual([...state.brokenLinks].sort(), [...frame.broken].sort());
      // 失败帧是金标准的最后一帧：播放器在此停机，不再继续推进。
      if (state.failure) break;
    }

    const finalState = player.state();
    assert.deepEqual(
      finalState.events.map((event) => ({ linkId: event.linkId, time: event.time, step: event.step })),
      golden.breakEvents.map((event) => ({ linkId: event.linkId, time: event.time, step: event.step })),
    );
    if (golden.failure) {
      assert.ok(finalState.failure);
      assert.equal(finalState.failure!.reason, golden.failure.reason);
      assert.equal(finalState.failure!.obstacleId, golden.failure.obstacleId);
      assert.equal(finalState.failure!.step, golden.failure.step);
    } else {
      assert.equal(finalState.failure, null);
    }
  });

  test(`金标准 ${definition.id}：seek 到每个采样帧与连续推进一致`, async () => {
    const golden = await loadGolden(definition.id);
    const built = definition.build();

    const continuous = new ReplayPlayer(built.spec, structuredClone(built.script));
    for (const frame of golden.frames) continuous.advance(frame.time);

    // 全新播放器只靠 seek 跳跃到达同一组时刻。
    const jumping = new ReplayPlayer(definition.build().spec, structuredClone(built.script));
    for (const frame of golden.frames) {
      jumping.seek(frame.time);
      const a = continuous.state();
      const b = jumping.state();
      if (a.step === b.step) {
        assert.deepEqual(
          b.positions.map((point) => [Number(point.x.toFixed(9)), Number(point.y.toFixed(9))]),
          a.positions.map((point) => [Number(point.x.toFixed(9)), Number(point.y.toFixed(9))]),
        );
      }
    }
  });
}
