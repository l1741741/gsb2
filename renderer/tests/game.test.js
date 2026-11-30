import test from 'node:test';
import assert from 'node:assert/strict';
import {
  REASONS,
  cableUse,
  createGame,
  describeState,
  isContinuousTrail,
  validateLevel,
  wallBetween,
} from '../src/cableGame.js';
import { LEVELS, SOLUTIONS, getLevel } from '../src/levels.js';

const up = (robot) => ({ robot, action: 'move', direction: 'up' });
const down = (robot) => ({ robot, action: 'move', direction: 'down' });
const left = (robot) => ({ robot, action: 'move', direction: 'left' });
const right = (robot) => ({ robot, action: 'move', direction: 'right' });
const release = (robot) => ({ robot, action: 'release' });
const link = (robot) => ({ robot, action: 'link' });

const PILLAR = getLevel('pillar-weave');
const RECONNECT = getLevel('reel-and-reconnect');

// A roomy 4 x 3 drill used only by tests. Terminals are also release pads so
// the "detached at the terminal" case can be exercised.
function fixtureLevel(overrides = {}) {
  return {
    id: 'fixture',
    width: 4,
    height: 3,
    startA: { x: 0, y: 2 },
    startB: { x: 3, y: 2 },
    terminals: [{ x: 0, y: 0 }, { x: 3, y: 0 }],
    releasePoints: [
      { x: 0, y: 2 }, { x: 3, y: 2 },
      { x: 0, y: 0 }, { x: 3, y: 0 },
    ],
    blocked: [],
    walls: [],
    maxCableLength: 20,
    ...overrides,
  };
}

/** Executes [A command, B command] pairs; both must be accepted. */
function playPairs(game, pairs) {
  for (const [a, b] of pairs) {
    const first = game.act(a);
    assert.equal(first.ok, true, `unexpected rejection of ${JSON.stringify(a)}: ${first.reason}`);
    if (b) {
      const second = game.act(b);
      assert.equal(second.ok, true, `unexpected rejection of ${JSON.stringify(b)}: ${second.reason}`);
    }
  }
  return game;
}

function replay(level, commands) {
  const game = createGame(level);
  for (const command of commands) {
    const result = game.act(command);
    if (!result.ok) break;
  }
  return game;
}

const PILLAR_SOLUTION = SOLUTIONS['pillar-weave'];

const RECONNECT_SOLUTION = SOLUTIONS['reel-and-reconnect'];

test('the bundled levels are structurally valid and expose their budgets', () => {
  assert.equal(LEVELS.length, 2);
  for (const level of LEVELS) assert.doesNotThrow(() => validateLevel(level));
  assert.equal(PILLAR.maxCableLength, 20);
  assert.equal(RECONNECT.maxCableLength, 8);
  assert.equal(PILLAR.blocked.length, 5);
  assert.equal(RECONNECT.walls.length, 2);
  assert.throws(() => validateLevel({ ...PILLAR, startA: { x: -1, y: 0 } }), /outside/);
  assert.throws(() => validateLevel({ ...PILLAR, maxCableLength: 0 }), /maxCableLength/);
});

test('turns alternate and a robot cannot act out of turn', () => {
  const game = createGame(PILLAR);
  assert.equal(game.getState().active, 'A');

  assert.equal(game.act(up('A')).ok, true);
  const afterA = game.getState();
  assert.equal(afterA.active, 'B');
  assert.equal(afterA.turn, 1);

  const rejected = game.act(up('A'));
  assert.equal(rejected.ok, false);
  assert.equal(rejected.reason, REASONS.wrongTurn);
  assert.equal(game.getState(), afterA, 'a rejected command must not replace state');

  assert.equal(game.act(up('B')).ok, true);
  assert.equal(game.getState().active, 'A');
  assert.equal(game.getState().turn, 2);
});

test('pillars block robots and failed moves leave map, cable and turn untouched', () => {
  const game = createGame(PILLAR);
  playPairs(game, [
    [up('A'), up('B')],
    [up('A'), up('B')],
  ]);
  assert.deepEqual(game.getState().positions, { A: { x: 0, y: 4 }, B: { x: 6, y: 4 } });

  const before = game.getState();
  const useBefore = cableUse(before);
  const blocked = game.act(up('A')); // (0, 3) is a pillar
  assert.equal(blocked.ok, false);
  assert.equal(blocked.reason, REASONS.blocked);
  assert.equal(game.getState(), before, 'state identity is preserved on failure');
  assert.equal(game.getState().turn, 4);
  assert.deepEqual(cableUse(game.getState()), useBefore);

  // The gap at x = 2 is still reachable, so the level is not stuck.
  playPairs(game, [
    [right('A'), down('B')],
    [right('A'), up('B')],
  ]);
  assert.deepEqual(game.getState().positions.A, { x: 2, y: 4 });
  assert.equal(game.getState().turn, 8);
  assert.equal(game.act(up('A')).ok, true);
  assert.deepEqual(game.getState().positions.A, { x: 2, y: 3 });
});

