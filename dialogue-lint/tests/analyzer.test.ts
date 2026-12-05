import { test } from 'node:test';
import assert from 'node:assert/strict';
import { analyzeGraph, type AnalysisReport } from '../src/analyzer.js';
import type { DialogueGraph } from '../src/types.js';
import { loadSample } from './samples.js';

function count(report: AnalysisReport): Record<string, number> {
  return {
    broken: report.findings.brokenLinks.length,
    deadEnds: report.findings.deadEnds.length,
    unreachable: report.findings.unreachableLines.length,
    traps: report.findings.trapGroups.length,
    loops: report.findings.revisitLoops.length,
  };
}

test('样本一：回访环存在，环内拿新值后打开的出口被标为 gated，且可到结尾', async () => {
  const report = analyzeGraph(await loadSample('revisit-exit.json'));
  assert.deepEqual(count(report), { broken: 0, deadEnds: 0, unreachable: 0, traps: 0, loops: 1 });
  const loop = report.findings.revisitLoops[0]!;
  assert.equal(loop.reachesTerminal, true);
  // say_goodbye 需要先在环内刷出 favor，入口状态下不可用 => gated。
  const gated = loop.exits.filter((e) => e.gate === 'gated').map((e) => e.choiceId);
  assert.deepEqual(gated, ['say_goodbye']);
  // force_path 无条件、进环即可离开 => always。
  assert.ok(loop.exits.some((e) => e.choiceId === 'force_path' && e.gate === 'always'));
  // 归并后的环包含同一节点在多个状态下的配置。
  assert.ok(loop.members.length >= 2);
  assert.ok(loop.members.every((m) => m.nodeId === 'tavern'));
  // 最短路径从起点经 enter 进入环（归并组的最近入口可能是环内某个更近的状态配置）。
  assert.equal(loop.entryPath.choiceIds[0], 'enter');
  assert.ok(loop.entryPath.endNodeId === 'tavern');
});

test('样本二：互斥条件形成陷阱状态组，结尾台词不可达，且不是死路误报', async () => {
  const report = analyzeGraph(await loadSample('mutex-trap.json'));
  assert.equal(report.findings.trapGroups.length, 1);
  assert.equal(report.findings.deadEnds.length, 0);
  assert.deepEqual(
    report.findings.unreachableLines.map((f) => f.nodeId),
    ['freedom'],
  );
  const trap = report.findings.trapGroups[0]!;
  // 可达的三个 archive 节点-状态配置全部困在同一组里。
  assert.equal(trap.members.length, 3);
  assert.ok(trap.members.every((m) => m.nodeId === 'archive'));
  assert.ok(trap.entryPath.steps.map((s) => s.choiceId).includes('open_door'));
});

test('样本三：同一 gate 节点两个入口状态，仅假文书入口被报死路', async () => {
  const report = analyzeGraph(await loadSample('two-entries-one-stuck.json'));
  assert.equal(report.findings.deadEnds.length, 1);
  const dead = report.findings.deadEnds[0]!;
  assert.equal(dead.nodeId, 'gate');
  assert.equal(dead.state.document, 'fake');
  assert.equal(dead.state.guard_off_duty, true);
  // 真文书入口不在死路列表中。
  assert.ok(
    !report.findings.deadEnds.some((f) => f.state.document === 'real'),
    '真文书入口不应被报死路',
  );
  assert.equal(report.findings.unreachableLines.length, 0);
  // 最短路径精确还原卡住入口。
  assert.deepEqual(dead.shortestPath.choiceIds, ['take_fake']);
});

