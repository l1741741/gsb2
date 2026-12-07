import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildTrack } from '../src/track.js';
import { envelopeAt, sampleBlend, sampleWeights } from '../src/weights.js';
import type { LipSegmentInput, PoseTable } from '../src/types.js';

const table: PoseTable = {
  neutral: 'NEU',
  poses: {
    NEU: { viseme: 'NEU', label: 'n', openness: 0.05, rounded: 0, width: 0.2 },
    A: { viseme: 'A', label: 'a', openness: 1, rounded: 0, width: 0.7 },
    M: { viseme: 'M', label: 'm', openness: 0, rounded: 0.3, width: 0.3, closed: true },
    X: { viseme: 'X', label: 'x', openness: 0.4, rounded: 0.4, width: 0.4 },
  },
};

const opts = { transitionMs: 80, minClosureMs: 120 };

function seg(id: string, viseme: string | null, startMs: number, endMs: number, accent = false): LipSegmentInput {
  return { id, viseme, startMs, endMs, accent };
}

test('包络：平台为 1，过渡带平滑，过渡外为 0', () => {
  assert.equal(envelopeAt(100, 100, 200, 80), 1);
  assert.equal(envelopeAt(150, 100, 200, 80), 1);
  assert.equal(envelopeAt(20, 100, 200, 80), 0);
  assert.equal(envelopeAt(280, 100, 200, 80), 0);
  const entering = envelopeAt(60, 100, 200, 80);
  assert.ok(entering > 0 && entering < 1);
  // smoothstep 中点
  assert.ok(Math.abs(envelopeAt(60, 100, 200, 80) - 0.5) < 1e-12);
});

test('缺标签与未知标签都回退中性，并在报告中分别标出', () => {
  const { track, report } = buildTrack(
    'hero',
    [seg('a', 'A', 0, 100), seg('b', null, 100, 200), seg('c', 'ZZ', 200, 300)],
    table,
    opts,
  );
  assert.deepEqual(track.missingLabelIds, ['b']);
  assert.deepEqual(track.unknownLabelIds, ['c']);
  assert.equal(track.segments[1]!.viseme, 'NEU');
  assert.equal(track.segments[1]!.neutralFallback, true);
  assert.equal(track.segments[2]!.viseme, 'NEU');
  assert.equal(track.segments[2]!.unknownLabel, true);
  assert.equal(report.missingLabel[0]!.segmentId, 'b');
  assert.equal(report.unknownLabel[0]!.viseme, 'ZZ');
});

test('停顿处回退中性，且任意时刻权重合计为 1', () => {
  const { track } = buildTrack(
    'hero',
    [seg('a', 'A', 0, 100), seg('m', 'M', 400, 500)],
    table,
    opts,
  );
  const pause = sampleWeights(track, 250);
  assert.equal(pause.NEU, 1);
  for (const t of [0, 50, 150, 250, 360, 450, 600]) {
    const w = sampleWeights(track, t);
    const sum = Object.values(w).reduce((acc, v) => acc + v, 0);
    assert.ok(Math.abs(sum - 1) < 1e-9, `t=${t} 权重合计 ${sum}`);
  }
});

test('短闭唇重音扩展出 minClosureMs 合唇窗，并压过相邻强开口包络', () => {
  const segments = [
    seg('m', 'M', 100, 160, true), // 60ms < 120ms
    seg('a', 'A', 180, 300),
  ];
  const { track } = buildTrack('hero', segments, table, opts);
  assert.equal(track.closureWindows.length, 1);
  const win = track.closureWindows[0]!;
  assert.equal(win.extended, true);
  assert.equal(win.endMs - win.startMs, 120);
  assert.equal(win.centerMs, 130);
  // 60ms 片段两侧各扩 30ms：窗为 70–190
  assert.equal(win.startMs, 70);
  assert.equal(win.endMs, 190);

  // 窗中心 M 全闭
  const atCenter = sampleWeights(track, 130);
  assert.equal(atCenter.M, 1);
  assert.equal(atCenter.A, 0);

  // t=185 时 A 已进入平台（包络=1），但锁窗内必须仍是 M=1：强开口也要让闭合唇
  const nearOpen = sampleWeights(track, 185);
  assert.equal(nearOpen.M, 1);
  assert.equal(nearOpen.A, 0);

  // 窗口右缘 190 仍全闭；191 出窗后恢复 M/A 交叉混合
  assert.equal(sampleWeights(track, 190).M, 1);
  const outside = sampleWeights(track, 191);
  assert.ok((outside.M ?? 0) < 1 && (outside.A ?? 0) > 0);

  const blend = sampleBlend(track, 130);
  assert.equal(blend.closureLocked, true);
  assert.equal(blend.openness, 0);
});

test('连续极短片段在过渡区内交叠并形成交叉渐变', () => {
  const segments = [
    seg('e1', 'X', 0, 40),
    seg('e2', 'A', 40, 85),
    seg('e3', 'X', 85, 125),
  ];
  const { track, report } = buildTrack('hero', segments, table, opts);
  assert.ok(report.overlaps.length >= 2);
  const w = sampleWeights(track, 42);
  assert.ok((w.X ?? 0) > 0 && (w.A ?? 0) > 0);
  assert.ok(Math.abs(Object.values(w).reduce((a, b) => a + b, 0) - 1) < 1e-9);
});

test('非法输入被拒绝：空角色、反向区间、中性表缺失', () => {
  assert.throws(() => buildTrack('', [seg('a', 'A', 0, 100)], table, opts));
  assert.throws(() => buildTrack('hero', [seg('a', 'A', 200, 100)], table, opts));
  assert.throws(() =>
    buildTrack(
      'hero',
      [seg('a', 'A', 0, 100)],
      { neutral: 'NOPE', poses: table.poses },
      opts,
    ),
  );
});
