import test from 'node:test';
import assert from 'node:assert/strict';
import { buildSampleChart, EXPECTED_THRESHOLD_CASES, EXPECTED_UNISONS } from '../src/sample.ts';
import { validateChart } from '../src/validate.ts';
import { createTimeline } from '../src/timeline.ts';
import { checkChart } from '../src/rules.ts';

function checkSample(thresholdMs: number) {
  const chart = validateChart(buildSampleChart());
  const timeline = createTimeline(chart);
  return { chart, timeline, result: checkChart(chart, timeline, thresholdMs) };
}

test('示例谱面在三个阈值档位下的问题集合与测试表预期完全一致', () => {
  for (const expected of EXPECTED_THRESHOLD_CASES) {
    const { result } = checkSample(expected.thresholdMs);
    assert.equal(result.summary.issueCount, expected.expectedCount,
      `阈值 ${expected.thresholdMs}：问题数应为 ${expected.expectedCount}，实际 ${result.summary.issueCount}：${result.issues.map((i) => i.id).join(', ')}`);
    assert.deepEqual(
      result.issues.map((issue) => issue.id).sort(),
      [...expected.expectedIssueIds].sort(),
      `阈值 ${expected.thresholdMs} 的问题 id 集合`,
    );
    assert.equal(result.thresholdMs, expected.thresholdMs);
  }
});

test('间隔规则给出规则依据的实际时间差，且严格小于才判（Δ === 阈值通过）', () => {
  const { result } = checkSample(80);
  const gapC = result.issues.find((issue) => issue.id === 'judge-gap:lane-C:n10|n11');
  const gapD = result.issues.find((issue) => issue.id === 'judge-gap:lane-D:n13|n14');
  assert.ok(gapC, '应检出 C 轨 n10/n11');
  assert.ok(gapD, '应检出 D 轨 n13/n14');
  assert.equal(gapC?.evidence.actualDeltaMs, 60);
  assert.equal(gapD?.evidence.actualDeltaMs, 75);
  assert.equal(gapC?.evidence.thresholdMs, 80);
  assert.match(gapC?.evidence.basis ?? '', /60.*<.*80/);
  assert.deepEqual(gapC?.noteIds, ['n10', 'n11']);
  assert.deepEqual(gapD?.noteIds, ['n13', 'n14']);

  // 阈值等于实际差值时边界通过
  const at60 = checkSample(60).result;
  assert.equal(at60.issues.some((i) => i.id === 'judge-gap:lane-C:n10|n11'), false);
  const at75 = checkSample(75).result;
  assert.equal(at75.issues.some((i) => i.id === 'judge-gap:lane-D:n13|n14'), false);
  // 阈值比实际差值大 1ms 即判（60 < 61）；阈值等于差值时上面已验证通过
  const at61 = checkSample(61).result;
  assert.ok(at61.issues.some((i) => i.id === 'judge-gap:lane-C:n10|n11'));
  assert.ok(!checkSample(59).result.issues.some((i) => i.id === 'judge-gap:lane-C:n10|n11'));
});

test('同轨长按重叠与夹点的证据包含格数、时间差和全部音符编号', () => {
  const { result } = checkSample(80);
  const overlap = result.issues.find((i) => i.kind === 'hold-overlap');
  assert.ok(overlap);
  assert.deepEqual(overlap.noteIds, ['n05', 'n06']);
  assert.equal(overlap.evidence.values['重叠格数'], 4);
  assert.equal(overlap.evidence.actualDeltaMs, 240); // n06 头 720 - n05 头 480
  assert.equal(overlap.region?.startMs, 720);
  assert.equal(overlap.region?.endMs, 960);

  const inside = result.issues.find((i) => i.kind === 'tap-in-hold');
  assert.ok(inside);
  assert.deepEqual(inside.noteIds, ['n06', 'n07']);
  assert.equal(inside.evidence.actualDeltaMs, 360); // n07@1080 - n06 头@720
  assert.match(inside.detail, /n07/);
});

test('端点恰好接触的两根长按不判重叠（同一套严格边界规则）', () => {
  const { result } = checkSample(80);
  // n15 [72,80) 与 n16 [80,88) 在 tick80 接触
  assert.equal(result.issues.some((i) => i.kind === 'hold-overlap' && i.noteIds.includes('n15')), false);
  assert.equal(result.issues.some((i) => i.kind === 'hold-overlap' && i.noteIds.includes('n16')), false);
});

