// Search utilities for verifying Hive Haul levels.
//
// BFS proves the shortest solution but explodes when both bearers start free,
// because walking dominates the state space. A* with a piece-position heuristic
// is used for design-time checks; BFS remains the reference for the small
// puzzle states used in tests.

import { ENDS, applyAction, beamCells, isVictory, serializeState } from './engine.js';
import { hexDistance } from './hex.js';

function enumerateActions(state) {
  const actions = [];
  const active = state.workers[state.active];
  if (!active) return actions;
  if (!active.grip) {
    for (let dir = 0; dir < 6; dir += 1) actions.push({ type: 'move', worker: active.id, dir });
  }
  for (const end of ENDS) {
    if (active.grip !== end) actions.push({ type: 'grip', worker: active.id, end });
    if (active.grip === end) actions.push({ type: 'release', worker: active.id, end });
  }
  for (const other of state.workers) {
    if (other.id === active.id) continue;
    for (const end of ENDS) actions.push({ type: 'handoff', from: active.id, to: other.id, end });
  }
  for (let dir = 0; dir < 6; dir += 1) actions.push({ type: 'translate', dir });
  for (const end of ENDS) {
    for (const turns of [1, -1, 2, -2]) actions.push({ type: 'rotate', end, turns });
  }
  return actions;
}

// Restricting release keeps verification searches small. Releasing creates a
// huge free-walking state space that is useful for play but not for proving a
// carrying route.
function actionsFor(state, options) {
  const actions = enumerateActions(state);
  const allowed = options.allowedTypes ?? null;
  if (!allowed) return actions;
  const set = new Set(allowed);
  return actions.filter((action) => set.has(action.type));
}

// Lower bound on remaining beam-only actions: cell distance of the nose plus
// the number of 60-degree turns needed to match orientation (0 or 1 for a
// straight footprint; the level targets are all collinear, so parity works).
function heuristic(level, state) {
  let distance = 0;
  for (const entry of level.target.cells) {
    let best = Infinity;
    for (const beamCell of beamCells(state.beam)) {
      const d = hexDistance(entry, beamCell);
      if (d < best) best = d;
    }
    distance = Math.max(distance, best);
  }
  const directionDelta = Math.abs(
    ((state.beam.dir - level.target.dir) % 6 + 6) % 6 > 3
      ? 6 - (((state.beam.dir - level.target.dir) % 6 + 6) % 6)
      : ((state.beam.dir - level.target.dir) % 6 + 6) % 6,
  );
  const turns = directionDelta === 0 || directionDelta === 3 ? 0 : 1;
  return distance + turns;
}

class MinHeap {
  constructor() {
    this.items = [];
  }

  push(item) {
    this.items.push(item);
    let index = this.items.length - 1;
    while (index > 0) {
      const parent = (index - 1) >> 1;
      if (this.items[parent].f <= this.items[index].f) break;
      [this.items[parent], this.items[index]] = [this.items[index], this.items[parent]];
      index = parent;
    }
  }

  pop() {
    const top = this.items[0];
    const last = this.items.pop();
    if (this.items.length > 0) {
      this.items[0] = last;
      let index = 0;
      for (;;) {
        const left = index * 2 + 1;
        const right = left + 1;
        let smallest = index;
        if (left < this.items.length && this.items[left].f < this.items[smallest].f) smallest = left;
        if (right < this.items.length && this.items[right].f < this.items[smallest].f) smallest = right;
        if (smallest === index) break;
        [this.items[smallest], this.items[index]] = [this.items[index], this.items[smallest]];
        index = smallest;
      }
    }
    return top;
  }

  get size() {
    return this.items.length;
  }
}

export function solve(level, initialState, options = {}) {
  if (!initialState) throw new TypeError('solve needs an initial state');
  const maxNodes = options.maxNodes ?? 200000;
  const queue = [{ state: initialState, actions: [] }];
  const visited = new Set([serializeState(initialState)]);
  let head = 0;
  let expanded = 0;

  while (head < queue.length) {
    const node = queue[head];
    head += 1;
    expanded += 1;
    if (expanded > maxNodes) {
      return { ok: false, reason: 'node-budget', expanded, visited: visited.size };
    }
    if (isVictory(node.state, level)) {
      return { ok: true, actions: node.actions, expanded, visited: visited.size };
    }
    for (const action of actionsFor(node.state, options)) {
      const result = applyAction(level, node.state, action);
      if (!result.ok) continue;
      const stateKey = serializeState(result.state);
      if (visited.has(stateKey)) continue;
      visited.add(stateKey);
      queue.push({ state: result.state, actions: [...node.actions, action] });
    }
  }
  return { ok: false, reason: 'exhausted', expanded, visited: visited.size };
}

// A* used for design-time validation of larger levels.
export function astar(level, initialState, options = {}) {
  if (!initialState) throw new TypeError('astar needs an initial state');
  const maxNodes = options.maxNodes ?? 400000;
  const open = new MinHeap();
  const startH = heuristic(level, initialState);
  open.push({ state: initialState, actions: [], g: 0, f: startH });
  const best = new Map([[serializeState(initialState), 0]]);
  let expanded = 0;

  while (open.size > 0) {
    const node = open.pop();
    const nodeKey = serializeState(node.state);
    if ((best.get(nodeKey) ?? Infinity) < node.g) continue;
    expanded += 1;
    if (expanded > maxNodes) {
      return { ok: false, reason: 'node-budget', expanded, visited: best.size };
    }
    if (isVictory(node.state, level)) {
      return { ok: true, actions: node.actions, expanded, visited: best.size };
    }
    for (const action of actionsFor(node.state, options)) {
      const result = applyAction(level, node.state, action);
      if (!result.ok) continue;
      const nextKey = serializeState(result.state);
      const g = node.g + 1;
      if (g >= (best.get(nextKey) ?? Infinity)) continue;
      best.set(nextKey, g);
      open.push({
        state: result.state,
        actions: [...node.actions, action],
        g,
        f: g + heuristic(level, result.state),
      });
    }
  }
  return { ok: false, reason: 'exhausted', expanded, visited: best.size };
}

export function replay(level, actions, initialState) {
  let state = initialState;
  for (let i = 0; i < actions.length; i += 1) {
    const result = applyAction(level, state, actions[i]);
    if (!result.ok) {
      return { ok: false, index: i, action: actions[i], error: result, state };
    }
    state = result.state;
  }
  return { ok: isVictory(state, level), state, steps: actions.length };
}
