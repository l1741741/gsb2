import test from 'node:test';
import assert from 'node:assert/strict';
import { levelOne } from '../levels/levels.js';
import {
  ACTIONS,
  createGame,
  applyAction,
  undo,
  restart,
  isWon,
  stateFromActions,
  stateKey,
} from '../src/game.js';
import { DIRS } from '../src/model.js';

test('a toggle switches the cart pole and counts as one turn', () => {
  const game = createGame(levelOne);
  const outcome = applyAction(game, { type: ACTIONS.toggle });
  assert.equal(outcome.ok, true);
  assert.equal(game.state.cart.pole, 'S');
  assert.equal(game.state.turn, 1);
  assert.equal(game.history.length, 1);
});

test('an illegal cart move is rejected without consuming a turn', () => {
  const game = createGame(levelOne);
  const before = stateKey(game.state);
  const outcome = applyAction(game, { type: ACTIONS.move, dir: 'up' });
  assert.equal(outcome.ok, false);
  assert.equal(game.state.turn, 0);
  assert.equal(game.history.length, 0);
  assert.equal(stateKey(game.state), before);
  assert.equal(game.lastRejection.reason, 'wall');
});

test('a cart cannot walk into a part cell', () => {
  const game = createGame(levelOne);
  // Flip to repel first: the S part is driven against the left wall and
  // stays put, so walking into its cell is rejected.
  applyAction(game, { type: ACTIONS.toggle });
  const partCell = { ...game.state.parts[0] };
  // Walk the cart up to the cell immediately right of the pinned part.
  let guard = 0;
  while (
    !(game.state.cart.x === partCell.x + 1 && game.state.cart.y === partCell.y) &&
    guard < 20
  ) {
    applyAction(game, { type: ACTIONS.move, dir: 'left' });
    guard += 1;
  }
  const outcome = applyAction(game, { type: ACTIONS.move, dir: 'left' });
  assert.equal(outcome.ok, false);
  assert.equal(game.lastRejection.reason, 'cart-part');
});

test('undo restores cart pole and every part position', () => {
  const game = createGame(levelOne);
  const startKey = stateKey(game.state);
  applyAction(game, { type: ACTIONS.toggle });
  applyAction(game, { type: ACTIONS.move, dir: 'left' });
  assert.equal(game.state.turn, 2);
  assert.ok(undo(game));
  assert.equal(game.state.turn, 1);
  assert.ok(undo(game));
  assert.equal(stateKey(game.state), startKey);
  assert.equal(undo(game), false);
});

test('restart returns to the initial snapshot and clears history', () => {
  const game = createGame(levelOne);
  const startKey = stateKey(game.state);
  applyAction(game, { type: ACTIONS.toggle });
  applyAction(game, { type: ACTIONS.move, dir: 'left' });
  restart(game);
  assert.equal(stateKey(game.state), startKey);
  assert.deepEqual(game.history, []);
  assert.equal(game.won, false);
  assert.equal(game.lastReport, null);
});

test('replaying history rebuilds an identical state', () => {
  const game = createGame(levelOne);
  const actions = [
    { type: ACTIONS.move, dir: 'left' },
    { type: ACTIONS.toggle },
    { type: ACTIONS.move, dir: 'left' },
  ];
  for (const action of actions) applyAction(game, action);
  const rebuilt = stateFromActions(levelOne, game.history);
  assert.equal(stateKey(rebuilt), stateKey(game.state));
});

test('the level can actually be won and win flips exactly once', () => {
  const game = createGame(levelOne);
  const solution = [
    { type: ACTIONS.move, dir: 'left' },
    { type: ACTIONS.move, dir: 'right' },
    { type: ACTIONS.move, dir: 'right' },
  ];
  for (const action of solution) {
    const outcome = applyAction(game, action);
    assert.equal(outcome.ok, true);
  }
  assert.equal(isWon(levelOne, game.state), true);
  assert.equal(game.won, true);
});

test('every direction constant resolves to a real direction', () => {
  for (const name of ['up', 'down', 'left', 'right']) {
    assert.ok(DIRS[name]);
  }
});