test('跨轨道合法齐奏保留，报告数据能看到实际涉及的音符编号', () => {
  const { chart, result } = checkSample(80);
  assert.equal(result.unisons.length, EXPECTED_UNISONS.length);
  for (const expected of EXPECTED_UNISONS) {
    const group = result.unisons.find((u) => u.tick === expected.tick);
    assert.ok(group, `应有 tick=${expected.tick} 的齐奏组`);
    assert.equal(group?.timeMs, expected.timeMs);
    assert.deepEqual([...(group?.noteIds ?? [])].sort(), [...expected.noteIds].sort());
    assert.ok((group?.tracks.length ?? 0) >= 2);
  }
  // 所有问题都只涉及同一轨道的音符对（跨轨齐奏本身绝不产生问题）
  const trackOf = new Map(chart.notes.map((note) => [note.id, note.trackId]));
  for (const issue of result.issues) {
    const tracks = new Set(issue.noteIds.map((id) => trackOf.get(id)));
    assert.equal(tracks.size, 1, `问题 ${issue.id} 不应跨轨道`);
    assert.equal(issue.trackId, [...tracks][0]);
  }
  // 具体齐奏编号可在结果中逐组核对（含 tick8 的 n05+n10）
  assert.deepEqual(
    result.unisons.map((u) => u.noteIds.map((id) => id).sort()),
    EXPECTED_UNISONS.map((u) => [...u.noteIds].sort()),
  );
});

test('停拍相关观察项：跨停拍长按与同拍点变速+停拍约定都被记录', () => {
  const { result } = checkSample(80);
  const crosses = result.observations.find((o) => o.kind === 'hold-crosses-stop' && o.noteIds.includes('n08'));
  assert.ok(crosses, '应记录 n08 跨过停拍');
  assert.equal(crosses?.values['停拍_ms'], 500);
  // head 2320（tick40）→ tail 3820（tick56）= 1500ms，内含 500ms 停拍
  assert.equal(crosses?.values['长按总毫秒'], 1500);

  const coincidence = result.observations.find((o) => o.kind === 'marker-tempo-stop-coincidence');
  assert.ok(coincidence);
  assert.match(coincidence.message, /入口侧/);
  assert.equal(coincidence.values['入口_ms'], 2720);
  assert.equal(coincidence.values['出口_ms'], 3220);
});

test('合成小谱面：同轨同刻双判定 Δ=0 必判；不同轨道同刻不判', () => {
  const chart = validateChart({
    divisions: 4,
    initialBpm: 120, // 每格 125ms
    tracks: [
      { id: 'A', name: 'A' },
      { id: 'B', name: 'B' },
    ],
    notes: [
      { id: 'a1', trackId: 'A', type: 'tap', tick: 0 },
      { id: 'a2', trackId: 'A', type: 'tap', tick: 0 }, // 同轨同刻
      { id: 'b1', trackId: 'B', type: 'tap', tick: 0 }, // 跨轨齐奏
      { id: 'a3', trackId: 'A', type: 'tap', tick: 1 }, // 与 a1/a2 差 125ms
    ],
  });
  const timeline = createTimeline(chart);
  const result = checkChart(chart, timeline, 80);
  const zeroGap = result.issues.find((i) => i.id === 'judge-gap:A:a1|a2');
  assert.ok(zeroGap);
  assert.equal(zeroGap.evidence.actualDeltaMs, 0);
  // a1(0) 与 a3(125) 间隔 125 >= 80 不判
  assert.equal(result.issues.some((i) => i.id === 'judge-gap:A:a1|a3' || i.id === 'judge-gap:A:a2|a3'), false);
  assert.equal(result.unisons.length, 1);
  assert.deepEqual(result.unisons[0]?.noteIds.sort(), ['a1', 'a2', 'b1']);
});

test('合成边界谱面：夹点落在长按端点不判夹点；重叠在端点接触不判', () => {
  const chart = validateChart({
    divisions: 4,
    initialBpm: 120,
    tracks: [{ id: 'A', name: 'A' }],
    notes: [
      { id: 'h1', trackId: 'A', type: 'hold', tick: 0, endTick: 4 }, // [0,4)
      { id: 't-end', trackId: 'A', type: 'tap', tick: 4 },          // 恰在 h1 尾格
      { id: 'h2', trackId: 'A', type: 'hold', tick: 4, endTick: 8 },// 与 h1 端点接触
      { id: 't-head', trackId: 'A', type: 'tap', tick: 0 },        // 恰在 h1 头格（同刻，间隔规则 Δ0 覆盖）
    ],
  });
  const timeline = createTimeline(chart);
  const result = checkChart(chart, timeline, 1000); // 高阈值让 Δ0 也暴露
  assert.equal(result.issues.some((i) => i.kind === 'tap-in-hold'), false);
  assert.equal(result.issues.some((i) => i.kind === 'hold-overlap'), false);
  // 头格同刻的 h1 头(h1 是 hold，其头事件 tick0) 与 t-head@0 → Δ0 被间隔规则捕获
  assert.ok(result.issues.some((i) => i.kind === 'judge-gap' && i.noteIds.includes('t-head')));
});
