/**
 * cli.ts —— 本地命令行入口。
 *
 * 用法：
 *   node src/cli.ts run <scenario.json> [--out <trace.json>]
 *       跑回滚模拟，打印运行记录、拒收清单、离线一致性对比、到达顺序对比。
 *   node src/cli.ts offline <scenario.json>
 *       只跑离线基准。
 *   node src/cli.ts check <scenario.json>
 *       跑全部校验，以非零退出码报告失败（供脚本/CI 使用）。
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { loadScenario, type Scenario } from './input.ts';
import { RollbackRunner, type RunTrace } from './rollback.ts';
import {
  compareArrivalOrders,
  compareWithOffline,
  runOffline,
} from './offline.ts';

function load(path: string): Scenario {
  const text = readFileSync(resolve(path), 'utf8');
  return loadScenario(JSON.parse(text));
}

function printTrace(trace: RunTrace): void {
  console.log(`\n=== 场景：${trace.scenario}（共 ${trace.totalSteps} 步，保存窗口 ${trace.rollbackWindow}）===`);

  console.log('\n-- 权威逐帧状态（每一步最终生效的尝试）--');
  const auth = new Map<number, { hash: string; inputs: string }>();
  for (const f of trace.frames) {
    if (f.superseded) continue;
    auth.set(f.step, {
      hash: f.hashAfter,
      inputs: `P0[${f.inputs[0].action}/${f.inputs[0].dir}${f.predicted[0] ? '?预测' : ''}] ` +
        `P1[${f.inputs[1].action}/${f.inputs[1].dir}${f.predicted[1] ? '?预测' : ''}]`,
    });
  }
  for (const [step, info] of [...auth.entries()].sort((a, b) => a[0] - b[0])) {
    console.log(`  步 ${String(step).padStart(2, ' ')}  hash=${info.hash}  ${info.inputs}`);
  }

  console.log(`\n-- 回滚记录（${trace.rollbacks.length} 次）--`);
  if (trace.rollbacks.length === 0) console.log('  （无）');
  for (const rb of trace.rollbacks) {
    console.log(
      `  #${rb.id} 第${rb.detectedAtStep}步检测到，定位回滚到第 ${rb.correctedStep} 步，` +
      `重跑 ${rb.framesReRun} 帧；P${rb.player}${rb.label ? `（${rb.label}）` : ''}`,
    );
    console.log(
      `      预测输入 ${rb.predictedInput.action}/${rb.predictedInput.dir} -> ` +
        `真实输入 ${rb.actualInput.action}/${rb.actualInput.dir}`,
    );
    console.log(`      预测状态 hash=${rb.predictedHash}  修正状态 hash=${rb.correctedHash}`);
    const pp = rb.predictedStateAfter.players;
    const cp = rb.correctedStateAfter.players;
    for (let i = 0; i < 2; i++) {
      console.log(
        `      P${i} 预测: 位置(${pp[i].x.toFixed(1)},${pp[i].y.toFixed(1)}) 体力=${pp[i].stamina} ` +
          `蓄力=${pp[i].charge} 闪避剩余=${pp[i].dodgeRemaining}`,
      );
      console.log(
        `      P${i} 修正: 位置(${cp[i].x.toFixed(1)},${cp[i].y.toFixed(1)}) 体力=${cp[i].stamina} ` +
          `蓄力=${cp[i].charge} 闪避剩余=${cp[i].dodgeRemaining}`,
      );
    }
  }

  console.log(`\n-- 被拒绝的输入（${trace.rejected.length} 条）--`);
  if (trace.rejected.length === 0) console.log('  （无）');
  for (const r of trace.rejected) {
    const e = r.event;
    console.log(
      `  [${r.reason}] 第${r.atStep}步处理：P${e.player} 目标步${e.targetStep} ` +
        `${e.input.action}/${e.input.dir}${e.label ? `（${e.label}）` : ''}` +
        `${r.existing ? `，已登记=${r.existing.action}/${r.existing.dir}` : ''}`,
    );
  }

  const s = trace.finalState;
  console.log('\n-- 最终状态 --');
  for (const p of s.players) {
    console.log(
      `  P${p.id}: 位置(${p.x},${p.y}) 体力=${p.stamina} 蓄力=${p.charge} ` +
        `闪避剩余=${p.dodgeRemaining}`,
    );
  }
  console.log(
    `  碰撞结算次数=${s.collisionCount}  闪避触发次数=${s.dodgeCount}  最终 hash=${trace.finalHash}`,
  );
  console.log('\n-- 确定性运行日志 --');
  for (const line of trace.log) console.log(`  ${line}`);
}

function main(): void {
  const [cmd, scenarioPath, ...rest] = process.argv.slice(2);
  if (cmd === undefined || scenarioPath === undefined) {
    console.log('用法: node src/cli.ts <run|offline|check> <scenario.json> [--out trace.json]');
    process.exit(2);
  }
  const scenario = load(scenarioPath);
  const outIdx = rest.indexOf('--out');
  const outPath = outIdx >= 0 ? rest[outIdx + 1] : undefined;
  if (outIdx >= 0 && (outPath === undefined || outPath.startsWith('--'))) {
    console.error('--out 需要指定输出文件路径');
    process.exit(2);
  }

  if (cmd === 'offline') {
    const off = runOffline(scenario);
    console.log(`离线基准最终 hash=${off.finalHash}`);
    console.log(JSON.stringify(off.finalState, null, 2));
    return;
  }

  const trace = new RollbackRunner(scenario).run();
  printTrace(trace);

  const report = compareWithOffline(scenario, trace);
  console.log('\n-- 离线一致性校验（回滚结果必须等于第一步即知全部输入的离线运行）--');
  console.log(`  离线最终 hash=${report.offlineFinalHash}`);
  console.log(`  回滚最终 hash=${report.rollbackFinalHash}`);
  console.log(`  逐帧一致: ${report.equal ? '是 ✅' : '否 ❌'}；最终态一致: ${report.finalEqual ? '是 ✅' : '否 ❌'}`);
  if (!report.equal) for (const d of report.diffs) console.log(`  不一致帧: 步${d.step} 离线=${d.offlineHash} 回滚=${d.rollbackHash}`);

  const order = compareArrivalOrders(scenario, 3);
  console.log('\n-- 到达顺序不变性（同一批有效输入，三种到达顺序）--');
  for (const v of order.perVariant) {
    console.log(
      `  变体${v.variant}: 最终 hash=${v.finalHash} 回滚=${v.rollbackCount} 次 拒收=${v.rejectedCount} 条`,
    );
  }
  console.log(`  三种顺序最终态完全一致: ${order.equal ? '是 ✅' : '否 ❌'}`);

  if (outPath !== undefined) {
    writeFileSync(resolve(outPath), JSON.stringify({ trace, report, order }, null, 2), 'utf8');
    console.log(`\n完整记录已写入 ${outPath}`);
  }

  if (cmd === 'check' && (!report.equal || !report.finalEqual || !order.equal)) {
    console.error('\n校验失败 ❌');
    process.exit(1);
  }
}

main();
