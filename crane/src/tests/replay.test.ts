import assert from 'node:assert/strict';
import test from 'node:test';
import { GameEngine } from '../engine/engine.js';
import { LEVEL_1, LEVEL_2 } from '../engine/levels.js';
import {
  assertDeterministic,
  decodeLog,
  encodeLog,
  replay,
  stateDigest,
} from '../engine/replay.js';
import type { Action } from '../engine/types.js';

const L1_SCRIPT: Action[] = [
  { type: 'lift', crane: 'A' },
  { type: 'move', crane: 'A', dir: 1 },
  { type: 'move', crane: 'B', dir: -1 },
  { type: 'move', crane: 'B', dir: -1 },
  { type: 'handover', from: 'A', to: 'B' },
  { type: 'move', crane: 'B', dir: 1 },
  { type: 'move', crane: 'B', dir: 1 },
  { type: 'move', crane: 'B', dir: 1 },
  { type: 'move', crane: 'B', dir: 1 },
  { type: 'move', crane: 'B', dir: 1 },
  { type: 'lower', crane: 'B' },
];

test('replay reproduces the live engine state digest for L1', () => {
  const engine = new GameEngine(LEVEL_1);
  for (const action of L1_SCRIPT) engine.apply(action);
  const live = engine.getState();

  const result = replay(LEVEL_1, L1_SCRIPT);
  assert.equal(result.solved, true);
  assert.equal(result.finalDigest, stateDigest(live));
  assert.equal(result.states.length, L1_SCRIPT.length + 1);
  // Every step advances the turn by exactly one.
  result.steps.forEach((step, i) => {
    assert.equal(step.state.turn, i + 1);
  });
});

test('assertDeterministic accepts matching states and rejects drift', () => {
  const engine = new GameEngine(LEVEL_1);
  for (const action of L1_SCRIPT.slice(0, 5)) engine.apply(action);
  assertDeterministic(LEVEL_1, L1_SCRIPT.slice(0, 5), engine.getState());

  const tampered = engine.getState();
  tampered.turn += 99;
  assert.throws(() => assertDeterministic(LEVEL_1, L1_SCRIPT.slice(0, 5), tampered));
});

test('log encode/decode round-trips actions', () => {
  const text = encodeLog(L1_SCRIPT);
  assert.deepEqual(decodeLog(text), L1_SCRIPT);
});

test('replay aborts on a log containing a rejected action', () => {
  // L1 crane A starts at col 1: one legal step, then an out-of-bounds step.
  const bad: Action[] = [
    { type: 'move', crane: 'A', dir: -1 },
    { type: 'move', crane: 'A', dir: -1 },
  ];
  assert.throws(() => replay(LEVEL_1, bad), /replay aborted/);
});

test('replay is order-sensitive: the same actions shuffled fail or diverge', () => {
  // Handover before any grip must abort the replay.
  const shuffled: Action[] = [
    { type: 'handover', from: 'A', to: 'B' },
    ...L1_SCRIPT,
  ];
  assert.throws(() => replay(LEVEL_1, shuffled));
});

test('digest is stable across structurally identical independent states', () => {
  const a = new GameEngine(LEVEL_2).getState();
  const b = new GameEngine(LEVEL_2).getState();
  assert.equal(stateDigest(a), stateDigest(b));
});

test('undo log replay: removing the last action equals one undo', () => {
  const engine = new GameEngine(LEVEL_1);
  for (const action of L1_SCRIPT) engine.apply(action);
  engine.apply({ type: 'undo' });
  const shortened = L1_SCRIPT.slice(0, -1);
  const result = replay(LEVEL_1, shortened);
  assert.equal(result.finalDigest, stateDigest(engine.getState()));
});
