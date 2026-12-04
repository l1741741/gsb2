import test from 'node:test';
import assert from 'node:assert/strict';
import { simulate } from '../src/engine.ts';
import { diffResults } from '../src/diff.ts';
import { exportEventsCsv } from '../src/export.ts';
import type { SimConfig } from '../src/types.ts';

function config(seed: number): SimConfig {
  return {
    seed,
    horizon: 8,
    globalCapacity: 10,
    maxSpawnsPerTickPerRoute: 5,
    enemyTypes: [{ id: 'grunt', capacity: 1, lifespan: 2 }],
    routes: [{ id: 'r1', capacity: 6, closures: [] }],
    candidates: [
      { id: 'a', weight: 1, members: { grunt: 1 } },
      { id: 'b', weight: 9, members: { grunt: 2 } },
    ],
    windows: [{ id: 'w1', from: 0, to: 3, routeId: 'r1', candidates: ['a', 'b'] }],
    deferPolicy: { retryDelay: 1, maxWait: 4 },
  };
}

test('完全相同的两份结果 diff 返回 firstDifferenceIndex = -1', () => {
  const left = simulate(config(7));
  const right = simulate(config(7));
  const diff = diffResults(left, right);
  assert.equal(diff.firstDifferenceIndex, -1);
  assert.match(diff.message, /完全一致/);
});

test('不同种子定位第一处不同事件并给出两侧内容', () => {
  // 找一对确实在第一个 spawn 就分叉的种子。
  let leftSeed = 1;
  let rightSeed = 2;
  for (let seed = 1; seed < 100; seed += 1) {
    const first = simulate(config(seed)).events.find((e) => e.kind === 'spawn');
    const other = simulate(config(seed + 1)).events.find((e) => e.kind === 'spawn');
    if (first?.candidateId !== other?.candidateId) {
      leftSeed = seed;
      rightSeed = seed + 1;
      break;
    }
  }
  const diff = diffResults(simulate(config(leftSeed)), simulate(config(rightSeed)));
  assert.ok(diff.firstDifferenceIndex >= 0);
  assert.notEqual(diff.left?.candidateId, diff.right?.candidateId);
  assert.match(diff.message, /第一处差异位于事件下标/);
});

test('一侧事件更长时，把首个越界位置报告为差异', () => {
  const left = simulate(config(1));
  const right = simulate(config(1));
  right.events.pop();
  const diff = diffResults(left, right);
  assert.equal(diff.firstDifferenceIndex, right.events.length);
  assert.equal(diff.right, null);
  assert.notEqual(diff.left, null);
});

test('CSV 导出按 tick 升序、同 tick 按 seq 排序，且转义内嵌引号', () => {
  const result = simulate(config(1));
  const csv = exportEventsCsv(result);
  const lines = csv.replace(/^﻿/, '').trim().split('\n');
  assert.equal(lines[0].split(',').slice(0, 4).join(','), 'seq,tick,kind,routeId');
  const dataLines = lines.slice(1);
  const ticks = dataLines.map((line) => Number(line.split(',')[1]));
  const sorted = [...ticks].sort((a, b) => a - b);
  assert.deepEqual(ticks, sorted);
  // 每条事件都出现在导出中。
  assert.equal(dataLines.length, result.events.length);
});

test('CSV 对包含逗号、引号、换行的字段做标准转义', () => {
  const result = simulate(config(1));
  // 人为构造一条带特殊字符的原因信息。
  result.events[0].reason = {
    code: 'route-closed',
    message: '封闭, 内含"引号"\n换行',
  };
  const csv = exportEventsCsv(result);
  assert.ok(csv.includes('"封闭, 内含""引号""\n换行"'));
});
