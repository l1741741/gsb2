import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { Replay, describeReason, stepDigest } from '../dist/recording.js';

const file = process.argv[2];
if (!file) {
  console.error('usage: node scripts/run-scenario.mjs <recording.json>');
  process.exit(2);
}

const recording = JSON.parse(readFileSync(resolve(file), 'utf8'));
const replay = new Replay(recording);

console.log(`recording: ${replay.recordingName}`);
console.log(`steps: ${replay.stepCount} (+1 initial), layout revision ends at ${replay.at(replay.stepCount).layoutRevision}`);
for (const warning of replay.validation.warnings) console.log(`warning: ${warning}`);
for (const warning of replay.engine.warnings) console.log(`warning: ${warning}`);
console.log('');

for (let step = 0; step <= replay.stepCount; step += 1) {
  const result = replay.at(step);
  const tag = result.event
    ? result.event.type === 'key'
      ? `key ${result.event.key}`
      : `layout ${result.event.ops.map((op) => op.op).join('+')}`
    : 'initial';
  const focus = result.focus ? `${result.focus.itemId}/${result.focus.groupId}` : '(none)';
  const overlay = result.overlay ? `${result.overlay.open ? 'OPEN' : 'closed'}` : 'none';
  const scroll = result.scroll.map((entry) => `${entry.groupId} x=${entry.x} y=${entry.y}`).join(', ') || 'none';
  console.log(`#${step} @${result.at} ${tag}  focus=${focus}  overlay=${overlay}  scroll=${scroll}`);
  console.log(`   ${describeReason(result.reason).replaceAll('\n', '\n   ')}`);
  if (result.error) console.log(`   error: ${result.error}`);
}

console.log('\nseek consistency:');
const mismatches = [];
for (let step = 0; step <= replay.stepCount; step += 1) {
  const replayed = replay.replayTo(step);
  if (stepDigest(replayed.result) !== replay.digestAt(step)) mismatches.push(step);
}
if (mismatches.length === 0) {
  console.log('every step matches a fresh replay from 0');
} else {
  console.log(`mismatch at steps ${mismatches.join(', ')}`);
  process.exitCode = 1;
}
