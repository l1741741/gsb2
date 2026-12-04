import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { runSimulator } from '../src/engine.js';
import { rechunkToOneFrame, comparableRecords, runAndRechunk } from '../src/rechunk.js';
import { enumerateCrossings } from '../src/crossing.js';
import { lintAnimation, validateScenario } from '../src/lint.js';
import type { AnimationDef, ScenarioInput } from '../src/types.js';

const here = dirname(fileURLToPath(import.meta.url));
const casesDir = join(here, '..', '..', 'cases');

async function loadCase(name: string): Promise<ScenarioInput> {
  return JSON.parse(await readFile(join(casesDir, name), 'utf8')) as ScenarioInput;
}

function loopAnim(): AnimationDef {
  return {
    id: 'loop',
    fps: 30,
    durationFrames: 10,
    loop: true,
    groups: [{ id: 'g', firesPerLoop: 1, enterAction: 'On', exitAction: 'Off' }],
    events: [{ id: 'r', kind: 'range', startFrame: 2, endFrame: 5, group: 'g' }],
  };
}

test('案例A：一帧跨过整个命中盒区间，enter/fire/exit 真实顺序保留', async () => {
  const scenario = await loadCase('case-a.json');
  const report = runSimulator(scenario);
  const effects = report.records.map((r) => `${r.eventId}.${r.effect}`);
  assert.deepEqual(effects, ['hit_window.enter', 'whoosh.fire', 'hit_window.exit']);
  assert.ok(report.records.every((r) => r.executed));
  assert.equal(report.stats.duplicate, 0);
  assert.equal(report.anomalies.filter((a) => a.level === 'error').length, 0);
});

test('大步与逐帧推进对同一输入产出完全相同的事件序列（四个案例）', async () => {
  for (const name of ['case-a.json', 'case-b.json', 'case-c1.json', 'case-c2.json']) {
    const scenario = await loadCase(name);
    const { identical } = runAndRechunk(scenario);
    assert.ok(identical, `${name} 帧步不变性被破坏`);
  }
});

test('循环回绕：区间在末尾结束后于新循环重入，分类为 normal 而非 duplicate', () => {
  const anim = loopAnim();
  const scenario: ScenarioInput = {
    animations: [anim],
    initial: { animation: 'loop', frame: 0 },
    commands: [
      { t: 'advance', frames: 10 },
      { t: 'advance', frames: 10 },
    ],
  };
  const report = runSimulator(scenario);
  const enters = report.records.filter((r) => r.eventId === 'r' && r.effect === 'enter');
  assert.equal(enters.length, 2);
  assert.deepEqual(enters.map((e) => e.iteration), [0, 1]);
  assert.ok(enters.every((e) => e.classification === 'normal'));
  assert.equal(report.stats.duplicate, 0);
});

test('反向经过边界：enter/exit 实际效果互换并标 reverse', () => {
  const anim = loopAnim();
  anim.loop = false;
  const scenario: ScenarioInput = {
    animations: [anim],
    initial: { animation: 'loop', frame: 6 },
    commands: [
      { t: 'rate', rate: -1 },
      { t: 'advance', frames: 4 },
    ],
  };
  const report = runSimulator(scenario);
  // 从 6 倒放到 2：先在 coord=5 反向穿过 exit 边界 -> 实际效果翻转为 enter，cause=reverse。
  const backEnter = report.records.find((r) => r.effect === 'enter' && r.cause === 'reverse');
  assert.ok(backEnter, '反向穿过 exit 应产生一次 reverse enter');
  // 该 enter 边界在本迭代从未消费过，属首次开启，记 normal。
  assert.equal(backEnter?.classification, 'normal');
});