test('a coupled cable cannot cross a wall; a released robot walks across it', () => {
  const level = fixtureLevel({ walls: [{ axis: 'h', x: 0, y: 1 }] });
  assert.equal(wallBetween(level, { x: 0, y: 2 }, 'up'), true);
  assert.equal(wallBetween(level, { x: 1, y: 2 }, 'up'), false);

  const game = createGame(level);
  const start = game.getState();
  const rejected = game.act(up('A'));
  assert.equal(rejected.ok, false);
  assert.equal(rejected.reason, REASONS.wall);
  assert.equal(game.getState(), start);
  assert.equal(game.getState().turn, 0);

  // A trail that crosses this wall is reported as discontinuous, which is what
  // the win check uses; a parallel trail one column over stays legal.
  const crossingTrail = [{ x: 0, y: 2 }, { x: 0, y: 1 }];
  assert.equal(isContinuousTrail(level, crossingTrail, { x: 0, y: 1 }), false);
  assert.equal(isContinuousTrail(level, [{ x: 1, y: 2 }, { x: 1, y: 1 }], { x: 1, y: 1 }), true);

  // Release first, and the same step is allowed: the robot is on foot, not
  // dragging the signal line through the wall.
  assert.equal(game.act(release('A')).ok, true); // turn 1, B to move
  assert.equal(game.act(left('B')).ok, true); // B (3,2) -> (2,2), turn 2
  const crossed = game.act(up('A'));
  assert.equal(crossed.ok, true);
  assert.deepEqual(game.getState().positions.A, { x: 0, y: 1 });
  assert.equal(game.getState().linked.A, false);
  assert.equal(game.getState().turn, 3);

  // Still cannot re-couple off a pad, even though it got across the wall.
  assert.equal(game.act(link('A')).reason, REASONS.wrongTurn);
  assert.equal(game.act(left('B')).ok, true); // B (2,2) -> (1,2), turn 4
  const offPad = game.act(link('A'));
  assert.equal(offPad.ok, false);
  assert.equal(offPad.reason, REASONS.notAtReleasePoint);
  assert.equal(game.getState().turn, 4);
});

test('the cable turns at grid corners and backtracking reels the length back in', () => {
  const game = createGame(fixtureLevel());
  playPairs(game, [
    [up('A'), up('B')],
    [right('A'), left('B')],
    [up('A'), right('B')], // B steps back to its start; its cable is reeled in
  ]);
  assert.deepEqual(cableUse(game.getState()), { A: 3, B: 1, total: 4 });
  assert.deepEqual(game.getState().trails.A, [
    { x: 0, y: 2 }, { x: 0, y: 1 }, { x: 1, y: 1 }, { x: 1, y: 0 },
  ]);
  assert.deepEqual(game.getState().trails.B, [{ x: 3, y: 2 }, { x: 3, y: 1 }]);
  assert.ok(isContinuousTrail(fixtureLevel(), game.getState().trails.A, game.getState().positions.A));

  playPairs(game, [
    [down('A'), down('B')],
    [left('A'), up('B')],
    [down('A'), down('B')],
  ]);
  assert.deepEqual(cableUse(game.getState()), { A: 0, B: 0, total: 0 });
  assert.deepEqual(game.getState().positions, { A: { x: 0, y: 2 }, B: { x: 3, y: 2 } });

  playPairs(game, [[right('A'), left('B')]]);
  assert.deepEqual(cableUse(game.getState()), { A: 1, B: 1, total: 2 });
});

test('an over-budget move is rejected atomically: no map, cable or turn change', () => {
  const tight = createGame(fixtureLevel({ maxCableLength: 3 }));
  playPairs(tight, [[up('A'), up('B')]]); // A = 1, B = 1, total 2
  assert.equal(tight.act(up('A')).ok, true); // A = 2, total 3
  const atLimit = tight.getState();
  assert.equal(cableUse(atLimit).total, 3);
  assert.equal(atLimit.turn, 3);

  const overflow = tight.act(up('B')); // B would reach 2, total 4
  assert.equal(overflow.ok, false);
  assert.equal(overflow.reason, REASONS.cableTooLong);
  assert.equal(tight.getState(), atLimit, 'state identity is preserved on failure');
  assert.equal(tight.getState().turn, 3);
  assert.deepEqual(tight.getState().positions.B, { x: 3, y: 1 });
  assert.deepEqual(tight.getState().trails.B, [{ x: 3, y: 2 }, { x: 3, y: 1 }]);
});

