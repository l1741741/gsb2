// 关卡自检：用 BFS 求解每道内置关卡，打印最短指令序列；任一关卡无解则退出码 1。
// 运行：npm run verify
import { LEVELS } from '../src/levels.js';
import { solveLevel, commandsToLabelSequence } from '../src/solver.js';
import { createInitialState, planAction, isWon, stateFingerprint } from '../src/engine.js';

let failures = 0;

for (const level of LEVELS) {
  const result = solveLevel(level);
  if (!result.ok) {
    failures += 1;
    console.error(`✗ ${level.name} 求解失败：${result.reason}（探索 ${result.explored} 个状态）`);
    continue;
  }

  // 用引擎逐条复演求解器给出的指令，确认每步合法且最终胜利。
  let state = createInitialState(level);
  const fingerprints = [stateFingerprint(state)];
  for (const command of result.commands) {
    const planned = planAction(level, state, command);
    if (!planned.ok) {
      failures += 1;
      console.error(`✗ ${level.name} 求解路径复演在 ${JSON.stringify(command)} 处失败：${planned.reason}`);
      break;
    }
    state = planned.state;
    fingerprints.push(stateFingerprint(state));
  }

  const won = isWon(level, state);
  if (!won) {
    failures += 1;
    console.error(`✗ ${level.name} 求解路径复演后未到达出口`);
    continue;
  }

  const sequence = commandsToLabelSequence(result.commands).join(' ');
  console.log(`✓ ${level.name}：BFS 可通关，${result.depth} 步，探索 ${result.explored} 状态`);
  console.log(`  解法：${sequence}`);
  console.log(`  终局：玩家 (${state.player.x},${state.player.y}) 层${state.player.layer}；`
    + `箱子 ${state.boxes.map((b) => `(${b.x},${b.y})层${b.layer}`).join('，') || '无'}`);
}

if (failures > 0) {
  console.error(`\n${failures} 道关卡未通过可解性校验`);
  process.exit(1);
}
console.log('\n全部关卡可解。');
