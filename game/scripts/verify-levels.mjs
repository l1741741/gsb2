// 关卡自检与电池配平工具（Node 运行，无依赖）：
//   node game/scripts/verify-levels.mjs
// 1. 校验所有关卡定义；
// 2. 逐条执行每张关卡的 demo 标准解法，必须全部合法且通关；
// 3. 二分/线性搜索每张关卡 demo 通关所需的最小电池容量；
// 4. L3 额外对比“不断开负载”的脚本，确认出厂容量下必须削负载才能赢。

import { LEVELS, getLevel } from '../src/engine/levels.js';
import { validateLevelDefinition, snapshotState } from '../src/engine/engine.js';
import { GameSession } from '../src/engine/session.js';

function runScript(level, commands, capacityOverride) {
  const target = capacityOverride === undefined
    ? level
    : { ...level, battery: { ...level.battery, capacity: capacityOverride } };
  const session = new GameSession(target);
  const failures = [];
  for (const [index, cmd] of commands.entries()) {
    const outcome = session.apply(cmd);
    if (!outcome.ok) {
      failures.push({ index, cmd, error: outcome.error });
      break;
    }
  }
  return { session, failures };
}

function minCapacityToWin(level, commands, maxCap = 800) {
  for (let cap = 1; cap <= maxCap; cap += 1) {
    const target = { ...level, battery: { ...level.battery, capacity: cap } };
    const session = new GameSession(target);
    let scriptError = null;
    for (const [index, cmd] of commands.entries()) {
      const outcome = session.apply(cmd);
      if (!outcome.ok) {
        // 电池耗尽/已通关后引擎拒绝后续指令属于预期的终态，不是脚本本身非法。
        if (outcome.error.code === 'GAME_OVER') break;
        scriptError = { index, error: outcome.error };
        break;
      }
    }
    if (scriptError) return null;
    if (session.state.status === 'won') return cap;
  }
  return null;
}

let hadProblem = false;

for (const level of LEVELS) {
  console.log(`\n=== ${level.id} ${level.name} (${level.cols}x${level.rows}) ===`);
  const problems = validateLevelDefinition(level);
  if (problems.length > 0) {
    hadProblem = true;
    console.log('  关卡定义问题:');
    for (const p of problems) console.log(`   - ${p}`);
    continue;
  }
  console.log(`  定义校验通过；demo 指令 ${level.demo.length} 条；出厂电池容量 ${level.battery.capacity}`);

  const { session, failures } = runScript(level, level.demo);
  if (failures.length > 0) {
    hadProblem = true;
    const f = failures[0];
    console.log(`  ✗ demo 第 ${f.index + 1} 条指令被拒绝:`, f.error.code, f.error.message);
    console.log('    指令:', JSON.stringify(f.cmd));
    continue;
  }
  const s = session.state;
  console.log(`  ✓ demo 通关：status=${s.status} turn=${s.turn} 电池剩余 ${s.battery.energy}/${s.battery.capacity}`);
  const last = s.lastReport;
  console.log(`    最后一回合耗电 ${last.draw}；接触器响应记录:`,
    last.responses.map((r) => `${r.id}@wave${r.wave}`).join(', ') || '无');

  const minCap = minCapacityToWin(level, level.demo);
  console.log(`  配平：demo 通关最小容量 ≈ ${minCap}；出厂容量余量 ${level.battery.capacity - (minCap ?? 0)}`);
  if (minCap !== null && level.battery.capacity < minCap) {
    hadProblem = true;
    console.log('  ✗ 出厂容量小于通关最小容量！');
  }

  if (level.id === 'L3') {
    const naive = level.demo.filter((cmd) => cmd.t !== 'load');
    const naiveAtShip = runScript(level, naive);
    const ns = naiveAtShip.session.state;
    console.log(`  L3 对照（不断开负载，${naive.length} 条指令）：status=${ns.status} turn=${ns.turn} reason=${ns.reason ?? '-'}`);
    if (naiveAtShip.failures.length && naiveAtShip.failures[0].error.code !== 'GAME_OVER') {
      console.log('  naive 脚本有非法指令:', naiveAtShip.failures[0].error.message);
    }
    const naiveMin = minCapacityToWin(level, naive);
    console.log(`  L3 对照：全负载脚本通关最小容量 ≈ ${naiveMin}（出厂 ${level.battery.capacity} 应小于该值）`);
    if (ns.status !== 'lost') {
      hadProblem = true;
      console.log('  ✗ 出厂容量下“不断负载”应当失败（耗尽）');
    }
    if (naiveMin !== null && level.battery.capacity >= naiveMin) {
      hadProblem = true;
      console.log('  ✗ 出厂容量足以让全负载脚本通关，削负载不是必需的');
    }
  }
}

// 回放一致性快查
console.log('\n=== 回放一致性 ===');
for (const level of LEVELS) {
  const session = new GameSession(level);
  for (const cmd of level.demo) session.apply(cmd);
  const replay = session.toReplay();
  const rerun = runScript(level, replay.commands);
  const a = snapshotState(session.state);
  const b = snapshotState(rerun.session.state);
  const same = JSON.stringify(a) === JSON.stringify(b);
  console.log(`  ${level.id}: 重放状态一致=${same}；重放结果=${rerun.session.state.status}`);
  if (!same || rerun.session.state.status !== 'won') hadProblem = true;
}

console.log(`\n${hadProblem ? 'VERIFY FAILED' : 'VERIFY OK'}`);
process.exit(hadProblem ? 1 : 0);