test('the reconnect level refuses the direct route once the shared budget is spent', () => {
  const game = createGame(RECONNECT);
  playPairs(game, [
    [up('A'), up('B')],
    [up('A'), up('B')],
    [up('A'), up('B')],
  ]);
  assert.deepEqual(cableUse(game.getState()), { A: 3, B: 3, total: 6 });

  // Sidestep wide so the next step is not wall-blocked; it is the shared
  // budget that runs out, not the wall.
  playPairs(game, [[left('A'), right('B')]]);
  assert.equal(cableUse(game.getState()).total, 8);
  const atLimit = game.getState();
  const overflow = game.act(up('A'));
  assert.equal(overflow.ok, false);
  assert.equal(overflow.reason, REASONS.cableTooLong);
  assert.equal(game.getState(), atLimit);
  assert.equal(game.getState().turn, 8);
  assert.deepEqual(game.getState().positions.A, { x: 0, y: 2 });

  // Straight up from the pad is separately blocked by the wall.
  const padGame = createGame(RECONNECT);
  playPairs(padGame, [
    [up('A'), up('B')],
    [up('A'), up('B')],
    [up('A'), up('B')],
  ]);
  const walled = padGame.act(up('A'));
  assert.equal(walled.ok, false);
  assert.equal(walled.reason, REASONS.wall);
  assert.equal(padGame.getState().turn, 6);
});

test('release and link are only possible on release pads', () => {
  const game = createGame(RECONNECT);
  playPairs(game, [[right('A'), left('B')]]); // (2,5) and (4,5) are not pads
  assert.equal(game.getState().turn, 2);
  const before = game.getState();
  const offPad = game.act(release('A'));
  assert.equal(offPad.ok, false);
  assert.equal(offPad.reason, REASONS.notAtReleasePoint);
  assert.equal(game.getState(), before);

  const linkedAgain = replay(RECONNECT, [right('A'), left('B')]).act(link('A'));
  assert.equal(linkedAgain.ok, false);
  assert.equal(linkedAgain.reason, REASONS.alreadyLinked);

  // Releasing twice is refused instead of silently resetting state.
  const detached = replay(fixtureLevel(), []);
  assert.equal(detached.act(release('A')).ok, true);
  assert.equal(detached.getState().linked.A, false);
  const again = detached.act(release('B'));
  assert.equal(again.ok, true);
  const repeatRelease = detached.act(release('A'));
  assert.equal(repeatRelease.ok, false);
  assert.equal(repeatRelease.reason, REASONS.notLinked);
  assert.equal(describeState(fixtureLevel(), detached.getState()).connected, false);
});

test('winning requires both terminals held AND both cables coupled', () => {
  const game = createGame(fixtureLevel());
  // Park A on its terminal, uncouple it, then shuffle A off and back while B
  // closes in on its own terminal.
  playPairs(game, [
    [up('A'), up('B')],
    [up('A'), down('B')],
    [down('A'), up('B')],
    [up('A'), down('B')],
  ]);
  assert.deepEqual(game.getState().positions.A, { x: 0, y: 0 });
  assert.equal(game.act(release('A')).ok, true);
  assert.equal(game.getState().linked.A, false);
  assert.equal(game.getState().won, false);

  game.act(up('B')); // B (3,2) -> (3,1)
  game.act(down('A')); // A leaves its terminal
  game.act(up('B')); // B (3,1) -> (3,0): B parked
  game.act(up('A')); // A back on its terminal, still detached

  // Both positions are "in place" but A's line is detached: not a win.
  assert.deepEqual(game.getState().positions, { A: { x: 0, y: 0 }, B: { x: 3, y: 0 } });
  assert.equal(game.getState().linked.A, false);
  assert.equal(game.getState().won, false);
  const description = describeState(fixtureLevel(), game.getState());
  assert.deepEqual(description.parked, { A: true, B: true });
  assert.equal(description.connected, false);

  // B must step aside for A to re-couple at the terminal pad.
  game.act(down('B'));
  const relinked = game.act(link('A'));
  assert.equal(relinked.ok, true);
  assert.equal(relinked.won, false, 'B left its terminal, so the drill is not won yet');
  assert.equal(describeState(fixtureLevel(), game.getState()).connected, true);

  // Re-coupling plus B back on its terminal is the actual win.
  const finished = game.act(up('B'));
  assert.equal(finished.won, true);
  assert.equal(game.getState().won, true);
});

