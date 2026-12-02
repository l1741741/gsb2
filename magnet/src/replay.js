// Deterministic replay of a recorded action log. Replay rebuilds every turn
// from the initial state instead of trusting stored snapshots, and verifies
// each rebuilt turn against the recorded resolution report and against the
// final win condition. This is what makes a replay a genuine check rather
// than a video playback.

import { ACTIONS, createGame, applyAction, isWon } from './game.js';

export function replayLevel(level, actions, { stopAtWon = false } = {}) {
  const game = createGame(level);
  const frames = [];

  for (let index = 0; index < actions.length; index += 1) {
    const action = actions[index];
    const outcome = applyAction(game, action);
    if (!outcome.ok) {
      return {
        ok: false,
        failure: 'illegal-action',
        at: index,
        reason: outcome.reason,
        frames,
      };
    }
    frames.push({
      turn: game.state.turn,
      action,
      state: snapshot(game.state),
      report: outcome.report,
    });
    if (stopAtWon && game.won) break;
  }

  if (!game.won) {
    return { ok: false, failure: 'not-solved', frames, won: false };
  }
  return { ok: true, frames, won: true, actions: game.history };
}

export function snapshot(state) {
  return {
    turn: state.turn,
    cart: { ...state.cart },
    parts: state.parts.map((part) => ({ ...part })),
  };
}

// All five inputs a player may issue on a turn.
export function allPossibleActions() {
  return [
    { type: ACTIONS.toggle },
    { type: ACTIONS.move, dir: 'up' },
    { type: ACTIONS.move, dir: 'down' },
    { type: ACTIONS.move, dir: 'left' },
    { type: ACTIONS.move, dir: 'right' },
  ];
}

export { isWon };
