import test from 'node:test';
import assert from 'node:assert/strict';
import { makeHarness } from '../demo/scenes/three-rooms.ts';
import { scriptTiming, runReplay, replaySteps } from '../demo/blocks/replay.ts';

test('the replay script matches every checkpoint', async () => {
  const harness = makeHarness(undefined, scriptTiming);
  const results = await runReplay(harness);
  assert.equal(results.length, replaySteps.length);
  for (const result of results) {
    assert.deepEqual(result.mismatches, [], `step "${result.step.label}"`);
  }
});

test('every checkpoint shows at most one instance of each stable id', async () => {
  const harness = makeHarness(undefined, scriptTiming);
  const results = await runReplay(harness);
  for (const { step, checkpoint } of results) {
    const counts: Record<string, number> = {};
    for (const id of checkpoint.ids) counts[id] = (counts[id] ?? 0) + 1;
    for (const [id, count] of Object.entries(counts)) {
      assert.equal(count, 1, `step "${step.label}" has ${count} instances of ${id}`);
    }
    assert.deepEqual(checkpoint.sharedIds.filter((id) => counts[id] !== 1), [], `step "${step.label}" shared ids`);
  }
});
