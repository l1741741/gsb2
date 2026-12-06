/**
 * 把分析报告与回放记录渲染成终端可读的中文表格。
 */
import type { ActionRecord, AnalysisReport } from '../src/types.ts';

function header(title: string): string {
  const bar = '═'.repeat(48);
  return `\n╔${bar}╗\n║ ${title}\n╚${bar}╝`;
}

export function formatReport(name: string, report: AnalysisReport): string {
  const lines: string[] = [header(`静态分析：${name}`)];

  if (report.schemaErrors.length > 0) {
    lines.push('✗ 结构错误：');
    report.schemaErrors.forEach((e) => lines.push(`   - ${e}`));
  }

  if (report.conflicts.length === 0) {
    lines.push('✓ 未发现需要消歧的动作冲突');
  } else {
    lines.push(`✗ 歧义冲突 ${report.conflicts.length} 组：`);
    for (const c of report.conflicts) {
      lines.push(
        `   [${c.relation}] ${c.actions.join(' vs ')}（绑定 ${c.bindings.join(' / ')}）`,
      );
      lines.push(`     共享输入：${c.sharedUnits.join(', ')}`);
      lines.push(`     可达状态栈：${c.reachableStacks.map((s) => s.join('>')).join(' | ')}`);
      const w = c.witness;
      lines.push(`     复现条件：栈=[${w.stack.join('>')}]`);
      if (w.buttons.length > 0) lines.push(`       按住按键：${w.buttons.join(' + ')}`);
      for (const a of w.axes) {
        lines.push(
          `       轴 ${a.axis}${a.direction === 1 ? '+' : '-'}：激活区间 ${a.activeRange}` +
            `，迟滞区 ${a.hysteresisRange}（启用 ${a.activateThreshold}/松开 ${a.releaseThreshold}）`,
        );
      }
    }
  }

  if (report.unreachable.length === 0) {
    lines.push('✓ 所有绑定在可达状态中都能触发');
  } else {
    lines.push(`✗ 不可触发绑定 ${report.unreachable.length} 条：`);
    for (const u of report.unreachable) {
      lines.push(`   [${u.reason}] ${u.bindingId}（动作 ${u.action}）`);
      lines.push(`     ${u.detail}`);
      for (const o of u.observable) lines.push(`     可观察：${o}`);
    }
  }
  return lines.join('\n');
}

export function formatRecords(name: string, scenario: string, records: ActionRecord[]): string {
  const lines: string[] = [header(`回放：${name} / ${scenario}`)];
  if (records.length === 0) {
    lines.push('（无动作记录）');
    return lines.join('\n');
  }
  lines.push('  t(ms)  设备  动作');
  for (const r of records) {
    const label = r.kind === 'trigger' ? `触发 ${r.action} ← ${r.bindingId}` : `释放 ${r.action}`;
    lines.push(
      `${String(r.t).padStart(6)}  #${r.device}    ${r.kind === 'trigger' ? '▲' : '▽'} ${label}`,
    );
  }
  return lines.join('\n');
}
