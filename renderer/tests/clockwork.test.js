import test from 'node:test';
import assert from 'node:assert/strict';

import {
  rat,
  add,
  sub,
  div,
  neg,
  wrapTicks,
  isInteger,
  format,
  formatDecimal,
  equidistant,
  gcdBigInt,
} from '../src/clockwork/rational.js';
import { solveMechanism } from '../src/clockwork/mechanism.js';
import { validateLevel, normalizeLevel } from '../src/clockwork/level.js';
import { ClockworkGame, replayRecord, readDial, formatReading } from '../src/clockwork/game.js';
import { LEVELS, SOLUTIONS, CONTRADICTION, getLevel } from '../src/clockwork/levels.js';

function smallLevel(overrides = {}) {
  return {
    id: 'test-level',
    title: 'test',
    shafts: [
      { id: 'crank', x: 0, y: 0 },
      { id: 'a', x: 10, y: 0 },
      { id: 'b', x: 20, y: 0 },
    ],
    mounts: [
      { id: 'c', shaft: 'crank', fixedTeeth: 24 },
      { id: 'a1', shaft: 'a' },
      { id: 'b1', shaft: 'b' },
    ],
    meshes: [
      { id: 'm1', a: 'c', b: 'a1' },
      { id: 'm2', a: 'c', b: 'b1' },
    ],
    cogs: [
      { id: 't16', teeth: 16 },
      { id: 't48', teeth: 48 },
    ],
    crank: { shaft: 'crank', mount: 'c' },
    dials: [
      { id: 'da', shaft: 'a', period: 8, start: 0, target: 4 },
      { id: 'db', shaft: 'b', period: 12, start: 0, target: 6 },
    ],
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Exact rational arithmetic
// ---------------------------------------------------------------------------

test('rational normalizes signs, reduces fractions, and rejects zero denominators', () => {
  assert.deepEqual(rat(2, 4), { n: 1n, d: 2n });
  assert.deepEqual(rat(-2, -4), { n: 1n, d: 2n });
  assert.deepEqual(rat(2, -4), { n: -1n, d: 2n });
  assert.equal(gcdBigInt(0n, 5n), 5n);
  assert.throws(() => rat(1, 0));
});

test('rational arithmetic stays exact where floating point would drift', () => {
  // 0.1 + 0.2 !== 0.3 in floats; tenths in exact arithmetic do not drift.
  const tenth = rat(1, 10);
  let sum = rat(0);
  for (let index = 0; index < 10; index += 1) sum = add(sum, tenth);
  assert.deepEqual(sum, rat(1));
  assert.deepEqual(sub(rat(1, 3), rat(1, 3)), rat(0));
  assert.deepEqual(div(rat(2, 3), rat(4, 9)), rat(3, 2));
  assert.deepEqual(neg(rat(1, 3)), rat(-1, 3));
});

test('wrapTicks wraps tick counts, not turns, and keeps negatives positive', () => {
  assert.deepEqual(wrapTicks(rat(4), 8), rat(4));
  assert.deepEqual(wrapTicks(rat(9), 8), rat(1));
  assert.deepEqual(wrapTicks(rat(-1), 8), rat(7));
  assert.deepEqual(wrapTicks(rat(-12), 8), rat(4));
  assert.deepEqual(wrapTicks(rat(-1, 3), 12), rat(35, 3));
  assert.deepEqual(wrapTicks(rat(24), 12), rat(0));
  assert.deepEqual(wrapTicks(rat(1, 2), 8), rat(1, 2));
  assert.throws(() => wrapTicks(rat(1), 0));
});

test('formatting is lossless for integers and exact for fractions', () => {
  assert.equal(format(rat(4)), '4');
  assert.equal(format(rat(-3, 2)), '-3/2');
  assert.equal(formatDecimal(rat(32, 3), 4), '10.6666');
  assert.equal(formatDecimal(rat(-7, 2), 3), '−3.5');
  assert.equal(isInteger(rat(4)), true);
  assert.equal(isInteger(rat(9, 2)), false);
});

test('equidistant distributes ticks around the circle starting at twelve o\'clock', () => {
  assert.deepEqual(equidistant(4).map((angle) => Number(angle.toFixed(3))), [
    -1.571, 0, 1.571, 3.142,
  ]);
});

// ---------------------------------------------------------------------------
// Mechanism solving
// ---------------------------------------------------------------------------

test('an unoccupied branch does not turn, and its dial is unusable', () => {
  const level = normalizeLevel(smallLevel());
  const mounted = new Map([['a1', 't16']]);
  const solution = solveMechanism(level, mounted);
  assert.equal(solution.shafts.get('a').status, 'driven');
  assert.equal(solution.shafts.get('b').status, 'idle');
  assert.equal(solution.dials.get('db').usable, false);
  assert.equal(solution.dials.get('db').ticksPerCrank, null);
  assert.equal(solution.crank.locked, false);
});

test('direction alternates with every external mesh and the ratio is exact', () => {
  const level = normalizeLevel(smallLevel());
  const solution = solveMechanism(level, new Map([['a1', 't16'], ['b1', 't48']]));
  // crank -> a is one mesh: -24/16 turns per crank
  assert.deepEqual(solution.shafts.get('a').omega, rat(-3, 2));
  // crank -> b is one mesh too: -24/48
  assert.deepEqual(solution.shafts.get('b').omega, rat(-1, 2));
  assert.equal(solution.shafts.get('a').direction, -1);
  // Dial ticks per crank = omega * period
  assert.deepEqual(solution.dials.get('da').ticksPerCrank, rat(-12));
  assert.deepEqual(solution.dials.get('db').ticksPerCrank, rat(-6));
});

test('a two-mesh chain reverses parity twice and multiplies ratios', () => {
  const level = normalizeLevel({
    ...smallLevel(),
    shafts: [
      { id: 'crank', x: 0, y: 0 },
      { id: 'a', x: 10, y: 0 },
      { id: 'b', x: 20, y: 0 },
    ],
    mounts: [
      { id: 'c', shaft: 'crank', fixedTeeth: 24 },
      { id: 'a1', shaft: 'a' },
      { id: 'a2', shaft: 'a' },
      { id: 'b1', shaft: 'b' },
    ],
    meshes: [
      { id: 'm1', a: 'c', b: 'a1' },
      { id: 'm2', a: 'a2', b: 'b1' },
    ],
  });
  const solution = solveMechanism(level, new Map([['a1', 't16'], ['a2', 't16'], ['b1', 't48']]));
  assert.deepEqual(solution.shafts.get('a').omega, rat(-3, 2));
  assert.deepEqual(solution.shafts.get('b').omega, rat(1, 2));
  assert.equal(solution.shafts.get('b').direction, 1);
});

test('a contradictory closed loop locks its component and reports the cycle', () => {
  const level = normalizeLevel({
    id: 'loop-test',
    title: 'loop',
    shafts: [
      { id: 'crank', x: 0, y: 0 },
      { id: 'a', x: 10, y: 0 },
      { id: 'b', x: 20, y: 0 },
    ],
    mounts: [
      { id: 'c', shaft: 'crank', fixedTeeth: 24 },
      { id: 'a1', shaft: 'a' },
      { id: 'a2', shaft: 'a' },
      { id: 'b1', shaft: 'b' },
      { id: 'b2', shaft: 'b' },
    ],
    meshes: [
      { id: 'm1', a: 'c', b: 'a1' },
      { id: 'm-main', a: 'a1', b: 'b1' },
      { id: 'm-loop', a: 'a2', b: 'b2' },
    ],
    cogs: [
      { id: 't16', teeth: 16 },
      { id: 't24', teeth: 24 },
      { id: 't32', teeth: 32 },
      { id: 't48', teeth: 48 },
    ],
    crank: { shaft: 'crank', mount: 'c' },
    dials: [
      { id: 'da', shaft: 'a', period: 8, start: 0, target: 4 },
      { id: 'db', shaft: 'b', period: 12, start: 0, target: 3 },
    ],
  });

  const consistent = solveMechanism(level, new Map([
    ['a1', 't16'], ['b1', 't32'], ['a2', 't24'], ['b2', 't48'],
  ]));
  assert.equal(consistent.crank.locked, false);
  assert.equal(consistent.jam.length, 0);

  const contradictory = solveMechanism(level, new Map([
    ['a1', 't16'], ['b1', 't24'], ['a2', 't48'], ['b2', 't32'],
  ]));
  assert.equal(contradictory.crank.locked, true);
  assert.equal(contradictory.jam.length, 1);
  assert.ok(contradictory.jam[0].conflicts.length > 0);
  assert.ok(contradictory.jam[0].cycle);
  assert.ok(contradictory.jam[0].cycle.meshIds.includes('m-loop'));
  assert.equal(contradictory.shafts.get('a').status, 'locked');
  assert.equal(contradictory.dials.get('da').usable, false);
});

test('removing one cog from a contradictory loop unlocks the mechanism', () => {
  const level = getLevel('mint-of-bells');
  const game = new ClockworkGame(level);
  for (const action of CONTRADICTION['mint-of-bells']) game.dispatch(action);
  assert.equal(game.snapshot().solution.crank.locked, true);

  game.dispatch({ type: 'remove', mountId: 'east-loop' });
  assert.equal(game.snapshot().solution.crank.locked, false);
  game.dispatch({ type: 'crank', turns: 1 });
  assert.equal(game.crankSteps, 1);
});

test('a jammed component away from the crank does not stop the crank itself', () => {
  // Two separate groups: crank -> a (fine), and a closed contradictory loop
  // between b and c that the crank never touches.
  const level = normalizeLevel({
    id: 'separate-jam',
    title: 'separate jam',
    shafts: [
      { id: 'crank', x: 0, y: 0 },
      { id: 'a', x: 10, y: 0 },
      { id: 'b', x: 20, y: 0 },
      { id: 'c', x: 30, y: 0 },
    ],
    mounts: [
      { id: 'cc', shaft: 'crank', fixedTeeth: 24 },
      { id: 'a1', shaft: 'a' },
      { id: 'b1', shaft: 'b' },
      { id: 'b2', shaft: 'b' },
      { id: 'c1', shaft: 'c' },
      { id: 'c2', shaft: 'c' },
    ],
    meshes: [
      { id: 'm-crank-a', a: 'cc', b: 'a1' },
      { id: 'm-bc-1', a: 'b1', b: 'c1' },
      { id: 'm-bc-2', a: 'b2', b: 'c2' },
    ],
    cogs: [
      { id: 't16', teeth: 16 },
      { id: 't24', teeth: 24 },
      { id: 't32', teeth: 32 },
      { id: 't48', teeth: 48 },
    ],
    crank: { shaft: 'crank', mount: 'cc' },
    dials: [
      { id: 'da', shaft: 'a', period: 8, start: 0, target: 4 },
      { id: 'db', shaft: 'b', period: 12, start: 0, target: 3 },
    ],
  });

  // The two b-c meshes use 24:48 and 32:48, whose ratios disagree, so the
  // b-c loop cannot be satisfied.
  const solution = solveMechanism(level, new Map([
    ['a1', 't16'], ['b1', 't24'], ['c1', 't48'], ['b2', 't32'], ['c2', 't48'],
  ]));
  assert.equal(solution.crank.locked, false);
  assert.equal(solution.shafts.get('a').status, 'driven');
  assert.equal(solution.shafts.get('b').status, 'locked');
  assert.equal(solution.dials.get('db').usable, false);
  assert.equal(solution.jam.length, 1);
  assert.equal(solution.jam[0].containsCrank, false);
});

test('a four-mesh ring with unit ratios is consistent and does not jam', () => {
  // Crank -> a, plus a 4-shaft ring a-b-c-d-a. Four external meshes is an even
  // parity, and each mesh ratio is 1, so the ring agrees with the crank drive.
  const level = normalizeLevel({
    id: 'even-ring',
    title: 'even ring',
    shafts: [
      { id: 'crank', x: 0, y: 0 },
      { id: 'a', x: 10, y: 0 },
      { id: 'b', x: 20, y: 0 },
      { id: 'c', x: 30, y: 0 },
      { id: 'd', x: 40, y: 0 },
    ],
    mounts: [
      { id: 'cc', shaft: 'crank', fixedTeeth: 24 },
      { id: 'a1', shaft: 'a' },
      { id: 'a2', shaft: 'a' },
      { id: 'b1', shaft: 'b' },
      { id: 'b2', shaft: 'b' },
      { id: 'c1', shaft: 'c' },
      { id: 'c2', shaft: 'c' },
      { id: 'd1', shaft: 'd' },
      { id: 'd2', shaft: 'd' },
    ],
    meshes: [
      { id: 'm-drive', a: 'cc', b: 'a1' },
      { id: 'm-ab', a: 'a1', b: 'b1' },
      { id: 'm-bc', a: 'b2', b: 'c1' },
      { id: 'm-cd', a: 'c2', b: 'd1' },
      { id: 'm-da', a: 'd2', b: 'a2' },
    ],
    cogs: [
      { id: 't16', teeth: 16 },
      { id: 't24', teeth: 24 },
      { id: 't32', teeth: 32 },
      { id: 't48', teeth: 48 },
    ],
    crank: { shaft: 'crank', mount: 'cc' },
    dials: [{ id: 'da', shaft: 'a', period: 8, start: 0, target: 4 }],
  });
  const solution = solveMechanism(level, new Map([
    ['a1', 't16'], ['b1', 't16'],
    ['b2', 't24'], ['c1', 't24'],
    ['c2', 't32'], ['d1', 't32'],
    ['d2', 't48'], ['a2', 't48'],
  ]));
  assert.equal(solution.crank.locked, false);
  // Drive mesh alone: -24/16 turns per crank. The ring has four more meshes
  // with ratio 1, so it agrees.
  assert.deepEqual(solution.shafts.get('a').omega, rat(-3, 2));
  assert.equal(solution.dials.get('da').usable, true);
});

// ---------------------------------------------------------------------------
// Win checking, exactness, period boundaries
// ---------------------------------------------------------------------------

test('both dials must be exactly on target: one dial alone does not win', () => {
  const level = getLevel('warden-tower');
  const game = new ClockworkGame(level);
  // West is set to hit 4 after one turn, east is deliberately set to land on
  // 0 (24-tooth cog: -8 ticks per crank) while its target is 9.
  game.dispatch({ type: 'place', cogId: 'cog-16', mountId: 'west-in' });
  game.dispatch({ type: 'place', cogId: 'cog-24', mountId: 'east-in' });
  game.dispatch({ type: 'crank', turns: 1 });
  assert.equal(game.result.dials.get('dial-west').onTarget, true);
  assert.deepEqual(game.result.dials.get('dial-west').reading, rat(4));
  assert.equal(game.result.dials.get('dial-east').onTarget, false);
  assert.deepEqual(game.result.dials.get('dial-east').reading, rat(0));
  assert.equal(game.solved, false);
});

test('the tutorial level needs exactly three turns, not one', () => {
  const level = getLevel('warden-tower');
  const game = new ClockworkGame(level);
  game.dispatch({ type: 'place', cogId: 'cog-16', mountId: 'west-in' });
  game.dispatch({ type: 'place', cogId: 'cog-32', mountId: 'east-in' });
  for (const expected of [false, false, true]) {
    game.dispatch({ type: 'crank', turns: 1 });
    assert.equal(game.solved, expected, `after ${game.crankSteps} turns`);
  }
  // A fourth turn leaves both targets again and lands exactly on the start
  // readings: the mechanism has a four-turn cycle. The win is not latched.
  game.dispatch({ type: 'crank', turns: 1 });
  assert.equal(game.solved, false);
  assert.equal(game.result.dials.get('dial-west').reading.n, 0n);
  assert.equal(game.result.dials.get('dial-east').reading.n, 0n);
});

test('repeated turns and reversals do not accumulate fractional error', () => {
  const level = getLevel('warden-tower');
  const game = new ClockworkGame(level);
  game.dispatch({ type: 'place', cogId: 'cog-16', mountId: 'west-in' });
  game.dispatch({ type: 'place', cogId: 'cog-32', mountId: 'east-in' });

  // Go a long way forward, then return exactly to the start with the same
  // number of reverse steps.
  for (let index = 0; index < 7; index += 1) game.dispatch({ type: 'crank', turns: 1 });
  for (let index = 0; index < 7; index += 1) game.dispatch({ type: 'crank', turns: -1 });
  assert.equal(game.crankSteps, 0);
  assert.deepEqual(game.result.dials.get('dial-west').reading, rat(0));
  assert.deepEqual(game.result.dials.get('dial-east').reading, rat(0));
  assert.equal(game.solved, false);

  // 3 forward steps land exactly on the target even after the round trip.
  game.dispatch({ type: 'crank', turns: 3 });
  assert.equal(game.solved, true);
  assert.equal(game.result.dials.get('dial-west').reading.n, 4n);
});

test('a dial with a fractional rate only matches at the exact period boundary', () => {
  const level = getLevel('two-bell-drive');
  const game = new ClockworkGame(level);
  game.dispatch({ type: 'place', cogId: 'cog-48', mountId: 'west-in' });
  game.dispatch({ type: 'place', cogId: 'cog-18', mountId: 'mid-in' });
  game.dispatch({ type: 'place', cogId: 'cog-24', mountId: 'mid-out' });
  game.dispatch({ type: 'place', cogId: 'cog-36', mountId: 'east-in' });

  const eastRate = game.result.dials.get('dial-east').ticksPerCrank;
  assert.deepEqual(eastRate, rat(32, 3));
  // At one and two turns the east dial is off-target but fractional; only at
  // three turns does it land on an integer tick equal to the target.
  for (const steps of [1, 2]) {
    game.dispatch({ type: 'crank', turns: 1 });
    const east = game.result.dials.get('dial-east');
    assert.equal(isInteger(east.reading), false, `step ${steps} should be fractional`);
  }
  game.dispatch({ type: 'crank', turns: 1 });
  const east = game.result.dials.get('dial-east');
  assert.deepEqual(east.reading, rat(8));
  assert.equal(game.solved, true);
  assert.equal(game.result.dials.get('dial-west').reading.n, 4n);

  // A further 18 turns is one full cycle (east: 18 * 32/3 = 192 = 16 * 12;
  // west: 18 * -4 = -72 = -9 * 8). The readings are exact again, not a float
  // approximation of the target.
  game.dispatch({ type: 'crank', turns: 18 });
  assert.deepEqual(game.result.dials.get('dial-east').reading, rat(8));
  assert.deepEqual(game.result.dials.get('dial-west').reading, rat(4));
  assert.equal(game.solved, true);
  game.dispatch({ type: 'crank', turns: -18 });
  assert.deepEqual(game.result.dials.get('dial-east').reading, rat(8));
  assert.equal(game.solved, true);
});

test('wrap boundaries: stepping just past the period wraps to zero, not to a tiny fraction', () => {
  const dial = { id: 'd', period: 8, start: 0, target: 0 };
  const status = { usable: true, ticksPerCrank: rat(-12) };
  // -12 ticks per crank on an 8-tick dial: every crank is a multiple of 4,
  // and 2 cranks is exactly 24 ≡ 0.
  assert.deepEqual(readDial(dial, status, 1), rat(4));
  assert.deepEqual(readDial(dial, status, 2), rat(0));
  assert.deepEqual(readDial(dial, status, -1), rat(4));
  assert.deepEqual(readDial(dial, status, -2), rat(0));

  const third = { usable: true, ticksPerCrank: rat(1, 3) };
  // 8-tick dial, one third of a tick per crank: after 3 cranks exactly 1.
  assert.deepEqual(readDial(dial, third, 3), rat(1));
  // 24 cranks: exactly 8 ≡ 0, not 7.9999…
  assert.deepEqual(readDial(dial, third, 24), rat(0));
});

test('the win check uses the wrapped exact tick, so overshooting the target cannot pass', () => {
  const level = smallLevel({
    dials: [
      { id: 'da', shaft: 'a', period: 8, start: 0, target: 4 },
      { id: 'db', shaft: 'b', period: 12, start: 0, target: 6 },
    ],
  });
  const game = new ClockworkGame(level);
  game.dispatch({ type: 'place', cogId: 't16', mountId: 'a1' });
  game.dispatch({ type: 'place', cogId: 't48', mountId: 'b1' });
  // 1 turn: a = 4 (target), b = 6 (target) -> win
  game.dispatch({ type: 'crank', turns: 1 });
  assert.equal(game.solved, true);
  // One more turn: a = 0, b = 0, no longer on target.
  game.dispatch({ type: 'crank', turns: 1 });
  assert.equal(game.solved, false);
});

// ---------------------------------------------------------------------------
// History: undo, reset, replay
// ---------------------------------------------------------------------------

test('undo restores the previous exact state including mechanism changes', () => {
  const level = getLevel('mint-of-bells');
  const game = new ClockworkGame(level);
  game.dispatch({ type: 'place', cogId: 'cog-16', mountId: 'west-in' });
  game.dispatch({ type: 'place', cogId: 'cog-32', mountId: 'east-in' });
  game.dispatch({ type: 'place', cogId: 'cog-24', mountId: 'west-loop' });
  game.dispatch({ type: 'place', cogId: 'cog-48', mountId: 'east-loop' });
  game.dispatch({ type: 'crank', turns: 3 });
  assert.equal(game.solved, true);

  game.undo();
  assert.equal(game.crankSteps, 0);
  assert.equal(game.solved, false);
  assert.equal(game.snapshot().solution.crank.locked, false);

  game.undo();
  assert.equal(game.snapshot().placements.has('east-loop'), false);
  assert.equal(game.canUndo(), true);

  game.undo();
  game.undo();
  game.undo();
  assert.equal(game.canUndo(), false);
  assert.equal(game.snapshot().placements.size, 0);
});

test('undo of a crank leaves cog placement untouched', () => {
  const level = getLevel('warden-tower');
  const game = new ClockworkGame(level);
  game.dispatch({ type: 'place', cogId: 'cog-16', mountId: 'west-in' });
  game.dispatch({ type: 'crank', turns: 5 });
  assert.equal(game.crankSteps, 5);
  game.undo();
  assert.equal(game.crankSteps, 0);
  assert.equal(game.snapshot().placements.get('west-in'), 'cog-16');
});

test('reset clears placements, crank, and history', () => {
  const level = getLevel('warden-tower');
  const game = new ClockworkGame(level);
  game.dispatch({ type: 'place', cogId: 'cog-16', mountId: 'west-in' });
  game.dispatch({ type: 'crank', turns: 2 });
  game.reset();
  const snapshot = game.snapshot();
  assert.equal(snapshot.placements.size, 0);
  assert.equal(snapshot.crankSteps, 0);
  assert.equal(snapshot.canUndo, false);
  assert.equal(snapshot.solved, false);
});

test('replaying a saved record reproduces the exact final state', () => {
  const level = getLevel('mint-of-bells');
  const original = new ClockworkGame(level);
  for (const action of SOLUTIONS['mint-of-bells']) original.dispatch(action);
  const record = original.exportRecord();

  const replayed = replayRecord(level, record);
  assert.equal(replayed.solved, true);
  assert.equal(replayed.crankSteps, original.crankSteps);
  for (const dial of level.dials) {
    const a = original.result.dials.get(dial.id).reading;
    const b = replayed.result.dials.get(dial.id).reading;
    assert.deepEqual(a, b);
  }
  assert.deepEqual(replayed.snapshot().placements, original.snapshot().placements);
});

test('replay is independent of how the record was produced (frame-rate agnostic)', () => {
  // Build the same actions via single steps versus one big jump. Both must
  // land on the same exact state because the logic never sees a clock.
  const level = getLevel('two-bell-drive');
  const stepped = new ClockworkGame(level);
  const place = SOLUTIONS['two-bell-drive'].filter((action) => action.type === 'place');
  for (const action of place) stepped.dispatch(action);
  for (let index = 0; index < 3; index += 1) stepped.dispatch({ type: 'crank', turns: 1 });
  const recordStepped = stepped.exportRecord();

  const jumped = new ClockworkGame(level);
  for (const action of place) jumped.dispatch(action);
  jumped.dispatch({ type: 'crank', turns: 3 });

  const replayed = replayRecord(level, recordStepped);
  for (const dial of level.dials) {
    assert.deepEqual(
      replayed.result.dials.get(dial.id).reading,
      jumped.result.dials.get(dial.id).reading,
    );
  }
  assert.equal(replayed.solved, true);
});

test('replay rejects records from another level and unknown actions', () => {
  const record = {
    version: 1,
    levelId: 'warden-tower',
    actions: [{ type: 'crank', turns: 1 }],
  };
  assert.throws(
    () => replayRecord(getLevel('mint-of-bells'), record),
    /record is for level/,
  );
  assert.throws(
    () => replayRecord(getLevel('warden-tower'), { ...record, version: 99 }),
    /unsupported record version/,
  );
  assert.throws(
    () => replayRecord(getLevel('warden-tower'), {
      version: 1,
      levelId: 'warden-tower',
      actions: [{ type: 'teleport' }],
    }),
    /unknown action type/,
  );
});

// ---------------------------------------------------------------------------
// Level validity and shipped content
// ---------------------------------------------------------------------------

test('every shipped level validates and normalizes', () => {
  for (const level of LEVELS) {
    assert.doesNotThrow(() => validateLevel(level));
    const normalized = normalizeLevel(level);
    assert.equal(normalized.dials.length, level.dials.length);
    assert.ok(normalized.dials.every((dial) => dial.sense === 1 || dial.sense === -1));
  }
});

test('level validation rejects duplicate ids, same-shaft meshes and bad targets', () => {
  assert.throws(() => validateLevel({ ...smallLevel(), shafts: [
    { id: 'x', x: 0, y: 0 }, { id: 'x', x: 1, y: 1 },
  ] }), /duplicate shaft/);

  assert.throws(() => validateLevel(smallLevel({
    mounts: [
      { id: 'c', shaft: 'crank', fixedTeeth: 24 },
      { id: 'a1', shaft: 'a' },
      { id: 'a2', shaft: 'a' },
    ],
    meshes: [{ id: 'bad', a: 'a1', b: 'a2' }],
  })), /same shaft/);

  assert.throws(() => validateLevel(smallLevel({
    dials: [{ id: 'da', shaft: 'a', period: 8, start: 0, target: 8 }],
  })), /target/);
});

test('each shipped solution reaches both targets at the same crank step', () => {
  for (const level of LEVELS) {
    const game = new ClockworkGame(level);
    for (const action of SOLUTIONS[level.id]) game.dispatch(action);
    assert.equal(game.solved, true, `level ${level.id} should be solved`);
    for (const dial of level.dials) {
      const state = game.result.dials.get(dial.id);
      assert.equal(state.onTarget, true, `level ${level.id} dial ${dial.id}`);
      assert.deepEqual(state.reading, rat(dial.target));
    }
  }
});

test('the shipped loop level is jammed by its documented contradiction', () => {
  const level = getLevel('mint-of-bells');
  const game = new ClockworkGame(level);
  for (const action of CONTRADICTION['mint-of-bells']) game.dispatch(action);
  assert.equal(game.snapshot().solution.crank.locked, true);
  assert.throws(() => game.dispatch({ type: 'crank', turns: 1 }), /jammed/);
  // Locked dials must not report a reading at all.
  for (const dialState of game.result.dials.values()) {
    if (dialState.status === 'locked') {
      assert.equal(dialState.reading, null);
      assert.equal(dialState.usable, false);
    }
  }
});

test('cogs are unique: placing a used cog moves it from its previous mount', () => {
  const level = getLevel('warden-tower');
  const game = new ClockworkGame(level);
  game.dispatch({ type: 'place', cogId: 'cog-16', mountId: 'west-in' });
  game.dispatch({ type: 'place', cogId: 'cog-16', mountId: 'east-in' });
  const placements = game.snapshot().placements;
  assert.equal(placements.has('west-in'), false);
  assert.equal(placements.get('east-in'), 'cog-16');
  const inventory = game.snapshot().inventory.find((cog) => cog.id === 'cog-16');
  assert.equal(inventory.mountId, 'east-in');
});

test('mounts that are fixed reject placement, and unknown cogs are rejected', () => {
  const game = new ClockworkGame(getLevel('warden-tower'));
  assert.throws(
    () => game.dispatch({ type: 'place', cogId: 'cog-16', mountId: 'crank-cog' }),
    /fixed/,
  );
  assert.throws(
    () => game.dispatch({ type: 'place', cogId: 'nope', mountId: 'west-in' }),
    /unknown cog/,
  );
});

test('a fixed crank mount always reports exactly one turn per crank turn', () => {
  const level = normalizeLevel(getLevel('warden-tower'));
  const solution = solveMechanism(level, new Map());
  assert.deepEqual(solution.shafts.get('crank').omega, rat(1));
  assert.equal(solution.crank.locked, false);
  assert.equal(solution.dials.get('dial-west').usable, false);
});

test('formatReading prints integers plainly and fractions exactly', () => {
  assert.equal(formatReading(rat(4)), '4');
  assert.equal(formatReading(rat(32, 3)), '32/3');
  assert.equal(formatReading(null), '—');
});
