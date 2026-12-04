#!/usr/bin/env node
/**
 * 命令行入口：读取动画 + 播放指令 JSON，产出机器可读的事件序列报告。
 *
 * 用法：
 *   node dist/cli.js --input cases/case-a.json
 *   node dist/cli.js -i scenario.json --out report.json
 *   node dist/cli.js -i scenario.json --format text
 *   node dist/cli.js -i scenario.json --check-chunk   附带帧步不变性校验
 *
 * 退出码：0 正常（允许有 warning）；1 输入/配置存在 error 级问题；2 用法或文件错误。
 */
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { runSimulator } from './engine.js';
import { runAndRechunk } from './rechunk.js';
import { validateScenario } from './lint.js';
import type { Report, ScenarioInput } from './types.js';

interface CliOptions {
  input?: string;
  out?: string;
  format: 'json' | 'text';
  checkChunk: boolean;
}

function fail(message: string, code: 1 | 2 = 2): never {
  process.stderr.write(message);
  process.exit(code);
}

function parseArgs(argv: string[]): CliOptions {
  const opts: CliOptions = { format: 'json', checkChunk: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === '--input' || arg === '-i') opts.input = argv[++i];
    else if (arg === '--out' || arg === '-o') opts.out = argv[++i];
    else if (arg === '--format' || arg === '-f') opts.format = argv[++i] as CliOptions['format'];
    else if (arg === '--check-chunk') opts.checkChunk = true;
    else if (arg === '--help' || arg === '-h') {
      process.stdout.write(HELP);
      process.exit(0);
    } else {
      fail(`未知参数: ${arg}\n${HELP}`);
    }
  }
  if (!opts.input) fail(`缺少 --input\n${HELP}`);
  if (opts.format !== 'json' && opts.format !== 'text') fail('--format 只支持 json | text\n');
  return opts;
}

const HELP = `动画事件校验工具

  -i, --input <file>     场景 JSON（动画配置 + 播放指令，必填）
  -o, --out <file>       报告输出路径；省略时写到 stdout
  -f, --format <fmt>     json（默认，机器可读）| text（人读表格）
      --check-chunk      额外把 advance 重切成 1 帧小步，校验事件序列不变
  -h, --help             显示帮助
`;

function fmtTime(frame: number, fps: number): string {
  return `${frame.toFixed(2).padStart(7)}f (${(frame / fps).toFixed(3)}s)`;
}

/** 报告当前的主时钟帧：取事件记录与状态快照中的最大值。 */
function lastMasterFrame(report: Report): number {
  let max = 0;
  for (const r of report.records) max = Math.max(max, r.at);
  for (const s of report.activeTimeline) max = Math.max(max, s.at);
  return max;
}