test('the pillar level needs an active detour and is solvable within budget', () => {
  const game = replay(PILLAR, PILLAR_SOLUTION);
  assert.equal(game.getState().won, true);
  assert.equal(game.getState().turn, PILLAR_SOLUTION.length);
  assert.deepEqual(cableUse(game.getState()), { A: 10, B: 10, total: 20 });
  assert.ok(cableUse(game.getState()).total <= PILLAR.maxCableLength);

  // The naive straight-up line is impossible: pillars are in the way.
  const naive = createGame(PILLAR);
  playPairs(naive, [[up('A'), up('B')], [up('A'), up('B')]]);
  const stuck = naive.act(up('A'));
  assert.equal(stuck.ok, false);
  assert.equal(stuck.reason, REASONS.blocked);
  assert.equal(naive.getState().turn, 4);

  // Going around the pillar line needs two horizontal steps from each side.
  assert.equal(PILLAR_SOLUTION.length, 20);
});

test('the reconnect level needs release/link midway and is solvable exactly on budget', () => {
  const game = replay(RECONNECT, RECONNECT_SOLUTION);
  assert.equal(game.getState().won, true);
  assert.equal(game.getState().turn, RECONNECT_SOLUTION.length);
  assert.deepEqual(cableUse(game.getState()), { A: 4, B: 4, total: 8 });
  const description = describeState(RECONNECT, game.getState());
  assert.equal(description.connected, true);
  assert.deepEqual(description.parked, { A: true, B: true });

  // Releasing at the start pads saves nothing: walking straight up from them
  // runs into the wall, and the long way round would exceed the budget.
  const naive = createGame(RECONNECT);
  playPairs(naive, [
    [up('A'), up('B')],
    [up('A'), up('B')],
    [up('A'), up('B')],
  ]);
  const walled = naive.act(up('A'));
  assert.equal(walled.ok, false);
  assert.equal(walled.reason, REASONS.wall);
});

test('replaying the same legal command list yields exactly the same state', () => {
  for (const [level, commands] of [[PILLAR, PILLAR_SOLUTION], [RECONNECT, RECONNECT_SOLUTION]]) {
    const first = replay(level, commands);
    const second = replay(level, commands);
    assert.deepEqual(first.getState(), second.getState());
    assert.deepEqual(first.getHistory(), second.getHistory());
    assert.equal(first.getState().won, true);
  }

  // A partial replay that ends on a rejected command stops at the same place.
  const commands = [up('A'), up('B'), up('A'), up('B'), up('A')];
  const a = replay(PILLAR, commands);
  const b = replay(PILLAR, commands);
  assert.deepEqual(a.getState(), b.getState());
  assert.equal(a.getState().turn, 4);
});

test('undo, restart and the turn counter follow the accepted-command history', () => {
  const game = createGame(fixtureLevel());
  assert.equal(game.canUndo(), false);
  playPairs(game, [[right('A'), left('B')], [up('A'), up('B')]]);
  assert.equal(game.getState().turn, 4);
  assert.equal(game.canUndo(), true);
  assert.equal(game.undo(), true);
  assert.equal(game.getState().turn, 3);
  assert.equal(game.undo(), true);
  assert.equal(game.getState().turn, 2);
  assert.equal(game.undo(), true);
  assert.equal(game.undo(), true);
  assert.equal(game.getState().turn, 0);
  assert.equal(game.undo(), false);

  playPairs(game, [[right('A'), left('B')]]);
  assert.equal(game.getState().turn, 2);
  game.restart();
  assert.equal(game.getState().turn, 0);
  assert.equal(game.canUndo(), false);
  assert.deepEqual(game.getState().positions, { A: fixtureLevel().startA, B: fixtureLevel().startB });
  assert.deepEqual(cableUse(game.getState()), { A: 0, B: 0, total: 0 });
});

test('a won game rejects further commands without changing state', () => {
  const game = replay(RECONNECT, RECONNECT_SOLUTION);
  assert.equal(game.getState().won, true);
  const won = game.getState();
  const results = [
    game.act(up('A')),
    game.act(release('B')),
    game.act({ robot: 'C', action: 'move', direction: 'up' }),
  ];
  assert.ok(results.every((result) => !result.ok));
  assert.equal(game.getState(), won);
});

test('describe() reports the deployed line and highlights the active robot', () => {
  const game = createGame(RECONNECT);
  playPairs(game, [[up('A'), up('B')]]);
  const description = game.describe();
  assert.equal(description.turn, 2);
  assert.equal(description.active, 'A');
  assert.equal(description.connected, true);
  assert.equal(description.cableUse.total, 2);
  assert.deepEqual(description.trails.A, [{ x: 1, y: 5 }, { x: 1, y: 4 }]);
  assert.deepEqual(description.trails.B, [{ x: 5, y: 5 }, { x: 5, y: 4 }]);
  assert.deepEqual(description.anchors.A, { x: 1, y: 5 });
  assert.equal(description.maxCableLength, 8);
});