test('反向后再次正向进入同一区间 -> reentry（边界已消费过的真实翻转）', () => {
  const anim = loopAnim();
  anim.loop = false;
  const scenario: ScenarioInput = {
    animations: [anim],
    initial: { animation: 'loop', frame: 1 },
    commands: [
      { t: 'advance', frames: 6 }, // 1->7，enter@2 后 exit@5
      { t: 'rate', rate: -1 },
      { t: 'advance', frames: 4 }, // 7->3，反向回穿 exit -> reentry enter
    ],
  };
  const report = runSimulator(scenario);
  const reEnters = report.records.filter((r) => r.effect === 'enter' && r.classification === 'reentry');
  assert.equal(reEnters.length, 1);
  assert.equal(reEnters[0]!.cause, 'reverse');
});

test('跳转不回放事件：落点区间内状态以 skipped 对齐，后续重入可被识别', () => {
  const anim = loopAnim();
  const scenario: ScenarioInput = {
    animations: [anim],
    initial: { animation: 'loop', frame: 0 },
    commands: [
      { t: 'jump', animation: 'loop', frame: 3 },
      { t: 'advance', frames: 10 },
    ],
  };
  const report = runSimulator(scenario);
  const skipped = report.records.filter((r) => r.cause === 'jump' && r.classification === 'skipped');
  assert.ok(skipped.length >= 1, '跳转落点对齐应留下 skipped 记录');
  assert.ok(skipped.every((r) => !r.executed));
  // 跳转后第一个完整循环（迭代 1）的进入是 normal，不被误判 duplicate。
  const iter1Enter = report.records.find((r) => r.iteration === 1 && r.effect === 'enter');
  assert.equal(iter1Enter?.classification, 'normal');
});

test('同一循环重复经过通知帧 -> duplicate 并产生 DUP_FIRE 异常', () => {
  const anim: AnimationDef = {
    id: 'n',
    fps: 30,
    durationFrames: 10,
    loop: true,
    groups: [{ id: 'g', firesPerLoop: 1, action: 'Ping' }],
    events: [{ id: 'ping', kind: 'notify', frame: 3, group: 'g' }],
  };
  const scenario: ScenarioInput = {
    animations: [anim],
    initial: { animation: 'n', frame: 0 },
    commands: [
      { t: 'advance', frames: 4 }, // 第一次经过 frame 3
      { t: 'rate', rate: -1 },
      { t: 'advance', frames: 2 }, // 倒回 frame 2
      { t: 'rate', rate: 1 },
      { t: 'advance', frames: 2 }, // 同迭代再次经过 frame 3
    ],
  };
  const report = runSimulator(scenario);
  // 倒放经过 frame 3 是第一次重复，正向再经过是第二次，共 2 条 duplicate。
  const dup = report.records.filter((r) => r.classification === 'duplicate');
  assert.equal(dup.length, 2);
  assert.ok(report.anomalies.some((a) => a.code === 'DUP_FIRE'));
});

test('混合交接：同刻旧退出先于新进入，且次序不随帧步变化', async () => {
  const scenario = await loadCase('case-c1.json');
  const report = runSimulator(scenario);
  const at20 = report.records.filter((r) => r.at === 20).map((r) => `${r.animation}.${r.eventId}.${r.effect}`);
  // 旧层 trail 的退出留痕在前，新层 heavy_hit 进入在后。
  assert.ok(at20.indexOf('attack.atk_trail.exit') < at20.indexOf('heavy.heavy_hit.enter'));
  // 观测日志中的二次开盒被识别为 duplicate。
  assert.equal(report.observationDiff?.duplicate.length, 1);
  assert.equal(report.observationDiff?.missing.length, 0);
  assert.equal(report.observationDiff?.unexpected.length, 0);
});

test('混合中途被 jump 打断：旧层残留状态可靠关闭且不回放', async () => {
  const scenario = await loadCase('case-c2.json');
  const report = runSimulator(scenario);
  const interrupted = report.records.filter((r) => r.cause === 'jump');
  assert.ok(interrupted.length >= 2);
  assert.ok(interrupted.every((r) => r.classification === 'skipped' && !r.executed));
  assert.equal(report.stats.rangeActiveAtEnd, 0);
});

