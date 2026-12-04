import { runSimulator } from './engine.js';
import type { Command, Report, ScenarioInput } from './types.js';

/**
 * 把指令流中的每条 advance 重切成 1 帧的小步（负数切成 -1）。
 * 跳转 / 调速 / 切换等瞬时指令保持原位。用于验证：
 * 同一份输入无论帧步大小，参考事件序列必须完全一致。
 */
export function rechunkToOneFrame(input: ScenarioInput): ScenarioInput {
  const commands: Command[] = [];
  for (const cmd of input.commands) {
    if (cmd.t !== 'advance') {
      commands.push(cmd);
      continue;
    }
    let remaining = cmd.frames;
    const step = remaining >= 0 ? 1 : -1;
    while (Math.abs(remaining) > 1e-12) {
      if (Math.abs(remaining) <= 1) {
        commands.push({ t: 'advance', frames: remaining, ...(cmd.layer ? { layer: cmd.layer } : {}) });
        break;
      }
      commands.push({ t: 'advance', frames: step, ...(cmd.layer ? { layer: cmd.layer } : {}) });
      remaining -= step;
    }
  }
  return { ...input, commands };
}

/** 去掉主时钟序号等展示字段，只留事件语义，供两份报告深度比较。 */
export function comparableRecords(report: Report): Array<Record<string, unknown>> {
  return report.records.map((r) => ({
    at: r.at,
    animation: r.animation,
    eventId: r.eventId,
    effect: r.effect,
    cause: r.cause,
    classification: r.classification,
    executed: r.executed,
    owner: r.owner,
    iteration: r.iteration,
    coord: r.coord,
  }));
}

export function runAndRechunk(input: ScenarioInput): { coarse: Report; fine: Report; identical: boolean } {
  const coarse = runSimulator(input);
  const fine = runSimulator(rechunkToOneFrame(input));
  const identical = JSON.stringify(comparableRecords(coarse)) === JSON.stringify(comparableRecords(fine));
  return { coarse, fine, identical };
}
