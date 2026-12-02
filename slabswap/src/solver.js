// 关卡可解性验证用的 BFS 求解器（纯逻辑，无 DOM）。
// 状态键只包含角色/箱子的坐标与层（回合数可由路径长度推出），
// 动作为引擎支持的全部五种指令；找到出口即回溯出规范指令序列。

import { parseLevel, createInitialState, planAction, isWon } from './engine.js';

const ALL_ACTIONS = [
  { type: 'move', dir: 'up' },
  { type: 'move', dir: 'down' },
  { type: 'move', dir: 'left' },
  { type: 'move', dir: 'right' },
  { type: 'swap' },
];

function actorKey(state) {
  return JSON.stringify({
    p: state.player,
    b: state.boxes.map((b) => ({ id: b.id, x: b.x, y: b.y, layer: b.layer })),
  });
}

/**
 * @returns {{ok:true, commands:object[], explored:number, depth:number} |
 *           {ok:false, reason:string, explored:number}}
 */
export function solveLevel(levelDef, options = {}) {
  const maxStates = options.maxStates ?? 300000;
  const level = parseLevel(levelDef);
  const initial = createInitialState(level);
  const startKey = actorKey(initial);

  // key -> 节点（含父键与产生该节点的指令），用父指针回溯路径
  const nodes = new Map();
  nodes.set(startKey, { key: startKey, state: initial, parentKey: null, command: null });
  const queue = [startKey];
  let head = 0;
  let explored = 1;

  while (head < queue.length) {
    const key = queue[head];
    head += 1;
    const node = nodes.get(key);

    if (isWon(level, node.state)) {
      const commands = [];
      let current = node;
      while (current.command) {
        commands.push(current.command);
        current = nodes.get(current.parentKey);
      }
      commands.reverse();
      return { ok: true, commands, explored, depth: commands.length };
    }

    for (const action of ALL_ACTIONS) {
      const result = planAction(level, node.state, action);
      if (!result.ok) continue;
      const nextKey = actorKey(result.state);
      if (nodes.has(nextKey)) continue;
      nodes.set(nextKey, { key: nextKey, state: result.state, parentKey: key, command: result.action });
      queue.push(nextKey);
      explored += 1;
      if (explored > maxStates) {
        return { ok: false, reason: 'state-limit', explored };
      }
    }
  }
  return { ok: false, reason: 'no-solution', explored };
}

export function commandLabel(command) {
  if (command.type === 'swap') return 'swap';
  return command.dir;
}

export function commandsToLabelSequence(commands) {
  return commands.map(commandLabel);
}
