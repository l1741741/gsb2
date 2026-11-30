import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { parseModel } from '../src/model.js';
import { solveState } from '../src/kinematics.js';
import { seamGap } from '../src/seam.js';

const here = dirname(fileURLToPath(import.meta.url));
const load = (name) => parseModel(JSON.parse(readFileSync(join(here, '..', 'samples', name), 'utf8'))).model;

test('目标接缝在平面布局给出初始间隙，合拢后为 0', () => {
  const model = load('clean-tube.json');
  const open = seamGap(model, solveState(model, 0));
  assert.ok(open.maxGap > 3, `平面布局两端相距约 4 个单位，实际 ${open.maxGap}`);
  const closed = seamGap(model, solveState(model, 1));
  assert.ok(closed.maxGap < 1e-8);
});

test('没有目标接缝时返回 null', () => {
  const model = load('crossing-panels.json');
  assert.equal(seamGap(model, solveState(model, 0.5)), null);
});

test('接缝间隙结果随进度可重复', () => {
  const model = load('clean-tube.json');
  const a = seamGap(model, solveState(model, 0.42));
  for (const t of [0, 0.9, 1, 0.1, 0.77]) solveState(model, t);
  const b = seamGap(model, solveState(model, 0.42));
  assert.equal(a.maxGap, b.maxGap);
  assert.deepEqual(a.endpointGaps, b.endpointGaps);
});
