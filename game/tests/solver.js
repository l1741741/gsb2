import { applyAction, createGame } from '../src/engine.js';

/**
 * BFS 求解器：验证关卡可解并给出最短解。
 * 状态 = 推车位置 + 极性 + 各零件位置（零件编号固定，顺序即数组顺序）。
 */
export function solve(level, { maxStates = 400000, maxDepth = 60 } = {}) {
  const start = createGame(level);
  const encode = (s) =>
    `${s.cart.x},${s.cart.y},${s.polarity}|${s.parts.map((p) => `${p.x},${p.y}`).join(';')}`;

  const ACTIONS = [
    { type: 'move', dir: 'up' },
    { type: 'move', dir: 'down' },
    { type: 'move', dir: 'left' },
    { type: 'move', dir: 'right' },
    { type: 'toggle' },
  ];

  const seen = new Set([encode(start)]);
  let frontier = [{ state: start, path: [] }];

  for (let depth = 0; depth <= maxDepth; depth += 1) {
    const nextFrontier = [];
    for (const node of frontier) {
      if (node.state.won) return { solved: true, moves: node.path.length, path: node.path };
      if (depth === maxDepth) continue;
      for (const action of ACTIONS) {
        const result = applyAction(node.state, action);
        if (!result.ok) continue;
        const key = encode(result.state);
        if (seen.has(key)) continue;
        seen.add(key);
        if (seen.size > maxStates) return { solved: false, reason: 'state-cap', states: seen.size };
        nextFrontier.push({ state: result.state, path: [...node.path, action] });
      }
    }
    frontier = nextFrontier;
    if (frontier.length === 0) break;
  }
  return { solved: false, states: seen.size };
}
