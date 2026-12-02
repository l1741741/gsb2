import test from 'node:test';
import assert from 'node:assert/strict';
import { LEVELS, EXPECTED_SHORTEST_TURNS } from '../levels/levels.js';
import { solve, countReachableStates } from '../src/solver.js';
import { replayLevel } from '../src/replay.js';
import { isWon, stateFromActions } from '../src/game.js';

for (const level of LEVELS) {
  test(`level "${level.name}" is solvable at the expected shortest length`, () => {
    const result = solve(level);
    assert.equal(result.solvable, true, result.reason);
    assert.equal(result.turns, EXPECTED_SHORTEST_TURNS[level.name]);
    // The winning end state really satisfies every marker.
    const end = stateFromActions(level, result.actions);
    assert.equal(isWon(level, end), true);
  });

  test(`level "${level.name}" replays its solver solution verbatim`, () => {
    const { actions } = solve(level);
    const replay = replayLevel(level, actions);
    assert.equal(replay.ok, true, replay.failure);
    assert.equal(replay.frames.length, actions.length);
    assert.equal(replay.won, true);
    // Each replay frame carries the full turn snapshot (pole + positions).
    for (const frame of replay.frames) {
      assert.ok(Number.isInteger(frame.turn));
      assert.ok(frame.state.cart.pole);
      assert.ok(Array.isArray(frame.state.parts));
      assert.ok(frame.report);
    }
  });

  test(`level "${level.name}" has a finite, bounded reachable state space`, () => {
    const count = countReachableStates(level);
    assert.ok(count > 1);
    assert.ok(count < 100000);
  });
}

test('replay rejects an illegal action log instead of forcing it through', () => {
  const level = LEVELS[0];
  const bad = [{ type: 'move', dir: 'up' }]; // wall on level 1
  const replay = replayLevel(level, bad);
  assert.equal(replay.ok, false);
  assert.equal(replay.failure, 'illegal-action');
});

test('replay flags a log that ends without solving the level', () => {
  const level = LEVELS[0];
  const replay = replayLevel(level, [{ type: 'toggle' }]);
  assert.equal(replay.ok, false);
  assert.equal(replay.failure, 'not-solved');
});
