/** 演示：用参考解法打两遍内置关卡，打印可读时间轴。 */

import { LEVELS } from './levels.ts';
import { checkDeterminism, replay } from './replay.ts';

for (const { level, solution } of LEVELS) {
  console.log(`=== ${level.name}（${level.id}）===`);
  console.log(`倒走预算：${level.maxRewinds} 次，每次回退 ${level.rewindSteps} 回合\n`);
  const result = replay(level, solution);
  console.log(result.timeline);
  console.log(`\n结果：${result.won ? '通关' : '未通关'}`);
  const drift = checkDeterminism(level, solution);
  console.log(`确定性校验：${drift === null ? '通过（两次重放完全一致）' : `失败：${drift}`}`);
  console.log();
}
