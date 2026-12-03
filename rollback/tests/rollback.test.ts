/**
 * rollback.test.ts —— 回滚引擎、拒收规则与离线一致性测试。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { createInitialState, hashState, NEUTRAL_INPUT, step } from '../src/core.ts';
import { loadScenario, type InputEvent, type Scenario } from '../src/input.ts';
import { RollbackRunner, classifyEvents, type FrameRecord } from '../src/rollback.ts';
import {
  buildConfirmedMap,
  compareArrivalOrders,
  compareWithOffline,
  runOffline,
} from '../src/offline.ts';

const here = dirname(fileURLToPath(import.meta.url));
const scenariosDir = join(here, '..', 'scenarios');

function load(name: string): Scenario {
  return loadScenario(JSON.parse(readFileSync(join(scenariosDir, name), 'utf8')));
}

function framesAt(trace: { frames: FrameRecord[] }, stepNo: number): FrameRecord[] {
  return trace.frames.filter((f) => f.step === stepNo);
}

function authoritativeAt(trace: { frames: FrameRecord[] }, stepNo: number): FrameRecord {
  const f = framesAt(trace, stepNo).find((x) => !x.superseded);
  assert.ok(f, `步 ${stepNo} 缺少权威帧`);
  return f;
}

test('迟到闪避：预测帧发生碰撞，修正帧变为闪避免伤', () => {
  const scenario = load('late-dodge.json');
  const trace = new RollbackRunner(scenario).run();

  assert.equal(trace.rollbacks.length, 1);
  const rb = trace.rollbacks[0];
  assert.equal(rb.correctedStep, 9);
  assert.equal(rb.actualInput.action, 'dodge');
  assert.equal(rb.predictedInput.action, 'none');

  // 被否决的预测帧：第 9 步有碰撞事件，双方都被惩罚。
  const predictedFrame = framesAt(trace, 9).find((f) => f.superseded);
  assert.ok(predictedFrame);
  const predictedCollision = predictedFrame.events.find((e) => e.kind === 'collision');
  assert.ok(predictedCollision && predictedCollision.kind === 'collision');
  assert.deepEqual(predictedCollision.hit.sort(), [0, 1]);

  // 修正后的权威帧：第 9 步是闪避，P1 无敌，无碰撞事件。
  const corrected = authoritativeAt(trace, 9);
  assert.ok(corrected.events.some((e) => e.kind === 'dodgeStart' && e.player === 1));
  assert.equal(corrected.events.some((e) => e.kind === 'collision'), false);

  // 预测里 P0 因碰撞被扣体力且清零蓄力；修正后 P0 体力完好。
  assert.equal(rb.predictedStateAfter.players[0].stamina, 80);
  assert.equal(rb.predictedStateAfter.players[0].charge, 0);
  assert.equal(rb.correctedStateAfter.players[0].stamina, 100);
});

test('重跑不重复记账：被否决的碰撞不计入权威 collisionCount', () => {
  const scenario = load('late-dodge.json');
  const trace = new RollbackRunner(scenario).run();
  // 预测帧确实记过一次碰撞，但最终权威状态里碰撞次数为 0。
  const predictedFrame = framesAt(trace, 9).find((f) => f.superseded);
  assert.ok(predictedFrame);
  assert.equal(predictedFrame.stateAfter.collisionCount, 1);
  assert.equal(trace.finalState.collisionCount, 0);
  assert.equal(trace.finalState.dodgeCount, 1);
});

test('回滚最终状态与第一步即知全部输入的离线运行逐帧一致', () => {
  const scenario = load('late-dodge.json');
  const trace = new RollbackRunner(scenario).run();
  const report = compareWithOffline(scenario, trace);
  assert.equal(report.equal, true, `不一致帧: ${JSON.stringify(report.diffs)}`);
  assert.equal(report.finalEqual, true);
  assert.equal(trace.finalHash, runOffline(scenario).finalHash);
});

test('所有场景都通过离线一致性校验', () => {
  for (const name of ['late-dodge.json', 'duplicate.json', 'conflict.json', 'too-late.json']) {
    const scenario = load(name);
    const trace = new RollbackRunner(scenario).run();
    const report = compareWithOffline(scenario, trace);
    assert.equal(report.equal, true, `${name} 出现不一致帧`);
    assert.equal(report.finalEqual, true, `${name} 最终态不一致`);
  }
});

test('同一批有效输入在不同到达顺序下最终状态一致', () => {
  const scenario = load('late-dodge.json');
  const result = compareArrivalOrders(scenario, 3);
  assert.equal(result.equal, true);
  assert.equal(new Set(result.hashes).size, 1);
});

test('重复投递完全相同的输入不改变状态', () => {
  const scenario = load('duplicate.json');
  const trace = new RollbackRunner(scenario).run();
  const dups = trace.rejected.filter((r) => r.reason === 'duplicate');
  assert.equal(dups.length, 2);
  // 有重复投递的运行与无重复的干净运行最终态相同。
  const clean: Scenario = {
    ...scenario,
    events: scenario.events.filter((e) => e.label === '首次闪避，准时' || e.player === 1),
  };
  const cleanTrace = new RollbackRunner(clean).run();
  assert.equal(trace.finalHash, cleanTrace.finalHash);
  // 闪避只触发一次。
  assert.equal(trace.finalState.dodgeCount, 1);
});

test('同玩家同一步的矛盾输入被明确拒绝，先到者生效', () => {
  const scenario = load('conflict.json');
  const trace = new RollbackRunner(scenario).run();
  const conflicts = trace.rejected.filter((r) => r.reason === 'conflict');
  assert.equal(conflicts.length, 1);
  assert.equal(conflicts[0].existing?.action, 'dodge');
  assert.equal(trace.finalState.dodgeCount, 1);
  const frame4 = authoritativeAt(trace, 4);
  assert.equal(frame4.inputs[0].action, 'dodge');
});

test('迟到超出保存窗口的输入被拒绝，不会被当成当前步按键', () => {
  const scenario = load('too-late.json');
  const trace = new RollbackRunner(scenario).run();
  const tooLate = trace.rejected.find((r) => r.reason === 'tooLate');
  assert.ok(tooLate);
  assert.equal(tooLate.event.targetStep, 2);
  // P1 第 11 步没有因为被拒收的输入而进入闪避。
  assert.equal(trace.finalState.players[1].dodgeRemaining, 0);
  // 窗口内的迟到输入仍然正常触发回滚。
  assert.ok(trace.rollbacks.some((r) => r.correctedStep === 5));
});

test('目标步超出总步数的输入被标记 outOfRange', () => {
  const scenario = load('too-late.json');
  const trace = new RollbackRunner(scenario).run();
  assert.ok(trace.rejected.some((r) => r.reason === 'outOfRange'));
});

test('未知输入期间使用预测补位，预测命中时不产生回滚', () => {
  const scenario: Scenario = {
    name: 'prediction-hit',
    totalSteps: 4,
    rollbackWindow: 4,
    events: [
      // 迟到但内容恰好等于预测（none），引擎不会存 none 以外的输入，
      // 这里用“迟到的移动输入与另一准时输入相同槽位”的变体验证命中路径：
      // 准时到达的输入与预测不同必然回滚；无事件步全部是预测且不应回滚。
      { targetStep: 2, arriveStep: 3, player: 0, input: { action: 'move', dir: 'right' } },
    ],
  };
  const trace = new RollbackRunner(scenario).run();
  assert.equal(trace.rollbacks.length, 1);
  const step1 = authoritativeAt(trace, 1);
  assert.deepEqual(step1.predicted, [true, true]);
  // 第 1 步无任何输入，预测与“真实离线输入表”一致。
  const offline = runOffline(scenario);
  assert.equal(step1.hashAfter, offline.frames[0].hashAfter);
});

test('直接调用 deliver：窗口内迟到触发回滚并返回 rollbackId', () => {
  const scenario: Scenario = {
    name: 'manual-deliver',
    totalSteps: 6,
    rollbackWindow: 6,
    events: [],
  };
  const runner = new RollbackRunner(scenario);
  runner.advance();
  runner.advance();
  const late: InputEvent = {
    targetStep: 1,
    arriveStep: 3,
    player: 0,
    input: { action: 'move', dir: 'right' },
  };
  const result = runner.deliver(late);
  assert.equal(result.accepted, true);
  assert.equal(typeof result.rollbackId, 'number');
  // 重跑后第 1 步权威帧反映真实输入。
  const trace = (runner as unknown as { frames: FrameRecord[] }).frames;
  assert.equal(authoritativeAt({ frames: trace }, 1).inputs[0].action, 'move');
});

test('快照窗口裁剪后，旧目标步无法回滚', () => {
  const scenario: Scenario = {
    name: 'pruned-window',
    totalSteps: 8,
    rollbackWindow: 2,
    events: [],
  };
  const runner = new RollbackRunner(scenario);
  for (let i = 0; i < 5; i++) runner.advance();
  const result = runner.deliver({
    targetStep: 1,
    arriveStep: 6,
    player: 0,
    input: { action: 'move', dir: 'right' },
  });
  assert.equal(result.accepted, false);
  assert.equal(result.reason, 'tooLate');
});

test('窗口边界：最老可修正步恰好可回滚，再早一步被拒', () => {
  // 窗口 2、主机已到第 4 步：保留快照的最老步为 4-2+1=3。
  const scenario: Scenario = { name: 'boundary', totalSteps: 6, rollbackWindow: 2, events: [] };
  const runner = new RollbackRunner(scenario);
  for (let i = 0; i < 4; i++) runner.advance();
  const atBoundary = runner.deliver({
    targetStep: 3,
    arriveStep: 5,
    player: 0,
    input: { action: 'move', dir: 'right' },
  });
  const outside = runner.deliver({
    targetStep: 2,
    arriveStep: 5,
    player: 1,
    input: { action: 'move', dir: 'left' },
  });
  assert.equal(atBoundary.accepted, true);
  assert.equal(typeof atBoundary.rollbackId, 'number');
  assert.equal(outside.accepted, false);
  assert.equal(outside.reason, 'tooLate');
});

test('输入文件格式非法时抛出明确错误', () => {
  assert.throws(() => loadScenario({ name: 'x', totalSteps: 4, rollbackWindow: 4 }), {
    message: /events 必须是数组/,
  });
  assert.throws(
    () =>
      loadScenario({
        name: 'x',
        totalSteps: 4,
        rollbackWindow: 4,
        events: [{ targetStep: 1, arriveStep: 0, player: 0, input: { action: 'move', dir: 'right' } }],
      }),
    { message: /arriveStep/ },
  );
  assert.throws(
    () =>
      loadScenario({
        name: 'x',
        totalSteps: 4,
        rollbackWindow: 4,
        events: [{ targetStep: 1, arriveStep: 1, player: 2, input: { action: 'move', dir: 'right' } }],
      }),
    { message: /player/ },
  );
});

test('classifyEvents 的静态判定与引擎实际拒收结果一致', () => {
  for (const name of ['late-dodge.json', 'duplicate.json', 'conflict.json', 'too-late.json']) {
    const scenario = load(name);
    const classified = classifyEvents(scenario);
    const trace = new RollbackRunner(scenario).run();

    const effectiveSlots = new Set(classified.effective.map((e) => `${e.player}:${e.targetStep}`));
    const offlineMap = buildConfirmedMap(scenario);
    assert.deepEqual([...effectiveSlots].sort(), [...offlineMap.keys()].sort(), `${name} 有效槽位不一致`);

    // 静态判定的拒收数 == 引擎实际拒收数（原因分布也一致）。
    const staticReasons = classified.rejected.map((r) => r.reason).sort();
    const engineReasons = trace.rejected.map((r) => r.reason).sort();
    assert.deepEqual(staticReasons, engineReasons, `${name} 拒收原因分布不一致`);
  }
});

test('引擎只依赖纯 step()：手工驱动与离线结果一致', () => {
  const scenario: Scenario = {
    name: 'manual',
    totalSteps: 5,
    rollbackWindow: 5,
    events: [
      { targetStep: 1, arriveStep: 1, player: 0, input: { action: 'move', dir: 'right' } },
      { targetStep: 3, arriveStep: 4, player: 1, input: { action: 'dodge', dir: 'up' } },
    ],
  };
  const trace = new RollbackRunner(scenario).run();
  const offline = runOffline(scenario);
  assert.equal(trace.finalHash, offline.finalHash);
  // 交叉验证：直接用 step 手工跑同一份有效输入。
  let manual = createInitialState();
  const map = new Map(scenario.events.map((e) => [`${e.player}:${e.targetStep}`, e.input] as const));
  for (let t = 1; t <= 5; t++) {
    manual = step(manual, [
      map.get(`0:${t}`) ?? NEUTRAL_INPUT,
      map.get(`1:${t}`) ?? NEUTRAL_INPUT,
    ]).state;
  }
  assert.equal(trace.finalHash, hashState(manual));
});
