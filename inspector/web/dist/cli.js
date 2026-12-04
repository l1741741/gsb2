#!/usr/bin/env node
/**
 * 命令行入口（零依赖，Node 22 直接运行 TypeScript）：
 *   node src/cli.ts gen-sample [输出路径]   生成示例谱面 JSON（默认 samples/sample-chart.json）
 *   node src/cli.ts table                    打印预期毫秒测试表（Markdown）
 *   node src/cli.ts check <谱面.json> [--threshold N] [--format md|json] [--out 文件] [--fail-on-issues]
 *   node src/cli.ts help
 */
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildSampleChart } from './sample.js';
import { expectedTableMarkdown } from './table.js';
import { parseChartJson } from './validate.js';
import { createTimeline } from './timeline.js';
import { checkChart } from './rules.js';
import { buildReport, renderJsonReport, renderMarkdown } from './report.js';

const here = dirname(fileURLToPath(import.meta.url));
const packageRoot = resolve(here, '..');
const DEFAULT_SAMPLE_PATH = resolve(packageRoot, 'samples', 'sample-chart.json');

function printHelp()       {
  process.stdout.write(`gsb2-chart-inspector CLI

用法:
  node src/cli.ts gen-sample [path]                 生成覆盖全部场景的示例谱面 JSON
  node src/cli.ts table                             输出节拍预期毫秒测试表 (Markdown)
  node src/cli.ts check <chart.json> [选项]         校验并检查谱面
    --threshold <ms>   相邻判定阈值（默认取谱面 settings 或 80）
    --format <md|json>  报告格式（默认 md）
    --out <path>        写入文件而不是标准输出
    --fail-on-issues    存在问题时以退出码 1 结束
`);
}

                        
                     
                        
               
                        
 

function parseCheckArgs(args          )                                          {
  const file = args[0];
  if (!file) throw new Error('check 需要谱面文件路径');
  const options               = { format: 'md', failOnIssues: false };
  for (let i = 1; i < args.length; i += 1) {
    const arg = args[i]          ;
    const next = args[i + 1];
    if (arg === '--threshold') {
      const value = Number(next);
      if (!Number.isFinite(value) || value < 0) throw new Error('--threshold 需要非负数字');
      options.threshold = value;
      i += 1;
    } else if (arg === '--format') {
      if (next !== 'md' && next !== 'json') throw new Error('--format 只能是 md 或 json');
      options.format = next;
      i += 1;
    } else if (arg === '--out') {
      if (!next) throw new Error('--out 需要文件路径');
      options.out = next;
      i += 1;
    } else if (arg === '--fail-on-issues') {
      options.failOnIssues = true;
    } else {
      throw new Error(`未知参数：${arg}`);
    }
  }
  return { file, options };
}

async function main()                  {
  const [command, ...args] = process.argv.slice(2);
  if (!command || command === 'help' || command === '--help' || command === '-h') {
    printHelp();
    return 0;
  }

  if (command === 'gen-sample') {
    const outPath = args[0] ? resolve(args[0]) : DEFAULT_SAMPLE_PATH;
    await mkdir(dirname(outPath), { recursive: true });
    await writeFile(outPath, `${JSON.stringify(buildSampleChart(), null, 2)}\n`, 'utf8');
    process.stdout.write(`已生成示例谱面：${outPath}\n`);
    return 0;
  }

  if (command === 'table') {
    process.stdout.write(`${expectedTableMarkdown()}\n`);
    return 0;
  }

  if (command === 'check') {
    const { file, options } = parseCheckArgs(args);
    const text = await readFile(resolve(file), 'utf8');
    const chart = parseChartJson(text);
    const timeline = createTimeline(chart);
    const threshold = options.threshold ?? chart.settings.minJudgeGapMs;
    const result = checkChart(chart, timeline, threshold);
    const report = buildReport(chart, timeline, result);
    const output = options.format === 'json' ? renderJsonReport(report) : renderMarkdown(report);
    if (options.out) {
      await mkdir(dirname(resolve(options.out)), { recursive: true });
      await writeFile(resolve(options.out), `${output}\n`, 'utf8');
      process.stdout.write(`报告已写入：${options.out}（阈值 ${result.thresholdMs} ms，问题 ${result.summary.issueCount} 条）\n`);
    } else {
      process.stdout.write(`${output}\n`);
    }
    if (options.failOnIssues && result.issues.length > 0) return 1;
    return 0;
  }

  process.stderr.write(`未知命令：${command}\n`);
  printHelp();
  return 2;
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (error         ) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 2;
  },
);
