// Breadth-first solver over full turn states (cart cell + pole + part
// positions). It serves two purposes: guaranteeing the shipped levels are
// actually solvable, and producing canonical shortest solutions that the
// replay tests and the in-game replay button use.
//
// Each visited state stores its BFS parent and the action that reached it,
// so expansion costs one stateFromActions per edge and solution recovery is
// a simple parent walk.

import { stateFromActions, stateKey, isWon } from './game.js';
import { allPossibleActions } from './replay.js';
import { DIRS, cartBlockReason } from './rules.js';

function legalActions(level, state) {
  return allPossibleActions().filter((action) => {
    if (action.type !== 'move') return true;
    return cartBlockReason(level, state, DIRS[action.dir]) === null;
  });
}

function breadthFirst(level, { maxStates = 200000, stopAtWon = true }) {
  const start = stateFromActions(level, []);
  const startKey = stateKey(start);
  // key -> { parent: key|null, action, state }
  const seen = new Map([[startKey, { parent: null, action: null, state: start }]]);
  const queue = [startKey];
  let head = 0;

  while (head < queue.length) {
    const key = queue[head];
    head += 1;
    const record = seen.get(key);
    if (stopAtWon && isWon(level, record.state)) {
      return { seen, queue, winKey: key, budgetHit: false };
    }
    const history = recoverActions(seen, key);
    for (const action of legalActions(level, record.state)) {
      const next = stateFromActions(level, [...history, action]);
      const nextKey = stateKey(next);
      if (seen.has(nextKey)) continue;
      seen.set(nextKey, { parent: key, action, state: next });
      queue.push(nextKey);
      if (seen.size > maxStates) {
        return { seen, queue, winKey: null, budgetHit: true };
      }
    }
  }
  return { seen, queue, winKey: null, budgetHit: false };
}

function recoverActions(seen, key) {
  const actions = [];
  let nodeKey = key;
  while (seen.get(nodeKey).parent !== null) {
    const record = seen.get(nodeKey);
    actions.push(record.action);
    nodeKey = record.parent;
  }
  actions.reverse();
  return actions;
}

export function solve(level, options = {}) {
  const { seen, winKey, budgetHit } = breadthFirst(level, options);
  if (winKey === null) {
    return {
      solvable: false,
      reason: budgetHit ? 'state-budget' : 'exhausted',
      explored: seen.size,
    };
  }
  const actions = recoverActions(seen, winKey);
  return { solvable: true, actions, explored: seen.size, turns: actions.length };
}

export function countReachableStates(level, options = {}) {
  const { seen, budgetHit } = breadthFirst(level, { ...options, stopAtWon: false });
  if (budgetHit) throw new Error('state budget exceeded');
  return seen.size;
}
