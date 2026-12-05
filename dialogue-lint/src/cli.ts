import { readFile } from 'fs/promises';
import { resolve } from 'path';
import { analyzeGraph } from './analyzer.js';
import { formatReport, formatState } from './report.js';
import { parsePathText, ReplayError, Replayer } from './replay.js';
import { formatLiteral } from './conditions.js';
import type { DialogueGraph } from './types.js';

async function loadGraph(filePath: string): Promise<DialogueGraph> {
  const absolute = resolve(process.cwd(), filePath);
  let raw: string;
  try {
    raw = await readFile(absolute, 'utf8');
  } catch (err) {
    throw new Error(`无法读取图文件 ${filePath}：${(err as Error).message}`);
  }
  try {
    return JSON.parse(raw) as DialogueGraph;
  } catch (err) {
    throw new Error(`图文件 ${filePath} 不是合法 JSON：${(err as Error).message}`);
  }
}

function printHelp(): void {
  console.log(`gsb2-dialogue-lint — 本地对白图校验工具

用法（先 npm run build，再用编译产物）：
  node dist-cli/src/cli.js analyze <graph.json> [--json]      全量状态分析（断链/死路/不可达台词/陷阱环/回访环）
  node dist-cli/src/cli.js replay <graph.json> --steps <路径> 逐步重放，打印每步条件与值变化
  node dist-cli/src/cli.js equiv <graph.json> --a <路径> --b <路径>
                                            校验两种同义步骤写法定位结果一致
  node dist-cli/src/cli.js help

路径步骤支持三种同义写法，可混用，逗号/空白/换行分隔：
  choice_id            裸选择 id
  node_id:choice_id    节点锚点 + 选择 id
  node_id#2            节点锚点 + 该节点第 N 个选择（1 基）

退出码：analyze 发现问题时为 1，图或参数错误时为 2。`);
}

interface ParsedArgs {
  positionals: string[];
  flags: Map<string, string | boolean>;
}

function parseArgs(argv: string[]): ParsedArgs {
  const positionals: string[] = [];
  const flags = new Map<string, string | boolean>();
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]!;
    if (token.startsWith('--')) {
      const key = token.slice(2);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) {
        flags.set(key, true);
      } else {
        flags.set(key, next);
        i += 1;
      }
    } else {
      positionals.push(token);
    }
  }
  return { positionals, flags };
}

function requireStringFlag(flags: Map<string, string | boolean>, key: string): string {
  const value = flags.get(key);
  if (typeof value !== 'string') throw new Error(`缺少必填参数 --${key}。`);
  return value;
}

async function runAnalyze(filePath: string, asJson: boolean): Promise<number> {
  const graph = await loadGraph(filePath);
  const report = analyzeGraph(graph);
  if (asJson) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    const { text, hasFindings } = formatReport(report);
    console.log(text);
    console.log('');
    console.log(hasFindings ? '结论：发现需要处理的问题。' : '结论：未发现断链、死路、不可达台词或陷阱状态组。');
    if (hasFindings) return 1;
  }
  return 0;
}

async function runReplay(filePath: string, stepsText: string): Promise<number> {
  const graph = await loadGraph(filePath);
  const replayer = new Replayer(graph);
  const steps = parsePathText(stepsText);
  const result = replayer.replay(steps);
  console.log(`重放：${graph.name}（共 ${result.steps.length} 步）`);
  for (const step of result.steps) {
    console.log('');
    console.log(`${step.index}. ${step.fromNodeId} 选「${step.choiceText}」(${step.choiceId}) → ${step.toNodeId}`);
    console.log(`   条件：${step.conditionText ? `${step.conditionText} [成立]` : '无条件，恒可用'}`);
    if (step.conditionExplanation?.clause) {
      const clause = step.conditionExplanation.clause;
      console.log(
        `   断言对照：${clause.variable} 实际=${formatLiteral(clause.actual)}，期望 ${clause.op === 'eq' ? '=' : '!='} ${formatLiteral(clause.expected)}`,
      );
    }
    if (step.effects.length === 0) {
      console.log('   值变化：无');
    } else {
      for (const change of step.effects) {
        console.log(`   值变化：${change.variable}: ${formatLiteral(change.from)} → ${formatLiteral(change.to)}`);
      }
    }
  }
  console.log('');
  console.log(`终点节点：${result.endNodeId}｜终点状态：${formatState(result.endState)}｜正常结尾：${result.isTerminal ? '是' : '否'}`);
  console.log(`定位指纹：${result.fingerprints.join(' || ')}`);
  return 0;
}

async function runEquiv(filePath: string, aText: string, bText: string): Promise<number> {
  const graph = await loadGraph(filePath);
  const replayer = new Replayer(graph);
  const a = replayer.replay(parsePathText(aText));
  const b = replayer.replay(parsePathText(bText));
  const same =
    a.fingerprints.join('\n') === b.fingerprints.join('\n') &&
    a.endNodeId === b.endNodeId &&
    a.endStateKey === b.endStateKey;
  console.log(`写法 A 指纹：${a.fingerprints.join(' || ')}`);
  console.log(`写法 B 指纹：${b.fingerprints.join(' || ')}`);
  console.log(`终点一致：${same ? '是' : '否'}（节点 ${a.endNodeId}/${b.endNodeId}，状态键 ${a.endStateKey}/${b.endStateKey}）`);
  return same ? 0 : 1;
}

async function main(): Promise<number> {
  const { positionals, flags } = parseArgs(process.argv.slice(2));
  const command = positionals[0];
  if (!command || command === 'help' || flags.get('help') === true) {
    printHelp();
    return 0;
  }
  try {
    if (command === 'analyze') {
      const file = positionals[1];
      if (!file) throw new Error('缺少图文件参数。');
      return await runAnalyze(file, flags.get('json') === true);
    }
    if (command === 'replay') {
      const file = positionals[1];
      if (!file) throw new Error('缺少图文件参数。');
      return await runReplay(file, requireStringFlag(flags, 'steps'));
    }
    if (command === 'equiv') {
      const file = positionals[1];
      if (!file) throw new Error('缺少图文件参数。');
      return await runEquiv(file, requireStringFlag(flags, 'a'), requireStringFlag(flags, 'b'));
    }
    throw new Error(`未知命令：${command}。运行 help 查看用法。`);
  } catch (err) {
    if (err instanceof ReplayError) {
      console.error(`重放失败（第 ${err.stepIndex + 1} 步）：${err.message}`);
      return 2;
    }
    console.error(`错误：${(err as Error).message}`);
    return 2;
  }
}

main().then((code) => {
  process.exitCode = code;
});
