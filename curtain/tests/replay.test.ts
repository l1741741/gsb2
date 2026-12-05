import test from 'node:test';
import assert from 'node:assert/strict';
import { ReplayPlayer } from '../src/replay.ts';
import {
  SCENARIOS,
  buildBreakBoundaryScenario,
  buildObstacleScenario,
  buildReleaseScenario,
  buildUnstableScenario,
} from '../src/scenarios.ts';

interface Fingerprint {
  step: number;
  time: number;
  positions: string;
  events: string;
  broken: string;
  released: string;
}

function fingerprint(player: ReplayPlayer): Fingerprint {
  const state = player.state();
  return {
    step: state.step,
    time: Number(state.time.toFixed(10)),
    positions: JSON.stringify(state.positions.map((point) => [Number(point.x.toFixed(9)), Number(point.y.toFixed(9))])),
    events: JSON.stringify(state.events),
    broken: JSON.stringify(state.brokenLinks),
    released: JSON.stringify(state.releasedPins),
  };
}

test('普通播放与卡顿后一次性补进同一时间，状态完全相同', () => {
  const built = buildObstacleScenario();
  const target = 1.7;

  const smooth = new ReplayPlayer(built.spec, structuredClone(built.script));
  const steps = Math.round(target / built.spec.solver.fixedDt);
  for (let index = 0; index < steps; index += 1) smooth.stepOnce();

  const stalled = new ReplayPlayer(built.spec, structuredClone(built.script));
  // 模拟前面所有帧都没跑，到 1.7s 一次性补进。
  stalled.advance(target);

  assert.deepEqual(fingerprint(stalled), fingerprint(smooth));
});

test('不同播放帧率（不同大小的推进块）在相同时刻收敛到同一状态', () => {
  const built = buildObstacleScenario();
  const target = 2.3;
  const chunkSizes = [1, 7, 31, 128, 1000];
  const fingerprints = chunkSizes.map((chunk) => {
    const player = new ReplayPlayer(built.spec, structuredClone(built.script));
    let simulated = 0;
    while (simulated < target - 1e-12 && !player.hasFailed) {
      simulated = Math.min(target, simulated + chunk * built.spec.solver.fixedDt);
      player.advance(simulated);
    }
    assert.equal(player.hasFailed, false);
    return fingerprint(player);
  });
  for (const entry of fingerprints.slice(1)) {
    assert.deepEqual(entry, fingerprints[0]);
  }
});

test('seek 跳转（含拖回断裂前）与从头推进结果一致，断裂只发生一次', () => {
  const built = buildBreakBoundaryScenario();
  const duration = built.script.duration;

  const direct = new ReplayPlayer(built.spec, structuredClone(built.script));
  direct.advance(duration);
  const directPrint = fingerprint(direct);
  assert.equal(direct.state().events.length, 1);

  const jumping = new ReplayPlayer(built.spec, structuredClone(built.script));
  jumping.advance(0.6);
  jumping.seek(0.05); // 拖回断裂发生之前
  jumping.advance(0.9);
  jumping.seek(1.4); // 再次越过断裂时刻
  jumping.advance(duration);
  assert.deepEqual(fingerprint(jumping), directPrint);
  assert.equal(jumping.state().events.length, 1);
  assert.equal(jumping.state().events[0]!.linkId, 'chain-0');
});

test('逐步推进与整段推进等价', () => {
  const built = buildReleaseScenario();
  const target = 2.1;

  const stepped = new ReplayPlayer(built.spec, structuredClone(built.script));
  while (stepped.time < target - 1e-12) stepped.stepOnce();

  const whole = new ReplayPlayer(built.spec, structuredClone(built.script));
  whole.advance(target);

  assert.deepEqual(fingerprint(stepped), fingerprint(whole));
  assert.deepEqual(whole.state().releasedPins, [built.spec.pins[1]!.nodeId]);
});

test('运行中记录的输入在 seek 重建后被精确重放', () => {
  const built = buildObstacleScenario();
  const player = new ReplayPlayer(built.spec, structuredClone(built.script));
  player.advance(0.8);
  const hanger = built.spec.hangers[0];
  assert.ok(hanger);
  player.recordInput({ type: 'moveHanger', time: 0, hangerId: hanger.id, pos: { x: 300, y: 70 } });
  player.advance(1.6);
  const before = fingerprint(player);

  player.seek(1.6);
  assert.deepEqual(fingerprint(player), before);
  assert.ok(player.script.events.some((event) => event.type === 'moveHanger'));
});

test('断裂边界：breakAfter 差一个固定步时不断，到点才断', () => {
  const dt = 1 / 240;
  const built = buildBreakBoundaryScenario();
  const firstLink = built.spec.links[0];
  assert.ok(firstLink);
  const breakAfter = firstLink.breakAfter as number;

  const justBefore = new ReplayPlayer(built.spec, structuredClone(built.script));
  justBefore.advance(breakAfter + 5 * dt);
  // 场景在约 0.1s 开始过载；到达 breakAfter 当步断裂，前一步无事件。
  const breakStep = justBefore.state().events[0]?.step;
  assert.ok(typeof breakStep === 'number');
  const stepNumber = breakStep as number;
  justBefore.seek((stepNumber - 1) * dt);
  assert.equal(justBefore.state().events.length, 0);
  assert.ok(justBefore.state().intactLinks.includes('chain-0'));

  justBefore.advance(stepNumber * dt);
  assert.equal(justBefore.state().events.length, 1);
});

test('无法稳定求解的场景：播放器停在失败状态并暴露时刻与障碍', () => {
  const built = buildUnstableScenario();
  const player = new ReplayPlayer(built.spec, structuredClone(built.script));
  player.advance(built.script.duration);
  const failure = player.state().failure;
  assert.ok(failure);
  assert.equal(failure.obstacleId, 'crate');
  assert.ok(failure.time > 0);
  assert.ok(['swept-tunneling', 'deep-sweep-penetration', 'deep-penetration'].includes(failure.reason));

  // 失败后继续推进不会改动状态，也不会抛出。
  const frozen = fingerprint(player);
  player.advance(built.script.duration);
  assert.deepEqual(fingerprint(player), frozen);

  // seek 可清除失败并重新复现同一个错误。
  player.seek(0);
  assert.equal(player.hasFailed, false);
  player.advance(built.script.duration);
  assert.ok(player.hasFailed);
  const failureAgain = player.state().failure;
  assert.ok(failureAgain);
  assert.equal(failureAgain.obstacleId, 'crate');
});

test('四套固定回放都可由场景定义完整重建', () => {
  assert.equal(SCENARIOS.length, 4);
  for (const definition of SCENARIOS) {
    const first = definition.build();
    const second = definition.build();
    assert.deepEqual(JSON.parse(JSON.stringify(first.spec)), JSON.parse(JSON.stringify(second.spec)));
    assert.deepEqual(JSON.parse(JSON.stringify(first.script)), JSON.parse(JSON.stringify(second.script)));
    const player = new ReplayPlayer(second.spec, structuredClone(second.script));
    player.advance(second.script.duration);
    assert.ok(player.state().positions.every((point) => Number.isFinite(point.x) && Number.isFinite(point.y)));
  }
});

test('StabilityError 是结构化错误，包含步序号与可读信息', () => {
  const built = buildUnstableScenario();
  const player = new ReplayPlayer(built.spec, structuredClone(built.script));
  player.advance(built.script.duration);
  assert.ok(player.state().failure!.message.includes('crate'));
  assert.equal(typeof player.state().failure!.step, 'number');
});
