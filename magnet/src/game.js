// Turn state machine: one move or one pole switch per turn, undo / restart
// / replay, and win detection. A turn snapshot records the cart pole and
// every part position, so history alone fully reconstructs any past state.

import { DIRS, oppositePole } from './model.js';
import { cartBlockReason, resolveMagnetism } from './rules.js';

export const ACTIONS = Object.freeze({
  move: 'move',
  toggle: 'toggle',
});

export function createGame(level) {
  return {
    level,
    state: freshState(level),
    history: [], // committed actions, oldest first
    log: [], // one entry per committed turn, including its resolution report
    lastReport: null, // magnetic report of the latest committed turn
    lastRejection: null, // { action, reason } for the most recent rejected input
    won: false,
  };
}

function freshState(level) {
  return {
    turn: 0,
    cart: { ...level.cartStart },
    parts: level.parts.map((part) => ({ ...part })),
  };
}

export function isWon(level, state) {
  return level.markers.every((marker) => {
    const occupant = state.parts.find(
      (part) => part.x === marker.x && part.y === marker.y,
    );
    if (!occupant) return false;
    return marker.requires === null || occupant.pole === marker.requires;
  });
}

// Recompute a state from scratch by replaying actions; used by undo and by
// the replay module, and as an independent check that history is sufficient.
export function stateFromActions(level, actions) {
  const state = freshState(level);
  for (const action of actions) {
    stepState(level, state, action);
  }
  return state;
}

function stepState(level, state, action) {
  if (action.type === ACTIONS.toggle) {
    state.cart.pole = oppositePole(state.cart.pole);
  } else if (action.type === ACTIONS.move) {
    const dir = DIRS[action.dir];
    if (!dir) throw new Error(`unknown direction: ${action.dir}`);
    state.cart.x += dir.x;
    state.cart.y += dir.y;
  } else {
    throw new Error(`unknown action: ${action.type}`);
  }
  const report = resolveMagnetism(level, state);
  for (const result of report.results) {
    const part = state.parts.find((candidate) => candidate.id === result.partId);
    part.x = result.to.x;
    part.y = result.to.y;
  }
  state.turn += 1;
  return report;
}

export function stateKey(state) {
  const cart = `${state.cart.x},${state.cart.y},${state.cart.pole}`;
  const parts = state.parts
    .map((part) => `${part.id}:${part.x},${part.y}`)
    .sort()
    .join('|');
  return `${cart}#${parts}`;
}

// Apply a player action. Illegal actions are rejected without mutating
// anything and without consuming a turn; the rejection reason is stored for
// the UI. Legal actions always commit a turn, even when no part moves.
export function applyAction(game, action) {
  const { level, state } = game;

  if (action.type === ACTIONS.move) {
    const dir = DIRS[action.dir];
    if (!dir) throw new Error(`unknown direction: ${action.dir}`);
    const reason = cartBlockReason(level, state, dir);
    if (reason) {
      game.lastRejection = { action, reason };
      return { ok: false, reason };
    }
  } else if (action.type !== ACTIONS.toggle) {
    throw new Error(`unknown action: ${action.type}`);
  }

  const report = stepState(level, state, action);
  game.history.push(action);
  game.lastReport = report;
  game.lastRejection = null;
  game.log.push({
    turn: state.turn,
    action: { ...action },
    report,
  });
  if (!game.won && isWon(level, state)) game.won = true;
  return { ok: true, report };
}

export function undo(game) {
  if (game.history.length === 0) return false;
  const actions = game.history.slice(0, -1);
  game.history = actions;
  game.log = game.log.slice(0, actions.length);
  game.state = stateFromActions(game.level, actions);
  game.won = isWon(game.level, game.state);
  // The visible annotations always describe the latest COMMITTED turn;
  // reports were computed from that turn's pre-turn snapshot and stored.
  game.lastReport = game.log.length ? game.log.at(-1).report : null;
  game.lastRejection = null;
  return true;
}

export function restart(game) {
  game.state = freshState(game.level);
  game.history = [];
  game.log = [];
  game.lastReport = null;
  game.lastRejection = null;
  game.won = false;
}
