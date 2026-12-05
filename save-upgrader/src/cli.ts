#!/usr/bin/env node
/**
 * save-upgrade —— 离线存档升版工具 CLI
 *
 * 用法：
 *   node src/cli.ts preview [--json] [--stack-slots N] <存档文件或目录...>
 *   node src/cli.ts export  --out <目录> [--json] [--strict] [--stack-slots N] <存档...>
 *
 * preview 只计算并打印每份存档的升版报告，绝不写任何文件；
 * export  确认导出：干净档写 <out>/saves/*.v3.json，所有档写 <out>/reports/*.report.json，
 *         待核对档不写 saves/，坏档只进报告；批次内单档失败互不影响。
 */
import { runBatch } from './batch.ts';
import { formatBatchText, formatReportText } from './format.ts';
import type { FileResult } from './types.ts';

interface CliFlags {
  command: 'preview' | 'export' | 'help';
  paths: string[];
  out?: string;
  json: boolean;
  strict: boolean;
  stackSlots?: number;
}

function printHelp(): void {
  console.log(`
gsb2 存档升版工具（离线，零依赖，Node >= 22.6 直接运行 TypeScript）

用法：
  save-upgrade preview [--json] [--stack-slots N] <存档 JSON 文件或目录>...
      预览每份存档的升版结果与缺口明细；不写任何文件、不改输入。

  save-upgrade export --out <输出目录> [--json] [--strict] [--stack-slots N] <存档...>
      确认导出：
        <out>/saves/<名>.v3.json    仅写入升版成功 / 已是最新且审计通过的存档
        <out>/reports/<名>.report.json  每份存档（含坏档、待核对档）的完整报告
        <out>/summary.json          批次汇总
      待人工核对的存档不会出现在 saves/ 中，避免写出引用失效却标成功的档。

通用选项：
  --json              以 JSON 输出报告（preview 输出报告数组；export 输出批次汇总）
  --stack-slots N     覆盖 v1→v2 背包总堆位（默认取映射表 backpack.stackSlots=4）
  --strict            批次中存在坏档或待核对档时，进程以退出码 3 结束
  -h, --help          查看本帮助

示例：
  node src/cli.ts preview samples/fixtures
  node src/cli.ts preview samples/fixtures/scenario-merge-overflow/save-v1.json
  node src/cli.ts export samples/fixtures --out out/run-1
  npm run verify:samples
`);
}

function parseArgs(argv: string[]): CliFlags {
  const flags: CliFlags = { command: 'help', paths: [], json: false, strict: false };
  const rest = [...argv];
  const first = rest.shift();
  if (first === 'preview' || first === 'export') {
    flags.command = first;
  } else if (first === '-h' || first === '--help' || first === undefined) {
    return flags;
  } else {
    // 允许把路径直接作为第一个参数，默认按 preview 处理。
    flags.command = 'preview';
    flags.paths.push(first);
  }

  while (rest.length > 0) {
    const arg = rest.shift()!;
    if (arg === '--json') flags.json = true;
    else if (arg === '--strict') flags.strict = true;
    else if (arg === '-h' || arg === '--help') flags.command = 'help';
    else if (arg === '--out') {
      flags.out = rest.shift();
      if (!flags.out) throw new Error('--out 需要一个目录参数');
    } else if (arg === '--stack-slots') {
      const v = Number(rest.shift());
      if (!Number.isInteger(v) || v <= 0) throw new Error('--stack-slots 需要正整数');
      flags.stackSlots = v;
    } else if (arg.startsWith('--out=')) flags.out = arg.slice('--out='.length);
    else if (arg.startsWith('--stack-slots=')) {
      const v = Number(arg.slice('--stack-slots='.length));
      if (!Number.isInteger(v) || v <= 0) throw new Error('--stack-slots 需要正整数');
      flags.stackSlots = v;
    } else if (arg.startsWith('-')) {
      throw new Error(`未知选项：${arg}`);
    } else {
      flags.paths.push(arg);
    }
  }
  return flags;
}

function previewJson(results: FileResult[]): string {
  return JSON.stringify(
    results.map((r) => ({ input: r.inputPath, name: r.displayName, report: r.report })),
    null,
    2,
  );
}

async function main(): Promise<number> {
  let flags: CliFlags;
  try {
    flags = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`参数错误：${(err as Error).message}\n运行 node src/cli.ts --help 查看用法。`);
    return 2;
  }

  if (flags.command === 'help') {
    printHelp();
    return 0;
  }
  if (flags.paths.length === 0) {
    console.error('请至少提供一个存档文件或目录。运行 node src/cli.ts --help 查看用法。');
    return 2;
  }
  if (flags.command === 'export' && !flags.out) {
    console.error('export 必须通过 --out <目录> 指定导出位置；只想看结果请用 preview。');
    return 2;
  }

  const outcome = await runBatch(flags.paths, {
    confirm: flags.command === 'export',
    outDir: flags.out,
    stackSlots: flags.stackSlots,
  });

  if (flags.json) {
    if (flags.command === 'preview') console.log(previewJson(outcome.results));
    else console.log(JSON.stringify({ summary: outcome.summary, files: outcome.results.map((r) => ({
      input: r.inputPath, name: r.displayName, base: r.baseName,
      status: r.report.status, reportPath: r.reportPath, savePath: r.savePath ?? null,
    })) }, null, 2));
  } else {
    for (const r of outcome.results) console.log(formatReportText(r));
    console.log(formatBatchText(outcome, flags.command));
  }

  if (flags.strict && (outcome.summary.invalid > 0 || outcome.summary.reviewRequired > 0)) {
    return 3;
  }
  return 0;
}

main()
  .then((code) => process.exit(code))
  .catch((err) => {
    console.error(`批次执行失败：${err instanceof Error ? err.stack ?? err.message : String(err)}`);
    process.exit(1);
  });
