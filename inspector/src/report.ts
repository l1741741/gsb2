import type { NormalizedChart } from './types.ts';
import type { Timeline } from './timeline.ts';
import { formatClock, formatMs } from './timeline.ts';
import type { CheckResult, Issue } from './rules.ts';

export const TOOL_NAME = 'gsb2-chart-inspector';
export const TOOL_VERSION = '1.0.0';

export interface ReportOptions {
  /** 导出时使用的阈值（必须与 CheckResult.thresholdMs 一致；不一致时以 result 为准并标注）。 */
  thresholdMs?: number;
  /** 导出时间 ISO 字符串；测试 / CLI 可省略以保持确定性。 */
  exportedAt?: string;
}

export interface ReportData {
  tool: string;
  toolVersion: string;
  exportedAt?: string;
  chart: {
    title: string;
    divisions: number;
    initialBpm: number;
    endTick: number;
    durationMs: number;
    trackCount: number;
    noteCount: number;
    stops: Array<{ tick: number; durationMs: number; entryTimeMs: number; exitTimeMs: number }>;
    tempoChanges: Array<{ tick: number; bpm: number }>;
  };
  thresholdMs: number;
  boundaryConventions: string[];
  summary: CheckResult['summary'];
  issues: Issue[];
  unisons: CheckResult['unisons'];
  observations: CheckResult['observations'];
}

export const BOUNDARY_CONVENTIONS: string[] = [
  '坐标：一拍 = divisions 个整数格，音符 / 拍点位置均为整数 tick；时间换算以同一份 Timeline 为准。',
  '变速：tempoChanges 锚点 tick 是新旧速度边界，新 BPM 从该 tick 起的推进段生效（半开区间）。',
  '停拍侧别：停拍锚点 tick 上的音符触发在停拍入口侧（停拍开始瞬间）；停拍 durationMs 内播放器时间继续前进，谱面位置锁定在该 tick，出口后恢复推进。',
  '长按重叠：按半开区间 [headTick, endTick) 严格比较；端点恰好相接（前一根尾格 === 后一根头格）不判重叠。',
  '长按夹点：点按 tick 严格位于 (headTick, endTick) 内才判定；落在端点不判夹点。',
  '相邻判定间隔：同轨相邻音符触发时刻之差 Δ 严格小于阈值才判问题；Δ === 阈值 按边界通过。',
  '跨轨道同一时刻的音符属于合法齐奏，不判问题，仅在「合法齐奏」一节列出全部涉及编号。',
];

export function buildReport(chart: NormalizedChart, timeline: Timeline, result: CheckResult, options: ReportOptions = {}): ReportData {
  return {
    tool: TOOL_NAME,
    toolVersion: TOOL_VERSION,
    ...(options.exportedAt ? { exportedAt: options.exportedAt } : {}),
    chart: {
      title: chart.title,
      divisions: chart.divisions,
      initialBpm: chart.initialBpm,
      endTick: chart.endTick,
      durationMs: Math.round(timeline.durationMs * 1000) / 1000,
      trackCount: chart.tracks.length,
      noteCount: chart.notes.length,
      stops: timeline.stopBands.map((band) => ({
        tick: band.tick,
        durationMs: band.durationMs,
        entryTimeMs: Math.round(band.entryTimeMs * 1000) / 1000,
        exitTimeMs: Math.round(band.exitTimeMs * 1000) / 1000,
      })),
      tempoChanges: chart.tempoChanges.map((change) => ({ ...change })),
    },
    thresholdMs: result.thresholdMs,
    boundaryConventions: BOUNDARY_CONVENTIONS,
    summary: result.summary,
    issues: result.issues,
    unisons: result.unisons,
    observations: result.observations,
  };
}

function issueRow(issue: Issue, index: number): string {
  const delta = issue.evidence.actualDeltaMs === undefined
    ? '—'
    : `${issue.evidence.actualDeltaMs.toFixed(3)} ms`;
  const location = `tick ${issue.anchorTick} / ${formatMs(issue.anchorTimeMs)}（${formatClock(issue.anchorTimeMs)}）`;
  return [
    `| ${index + 1} | ${issue.kindLabel} | ${issue.trackName} | ${issue.noteIds.join('、')} | ${location} | ${delta} | ${issue.evidence.basis} |`,
  ].join('');
}