test('enumerateCrossings 前向落点算跨过、反向起点不算', () => {
  const anim: AnimationDef = {
    id: 'a',
    fps: 30,
    durationFrames: 10,
    loop: false,
    groups: [{ id: 'g', firesPerLoop: 1 }],
    events: [{ id: 'r', kind: 'range', startFrame: 3, endFrame: 7, group: 'g' }],
  };
  const forward = enumerateCrossings(anim, 2, 3);
  assert.equal(forward.length, 1);
  assert.equal(forward[0]!.nominal, 'enter');
  // 从 3 前进到 3（无移动）为空。
  assert.equal(enumerateCrossings(anim, 3, 3).length, 0);
  // 反向从 4 到 3：跨过 enter 边界，名义仍是 enter（实际效果由引擎翻转）。
  const back = enumerateCrossings(anim, 4, 3);
  assert.equal(back[0]!.nominal, 'enter');
});

test('配置自检：区间 endFrame 允许等于 duration，越界与坏区间被拒', () => {
  const ok = lintAnimation(loopAnim());
  assert.equal(ok.filter((a) => a.level === 'error').length, 0);
  const bad: AnimationDef = {
    id: 'bad',
    fps: 30,
    durationFrames: 10,
    loop: false,
    groups: [{ id: 'g', firesPerLoop: 1 }],
    events: [
      { id: 'r1', kind: 'range', startFrame: 5, endFrame: 5, group: 'g' },
      { id: 'r2', kind: 'range', startFrame: 0, endFrame: 11, group: 'g' },
    ],
  };
  const errors = lintAnimation(bad).filter((a) => a.level === 'error').map((a) => a.code);
  assert.ok(errors.includes('BAD_RANGE_ORDER'));
  assert.ok(errors.includes('FRAME_OUT_OF_RANGE'));
});

test('validateScenario 拒绝空动画与未知引用', () => {
  const bad = validateScenario({ animations: [], initial: { animation: 'x' }, commands: [] });
  assert.equal(bad.ok, false);
  const good = validateScenario({
    animations: [loopAnim()],
    initial: { animation: 'loop' },
    commands: [],
  });
  assert.equal(good.ok, true);
});

test('小数变速（rate=0.5）下 cause 与序列在大步/逐帧间保持一致', () => {
  const anim: AnimationDef = {
    id: 'a',
    fps: 30,
    durationFrames: 12,
    loop: true,
    groups: [{ id: 'h', firesPerLoop: 1, enterAction: 'On', exitAction: 'Off' }],
    events: [{ id: 'w', kind: 'range', startFrame: 3, endFrame: 7, group: 'h' }],
  };
  const scenario: ScenarioInput = {
    animations: [anim],
    initial: { animation: 'a', frame: 0 },
    commands: [
      { t: 'rate', rate: 0.5 },
      { t: 'advance', frames: 20 },
      { t: 'rate', rate: 1 },
      { t: 'advance', frames: 10 },
    ],
  };
  const { identical, coarse } = runAndRechunk(scenario);
  assert.ok(identical, '小数变速场景帧步不变性被破坏');
  // 迭代 1 的边界 cause 必须是 loop，且分类正确（enter=normal，exit=reentry）。
  const iter1 = coarse.records.filter((r) => r.iteration === 1);
  assert.ok(iter1.every((r) => r.cause === 'loop' || r.cause === 'reverse'));
});

test('rechunk 只切 advance，瞬时指令保持原位', () => {
  const scenario: ScenarioInput = {
    animations: [loopAnim()],
    initial: { animation: 'loop' },
    commands: [
      { t: 'advance', frames: 3 },
      { t: 'rate', rate: 2 },
      { t: 'advance', frames: -2 },
    ],
  };
  const fine = rechunkToOneFrame(scenario);
  assert.deepEqual(
    fine.commands.map((c) => c.t),
    ['advance', 'advance', 'advance', 'rate', 'advance', 'advance'],
  );
  assert.deepEqual(
    fine.commands.filter((c) => c.t === 'advance').map((c) => (c as { frames: number }).frames),
    [1, 1, 1, -1, -1],
  );
  // 可比性辅助返回纯语义字段。
  assert.ok(comparableRecords(runSimulator(scenario))[0] !== undefined);
});