test('样本四：断链、不可达台词与条件死路同时被发现', async () => {
  const report = analyzeGraph(await loadSample('kitchen-sink.json'));
  assert.deepEqual(report.findings.brokenLinks.map((f) => f.choiceId), ['wrong_map']);
  assert.deepEqual(report.findings.unreachableLines.map((f) => f.nodeId), ['orphan_room']);
  // 无请柬且只有铜徽章的 foyer 状态：三个选择全灭。
  const dead = report.findings.deadEnds;
  assert.ok(dead.some((f) => f.nodeId === 'foyer' && f.state.invited === false && f.state.badge === 'bronze'));
  // 断链发生在起点节点上，最短路径为零步；校验定位三元组而非选择序列。
  const broken = report.findings.brokenLinks[0]!;
  assert.equal(broken.nodeId, 'plaza');
  assert.equal(broken.choiceId, 'wrong_map');
  assert.equal(broken.target, 'demolished_wing');
  assert.deepEqual(broken.shortestPath!.choiceIds, []);
});

test('同一节点的不同状态分别计数，报告按状态区分', async () => {
  const report = analyzeGraph(await loadSample('two-entries-one-stuck.json'));
  const gateConfigs = report.reachableConfigCount;
  assert.ok(gateConfigs >= 3);
  const deadStates = report.findings.deadEnds.map((f) => f.stateKey);
  assert.equal(new Set(deadStates).size, deadStates.length);
});

test('最短路径里包含每步的条件解释与值变化', async () => {
  const report = analyzeGraph(await loadSample('revisit-exit.json'));
  const loop = report.findings.revisitLoops[0]!;
  const path = loop.entryPath;
  for (const step of path.steps) {
    assert.equal(typeof step.toNodeId, 'string');
    assert.ok(step.stateBefore);
    assert.ok(step.stateAfter);
  }
});

test('加载期校验失败时不执行状态分析并返回校验问题', async () => {
  const graph = await loadSample('kitchen-sink.json');
  graph.start = 'not-exist';
  const report = analyzeGraph(graph);
  assert.ok(report.validationIssues.some((i) => i.code === 'MISSING_START'));
  assert.equal(report.reachableConfigCount, 0);
});

test('同一节点的两组互不可达 SCC 分别是陷阱与回访环时，陷阱不会被回访环掩盖', () => {
  // 起点选 road 后 mode 被锁死：
  // - bad  路径进入 loop(mode=bad)：只有自环，永远到不了 good_end => 陷阱
  // - good 路径进入 loop(mode=good)：自环 + 可离开到 good_end => 回访环
  // 两个 SCC 都只含 loop 节点，纯按节点归并会把陷阱吞掉；归并键纳入可达结尾性后应分开。
  const graph: DialogueGraph = {
    name: 'mixed',
    start: 'fork',
    variables: [{ name: 'mode', kind: 'enum', initial: 'none', values: ['none', 'good', 'bad'] }],
    nodes: [
      {
        id: 'fork',
        line: '岔路',
        choices: [
          { id: 'good_road', text: '走好路', effects: [{ variable: 'mode', value: 'good' }], next: 'loop' },
          { id: 'bad_road', text: '走坏路', effects: [{ variable: 'mode', value: 'bad' }], next: 'loop' },
        ],
      },
      {
        id: 'loop',
        line: '原地打转',
        choices: [
          { id: 'spin', text: '再转一圈', next: 'loop' },
          {
            id: 'leave',
            text: '离开',
            when: { variable: 'mode', op: 'eq', value: 'good' },
            next: 'good_end',
          },
        ],
      },
      { id: 'good_end', line: '好结局' },
    ],
  };

  const report = analyzeGraph(graph);
  assert.equal(report.findings.trapGroups.length, 1);
  assert.equal(report.findings.revisitLoops.length, 1);
  const trap = report.findings.trapGroups[0]!;
  assert.ok(trap.members.every((m) => m.nodeId === 'loop'));
  assert.ok(trap.members.every((m) => m.state.mode === 'bad'));
  const loop = report.findings.revisitLoops[0]!;
  assert.ok(loop.members.every((m) => m.nodeId === 'loop'));
  assert.ok(loop.members.every((m) => m.state.mode === 'good'));
  // good_end 可达，bad 侧没有别的结尾，因此没有误报不可达台词。
  assert.equal(report.findings.unreachableLines.length, 0);
});