export function renderMarkdown(report: ReportData): string {
  const lines: string[] = [];
  lines.push(`# 谱面检查报告 · ${report.chart.title}`);
  lines.push('');
  lines.push(`- 工具：${report.tool} v${report.toolVersion}（本地作者检查，不上传谱面）`);
  if (report.exportedAt) lines.push(`- 导出时间：${report.exportedAt}`);
  lines.push(`- 检查阈值：**相邻判定间隔 < ${report.thresholdMs} ms**（Δ 等于阈值为边界通过）`);
  lines.push(`- 谱面规模：${report.chart.trackCount} 条轨道 / ${report.chart.noteCount} 个音符 / ${report.chart.divisions} 格每拍`);
  lines.push(`- 播放器总时长：${formatMs(report.chart.durationMs)}（${formatClock(report.chart.durationMs)}），谱面末格 tick=${report.chart.endTick}`);
  if (report.chart.tempoChanges.length > 0) {
    lines.push(`- 速度变化：${report.chart.tempoChanges.map((c) => `tick ${c.tick} → ${c.bpm} BPM`).join('；')}（起始 ${report.chart.initialBpm} BPM）`);
  } else {
    lines.push(`- 速度：恒定 ${report.chart.initialBpm} BPM`);
  }
  if (report.chart.stops.length > 0) {
    lines.push(
      `- 停拍：${report.chart.stops.map((s) => `tick ${s.tick} 停 ${s.durationMs} ms（入口 ${s.entryTimeMs} ms / 出口 ${s.exitTimeMs} ms，入口侧触发）`).join('；')}`,
    );
  }
  lines.push('');

  lines.push('## 边界与时间约定');
  lines.push('');
  for (const convention of report.boundaryConventions) lines.push(`- ${convention}`);
  lines.push('');

  lines.push('## 结果摘要');
  lines.push('');
  lines.push(`- 问题合计：**${report.summary.issueCount}**（长按重叠 ${report.summary.byKind['hold-overlap']}、夹点 ${report.summary.byKind['tap-in-hold']}、间隔过近 ${report.summary.byKind['judge-gap']}）`);
  lines.push(`- 合法齐奏组：${report.summary.unisonCount}（跨轨道，已保留）`);
  lines.push(`- 停拍相关观察项：${report.summary.observationCount}`);
  lines.push('');

  lines.push(`## 问题明细（阈值 ${report.thresholdMs} ms）`);
  lines.push('');
  if (report.issues.length === 0) {
    lines.push('当前阈值下没有发现问题。');
  } else {
    lines.push('| # | 规则 | 轨道 | 涉及音符编号 | 定位（格 / 时间） | 规则依据实际差 | 判定依据 |');
    lines.push('| --- | --- | --- | --- | --- | --- | --- |');
    report.issues.forEach((issue, index) => lines.push(issueRow(issue, index)));
  }
  lines.push('');

  lines.push('## 合法齐奏（跨轨道，保留）');
  lines.push('');
  if (report.unisons.length === 0) {
    lines.push('无。');
  } else {
    lines.push('| 组 | tick | 播放器时间 | 涉及音符编号（轨道） |');
    lines.push('| --- | --- | --- | --- |');
    for (const group of report.unisons) {
      const detail = group.tracks
        .map((track, i) => `${group.noteIds[i] ?? '?'}@${track.trackName}`)
        .join('、');
      lines.push(`| ${group.id} | ${group.tick} | ${formatMs(group.timeMs)}（${formatClock(group.timeMs)}） | ${group.noteIds.join('、')}（${detail}） |`);
    }
  }
  lines.push('');

  lines.push('## 停拍 / 变速观察项');
  lines.push('');
  if (report.observations.length === 0) {
    lines.push('无。');
  } else {
    for (const observation of report.observations) {
      lines.push(`- **${observation.kindLabel}**（${observation.noteIds.join('、') || '—'}，tick ${observation.tick} / ${formatMs(observation.timeMs)}）：${observation.message}`);
    }
  }
  lines.push('');

  lines.push('---');
  lines.push('本报告由本地工具生成，仅用于作者内部检查；阈值调整后请重新导出以保持对应。');
  lines.push('');
  return lines.join('\n');
}

export function renderJsonReport(report: ReportData): string {
  return JSON.stringify(report, null, 2);
}

/** 安全的文件名片段。 */
export function reportFileName(chartTitle: string, thresholdMs: number, ext: 'md' | 'json'): string {
  const slug = chartTitle
    .normalize('NFKD')
    .replace(/[^\p{L}\p{N}._-]+/gu, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40) || 'chart';
  return `chart-report-${slug}-gap${thresholdMs}ms.${ext}`;
}
