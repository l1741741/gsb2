// 开发用求解器：对状态空间做 BFS，客观验证关卡可解，并打印最短操作串。
// connectedOnly=true 时禁用释放/重连，用于证明某关“纯拉线无解、必须重连”。
// 仅用于关卡设计自检，不参与游戏运行时。
import { applyAction, createInitialState } from '../src/engine.js';

const DIRS = ['up', 'down', 'left', 'right'];

function candidateActions(state, connectedOnly) {
  const active = state.active;
  const actions = DIRS.map((dir) => ({ type: 'move', robot: active, dir }));
  if (!connectedOnly) {
    actions.push({ type: 'release', robot: active });
    actions.push({ type: 'reconnect', robot: active });
  }
  return actions;
}

export function solve(levelIndex, { connectedOnly = false, maxStates = 200000 } = {}) {
  const start = createInitialState(levelIndex);
  const queue = [start];
  const seen = new Set([JSON.stringify(start)]);
  const parent = new Map();
  let explored = 0;

  while (queue.length > 0) {
    const state = queue.shift();
    explored += 1;
    if (state.won) {
      const key = JSON.stringify(state);
      const actions = [];
      let cursor = key;
      while (parent.has(cursor)) {
        const link = parent.get(cursor);
        actions.unshift(link.action);
        cursor = link.prevKey;
      }
      return { actions, explored, finalState: state };
    }
    if (explored > maxStates) break;
    for (const action of candidateActions(state, connectedOnly)) {
      const next = applyAction(state, action);
      if (next === state) continue;
      const nextKey = JSON.stringify(next);
      if (seen.has(nextKey)) continue;
      seen.add(nextKey);
      parent.set(nextKey, { prevKey: JSON.stringify(state), action });
      queue.push(next);
    }
  }
  return { actions: null, explored };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  for (let i = 0; i < 2; i += 1) {
    const full = solve(i);
    const connected = solve(i, { connectedOnly: true });
    console.log(`level ${i}:`);
    console.log(`  connected-only: ${connected.actions ? `solvable (${connected.actions.length} actions)` : 'UNSOLVABLE'}`);
    if (full.actions) {
      console.log(`  with release/reconnect: solved in ${full.actions.length} actions, explored ${full.explored}`);
      const usedRelease = full.actions.some((a) => a.type !== 'move');
      console.log(`  shortest solution uses release/reconnect: ${usedRelease}`);
    } else {
      console.log('  UNSOLVABLE even with release/reconnect');
      process.exitCode = 1;
    }
  }
}
