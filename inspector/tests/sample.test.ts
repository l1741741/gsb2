import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { buildSampleChart, EXPECTED_TIME_TABLE, EXPECTED_THRESHOLD_CASES } from '../src/sample.ts';
import { parseChartJson, validateChart } from '../src/validate.ts';
import { createTimeline } from '../src/timeline.ts';
import { checkChart } from '../src/rules.ts';

const here = dirname(fileURLToPath(import.meta.url));
const sampleJsonPath = resolve(here, '..', 'samples', 'sample-chart.json');

test('内置示例谱面通过完整校验且覆盖题面要求的四类场景', () => {
  const chart = validateChart(buildSampleChart());
  assert.ok(chart.tempoChanges.length >= 2, '包含速度突变');
  assert.ok(chart.stops.length === 1, '包含可选停拍');
  assert.ok(chart.tempoChanges.some((c) => c.tick === chart.stops[0]?.tick), '同一拍点存在变速+停拍');

  const timeline = createTimeline(chart);
  const result = checkChart(chart, timeline, 80);

  assert.ok(result.issues.some((i) => i.kind === 'hold-overlap'), '同轨长按重叠冲突');
  assert.ok(result.issues.some((i) => i.kind === 'tap-in-hold'), '长按夹同轨点按冲突');
  assert.ok(result.issues.some((i) => i.kind === 'judge-gap'), '同轨密集判定');
  assert.ok(result.observations.some((o) => o.kind === 'hold-crosses-stop'), '长按跨过停拍');
  assert.ok(result.unisons.length >= 2, '保留多组跨轨合法齐奏');

  // 每个测试表行的关联音符都真实存在
  const ids = new Set(chart.notes.map((n) => n.id));
  for (const row of EXPECTED_TIME_TABLE) {
    for (const id of row.noteIds ?? []) assert.ok(ids.has(id), `测试表引用的音符 ${id} 存在`);
  }
  for (const tc of EXPECTED_THRESHOLD_CASES) {
    for (const id of tc.expectedIssueIds) {
      const [, , pairPart] = id.split(':');
      for (const noteId of pairPart.split('|')) assert.ok(ids.has(noteId), `阈值用例 ${id} 引用音符 ${noteId}`);
    }
  }
});

test('仓库中生成的 samples/sample-chart.json 与生成器输出一致（可自行重新生成）', async () => {
  const onDisk = JSON.parse(await readFile(sampleJsonPath, 'utf8'));
  const fromGenerator = buildSampleChart();
  assert.deepEqual(onDisk, fromGenerator);
  // 磁盘文件也能被载入器直接接受
  const chart = parseChartJson(await readFile(sampleJsonPath, 'utf8'));
  assert.equal(chart.title, fromGenerator.title);
  assert.equal(chart.notes.length, fromGenerator.notes.length);
});

test('校验器拒绝非法谱面并给出中文问题', () => {
  assert.throws(() => validateChart(null), /根节点/);
  assert.throws(
    () =>
      validateChart({
        divisions: 0,
        initialBpm: -1,
        tracks: [],
        notes: [{ id: 'x', trackId: 'nope', type: 'weird', tick: -3 }],
      }),
    /divisions/,
  );
  assert.throws(() => parseChartJson('{ not json'), /JSON 语法错误/);
});
