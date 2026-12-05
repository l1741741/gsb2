/**
 * Run the replay script against the block scene and print a table of
 * entity counts and edited state at every checkpoint. Exit code 1 when any
 * expectation fails.
 */
import { makeHarness } from '../demo/scenes/three-rooms.ts';
import { runReplay, scriptTiming } from '../demo/blocks/replay.ts';

async function main(): Promise<void> {
  const harness = makeHarness(undefined, scriptTiming);
  const results = await runReplay(harness);
  let failed = 0;
  for (const result of results) {
    const { step, checkpoint, mismatches } = result;
    const counts = countIds(checkpoint.ids);
    const state = Object.entries(checkpoint.state)
      .map(([id, value]) => `${id}=${JSON.stringify(value)}`)
      .join(' ');
    console.log(`\n[t=${pad(checkpoint.timeMs)}] ${step.label}`);
    console.log(`  focus=${checkpoint.focusBlock} resident=${checkpoint.resident.join(',')}`);
    console.log(`  blocks=${checkpoint.statuses.join(' ')}`);
    console.log(`  visible(${checkpoint.placedCount})=${JSON.stringify(counts)} references=${checkpoint.referenceCount} shared=${checkpoint.sharedIds.join(',') || '-'}`);
    if (checkpoint.failures && Object.keys(checkpoint.failures).length > 0) {
      console.log(`  failures=${JSON.stringify(checkpoint.failures)}`);
    }
    console.log(`  state ${state}`);
    console.log(`  ignored=${checkpoint.stats.settlementsIgnored} applied=${checkpoint.stats.settlementsApplied} started=${checkpoint.stats.requestsStarted}`);
    if (mismatches.length > 0) {
      failed += 1;
      for (const problem of mismatches) console.log(`  MISMATCH ${problem}`);
    }
  }
  console.log(failed === 0 ? `\nAll ${results.length} checkpoints match.` : `\n${failed} checkpoint(s) mismatched.`);
  if (failed > 0) process.exitCode = 1;
}

function countIds(ids: readonly string[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const id of ids) counts[id] = (counts[id] ?? 0) + 1;
  return counts;
}

function pad(ms: number): string {
  return `${ms}ms`.padStart(8);
}

await main();
