import { formatLiteral } from './conditions.js';
import type { AnalysisReport, PathStep, ShortestPath } from './analyzer.js';
import type { Literal, State } from './types.js';

function indent(text: string, prefix: string): string {
  return text
    .split('\n')
    .map((line) => prefix + line)
    .join('\n');
}

export function formatState(state: State): string {
  return Object.keys(state)
    .sort()
    .map((name) => `${name}=${formatLiteral(state[name] as Literal)}`)
    .join(', ');
}

export function formatPath(path: ShortestPath | undefined): string {
  if (!path) return '（不可达，无路径）';
  if (path.steps.length === 0) return '（起点即此状态，无需选择）';
  const lines = path.steps.map((step: PathStep, i) => {
    const condition = step.conditionText ? `  [条件 ${step.conditionText} 成立]` : '  [无条件]';
    const changes =
      step.effects.length > 0
        ? `  值变化: ${step.effects.map((c) => `${c.variable}: ${formatLiteral(c.from)} → ${formatLiteral(c.to)}`).join('；')}`
        : '  值变化: 无';
    return `${String(i + 1).padStart(2, ' ')}. ${step.fromNodeId} 选「${step.choiceText}」(${step.choiceId}) → ${step.toNodeId}\n${indent(condition + '\n' + changes, '    ')}`;
  });
  lines.push(`    终点状态: ${formatState(path.endState)}`);
  return lines.join('\n');
}

/** 生成中文文本报告；返回是否存在问题（CLI 退出码使用）。 */
export function formatReport(report: AnalysisReport): { text: string; hasFindings: boolean } {
  const out: string[] = [];
  out.push(`对白图：${report.graphName}`);
  out.push(
    `起点：${report.startNodeId}｜理论状态组合：${report.stateSpaceSize}｜可达配置：${report.reachableConfigCount}｜可达节点：${report.reachableNodeCount}/${report.totalNodeCount}｜可达结尾配置：${report.terminalConfigCount}`,
  );

  if (report.validationIssues.length > 0) {
    out.push('');
    out.push('加载校验失败，未执行状态分析：');
    for (const issue of report.validationIssues) out.push(`  - [${issue.code}] ${issue.message}`);
    return { text: out.join('\n'), hasFindings: true };
  }

  const f = report.findings;
  out.push('');
  out.push('── 1. 断链（选择指向不存在的节点）──');
  if (f.brokenLinks.length === 0) out.push('  无');
  for (const finding of f.brokenLinks) {
    out.push(`  ! 节点 ${finding.nodeId} 的选择 ${finding.choiceId} → 缺失节点 ${finding.target}`);
    out.push(indent(formatPath(finding.shortestPath), '    '));
  }

  out.push('');
  out.push('── 2. 无可用选择（非结尾节点被条件全部挡住）──');
  if (f.deadEnds.length === 0) out.push('  无');
  for (const finding of f.deadEnds) {
    out.push(`  ! 节点 ${finding.nodeId} 在状态 [${formatState(finding.state)}] 下卡死`);
    for (const blocked of finding.blockedChoices) {
      out.push(`      被挡选择 ${blocked.choiceId}：${blocked.conditionText}`);
    }
    out.push(indent('最短重走路径：\n' + formatPath(finding.shortestPath), '    '));
  }

  out.push('');
  out.push('── 3. 永远读不到的台词 ──');
  if (f.unreachableLines.length === 0) out.push('  无');
  for (const finding of f.unreachableLines) {
    out.push(`  ! 节点 ${finding.nodeId}：「${finding.line}」`);
  }

  out.push('');
  out.push('── 4. 陷阱状态组（可一直打转且无可达正常结尾）──');
  if (f.trapGroups.length === 0) out.push('  无');
  for (const trap of f.trapGroups) {
    out.push(`  ! 陷阱状态组，含 ${trap.members.length} 个节点-状态配置，内部选择 ${trap.internalChoiceCount} 条，无可达正常结尾`);
    for (const member of trap.members) {
      out.push(`      · ${member.nodeId} @ [${formatState(member.state)}]`);
    }
    out.push(indent('进入陷阱的最短路径：\n' + formatPath(trap.entryPath), '    '));
  }

  out.push('');
  out.push('── 5. 回访环（允许存在；标注出口及开启条件）──');
  if (f.revisitLoops.length === 0) out.push('  无');
  for (const loop of f.revisitLoops) {
    out.push(`  · 回访环，含 ${loop.members.length} 个配置，可达结尾：${loop.reachesTerminal ? '是' : '否'}`);    for (const member of loop.members) {
      out.push(`      · ${member.nodeId} @ [${formatState(member.state)}]`);
    }
    for (const exit of loop.exits) {
      const gateText =
        exit.gate === 'gated' ? '进环后状态变化才打开' : '进环即可用';
      const cond = exit.conditionText ? `（条件：${exit.conditionText}）` : '（无条件）';
      out.push(`      出口 ${exit.choiceId}: ${exit.fromNodeId} → ${exit.toNodeId} ${cond} [${gateText}]`);
    }
    out.push(indent('进入环的最短路径：\n' + formatPath(loop.entryPath), '    '));
  }

  const hasFindings =
    f.brokenLinks.length + f.deadEnds.length + f.unreachableLines.length + f.trapGroups.length > 0;
  return { text: out.join('\n'), hasFindings };
}