function renderText(report: Report): string {
  const lines: string[] = [];
  lines.push('=== 动画事件校验报告（确定性回放）===');
  lines.push(`动画: ${report.scenario.animations.map((a) => `${a.id}(${a.durationFrames}f@${a.fps}fps, loop=${a.loop})`).join(', ')}`);
  lines.push(`指令数: ${report.scenario.commandCount}`);
  lines.push('');

  if (report.lint.length > 0) {
    lines.push('-- 配置自检 --');
    for (const a of report.lint) lines.push(`  [${a.level.toUpperCase()}] ${a.code}: ${a.message}`);
    lines.push('');
  }

  lines.push('-- 事件序列（相同输入下浏览器时间轴使用同一份数据）--');
  const header = `  ${'seq'.padStart(4)}  ${'主时钟'.padStart(16)}  ${'效果'.padEnd(6)}  ${'事件'.padEnd(14)}  ${'原因'.padEnd(8)}  ${'分类'.padEnd(9)}  执行  归属  动作/备注`;
  lines.push(header);
  for (const r of report.records) {
    const note = [r.action ? `action=${r.action}` : '', r.note ?? ''].filter(Boolean).join('; ');
    lines.push(
      `  ${String(r.seq).padStart(4)}  ${fmtTime(r.at, report.masterFps).padStart(16)}  ${r.effect.padEnd(6)}  ${r.eventId.padEnd(14)}  ${r.cause.padEnd(8)}  ${r.classification.padEnd(9)}  ${r.executed ? '✓' : '·'}    ${r.owner ?? '-'}    ${note}`,
    );
  }
  lines.push('');

  const open = report.activeTimeline.filter((s) => s.at === lastMasterFrame(report));
  if (open.length > 0) {
    lines.push('-- 结束时仍活跃的持续状态（未可靠关闭会在这里暴露）--');
    for (const s of open) lines.push(`  ${s.eventId} (group=${s.group}, anim=${s.animation}, since seq=${s.enteredSeq})`);
    lines.push('');
  }

  const runtime = report.anomalies.filter((a) => !report.lint.includes(a));
  if (runtime.length > 0) {
    lines.push('-- 回放异常 --');
    for (const a of runtime) lines.push(`  [${a.level.toUpperCase()}] ${a.code}: ${a.message}`);
    lines.push('');
  }

  if (report.observationDiff) {
    const d = report.observationDiff;
    lines.push('-- 引擎观测日志对齐 --');
    lines.push(`  匹配 ${d.matched}；重复 ${d.duplicate.length}；漏发 ${d.missing.length}；对不上 ${d.unexpected.length}`);
    for (const dup of d.duplicate) lines.push(`  [DUPLICATE] ${dup.eventId}.${dup.effect} @${dup.at} 与参考 seq=${dup.refSeq} 重复`);
    for (const m of d.missing) lines.push(`  [MISSING]  ${m.eventId}.${m.effect} 应在 ${m.at}f 触发`);
    for (const u of d.unexpected) lines.push(`  [UNEXPECTED] ${u.eventId}.${u.effect} @${u.at}: ${u.reason}`);
    lines.push('');
  }

  lines.push(
    `-- 统计 --  执行 ${report.stats.executed} / 跳过 ${report.stats.skipped} / 重入 ${report.stats.reentry} / 重复 ${report.stats.duplicate} / 结束仍开启 ${report.stats.rangeActiveAtEnd}`,
  );
  return lines.join('\n');
}

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2));
  let raw: string;
  try {
    raw = await readFile(resolve(opts.input!), 'utf8');
  } catch (err) {
    fail(`无法读取输入文件 ${opts.input}: ${(err as Error).message}\n`);
  }
  let scenario: ScenarioInput;
  try {
    scenario = JSON.parse(raw) as ScenarioInput;
  } catch (err) {
    fail(`输入 JSON 解析失败: ${(err as Error).message}\n`);
  }

  const validation = validateScenario(scenario);
  if (!validation.ok) {
    const report = runSimulator(scenario);
    await emit(opts, report);
    process.exit(1);
  }

  let report = runSimulator(scenario);
  if (opts.checkChunk) {
    const { identical, fine } = runAndRechunk(scenario);
    if (!identical) {
      process.stderr.write('帧步不变性校验失败：1 帧小步序列与原指令序列不一致，请检查报告\n');
      report = fine;
      await emit(opts, report);
      process.exit(1);
    }
    process.stderr.write('帧步不变性校验通过：大步推进与逐帧推进的事件序列完全一致\n');
  }
  await emit(opts, report);
  process.exit(report.anomalies.some((a) => a.level === 'error') ? 1 : 0);
}

async function emit(opts: CliOptions, report: Report): Promise<void> {
  const body = opts.format === 'json' ? `${JSON.stringify(report, null, 2)}\n` : `${renderText(report)}\n`;
  if (opts.out) {
    await mkdir(dirname(resolve(opts.out)), { recursive: true });
    await writeFile(resolve(opts.out), body, 'utf8');
    process.stderr.write(`报告已写入 ${opts.out}\n`);
  } else {
    process.stdout.write(body);
  }
}

main().catch((err: Error) => {
  process.stderr.write(`运行失败: ${err.stack ?? err.message}\n`);
  process.exit(2);
});
