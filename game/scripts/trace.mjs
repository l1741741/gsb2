// 临时排查脚本：回放两关参考解法，打印时间轴与关键状态。
// 用法：node scripts/trace.mjs [levelId]
import { LEVELS, parseLevel } from '../dist/src/engine/levels.js';
import { simulateFrames, deriveMechanisms } from '../dist/src/engine/engine.js';
import { SOLUTIONS } from '../dist/src/engine/solutions.js';
import { timelineText, scriptText } from '../dist/src/engine/timeline.js';

const id = process.argv[2];
for (const level of LEVELS) {
  if (id && level.id !== id) continue;
  const script = SOLUTIONS[level.id];
  console.log('='.repeat(78));
  console.log(level.name, level.id, 'budget', level.rewindBudget);
  console.log('script:', scriptText(script));
  const frames = simulateFrames(level, script);
  const final = frames[frames.length - 1];
  console.log('final status:', final.status, 'turn:', final.turn, 'budget:', `${final.budgetUsed}/${final.budgetTotal}`);
  console.log('player:', JSON.stringify(final.world.player));
  console.log('shadows:', JSON.stringify(final.world.shadows.map((s) => ({ id: s.id, pos: s.pos, cursor: s.cursor, len: s.script.length, done: s.done, script: s.script }))));
  const parsed = parseLevel(level);
  const units = [
    { id: 'player', pos: final.world.player },
    ...final.world.shadows.map((s) => ({ id: `shadow#${s.id}`, pos: s.pos })),
  ];
  console.log('mechanisms final:', JSON.stringify(deriveMechanisms(parsed, units).open));
  console.log('-'.repeat(78));
  console.log(timelineText(final));
}
