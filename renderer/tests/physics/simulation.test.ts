import test from 'node:test';
import assert from 'node:assert/strict';
import {
  chooseLanding,
  closeBoards,
  createTracks,
  fastCartEdge,
  PlatformTrack,
  resolveStepInput,
  riseMeetsJump,
  runScenario,
  solveLanding,
  solvePassUp,
  type Scenario,
} from '../../src/physics/index.ts';

const baseConfig = { fixedStep: 1 / 60, gravity: 900, moveSpeed: 100, jumpSpeed: 300 };

function scenario(overrides: Partial<Scenario> & Pick<Scenario, 'platforms' | 'commands'>): Scenario {
  return {
    id: 'test',
    title: 'test',
    description: 'test',
    body: { x: 0, y: 0, width: 20, height: 20 },
    config: baseConfig,
    totalSteps: 120,
    ...overrides,
  };
}

function eventsOf(sim: ReturnType<typeof runScenario>, type: string) {
  return sim.events.filter((event) => event.type === type);
}

test('platform tracks expose stable ids, spans, and piecewise motion samples', () => {
  const track = new PlatformTrack({
    id: 'lift',
    x: 10,
    y: 100,
    width: 120,
    height: 10,
    motion: [
      { duration: 0.5, toX: 10, toY: 80 },
      { duration: 1.0, toX: 40, toY: 120 },
    ],
  });

  assert.equal(track.id, 'lift');
  assert.equal(track.width, 120);
  assert.deepEqual(track.segmentStartTimes, [0, 0.5]);

  const start = track.poseAt(0);
  assert.equal(start.x, 10);
  assert.equal(start.y, 100);
  assert.equal(start.segmentIndex, 0);

  const middle = track.poseAt(0.25);
  assert.equal(middle.y, 90);
  assert.equal(middle.vy, -40);

  const boundary = track.poseAt(0.5);
  assert.equal(boundary.y, 80);
  // Segment boundaries belong to the segment that starts there.
  assert.equal(boundary.segmentIndex, 1);
  assert.equal(boundary.vx, 30);

  const second = track.poseAt(1.0);
  assert.equal(second.segmentIndex, 1);
  assert.equal(second.y, 100);
  assert.ok(Math.abs(second.x - 25) < 1e-9);

  const held = track.poseAt(5);
  assert.equal(held.y, 120);
  assert.equal(held.segmentIndex, null);
});

test('platform validation rejects duplicate ids and non-positive motion durations', () => {
  assert.throws(() => createTracks([
    { id: 'a', x: 0, y: 0, width: 10, height: 10 },
    { id: 'a', x: 0, y: 0, width: 10, height: 10 },
  ]), /duplicate platform id/);
  assert.throws(() => createTracks([
    { id: 'a', x: 0, y: 0, width: 10, height: 10, motion: [{ duration: 0, toX: 0, toY: 0 }] },
  ]), /duration must be positive/);
});

test('a falling body lands on a static one-way platform with an exact contact time', () => {
  const platform = new PlatformTrack({ id: 'board', x: 0, y: 200, width: 200, height: 10 });
  const t0 = 0;
  const t1 = 1 / 60;
  const body = {
    width: 20,
    height: 20,
    leftAt: () => 10,
    bottomAt: (time: number) => 199.5 + 900 * time + 0.5 * 900 * time * time,
  };
  const landing = solveLanding(platform, body, t0, t1);
  assert.ok(landing);
  assert.equal(landing.platformId, 'board');
  assert.ok(landing.time > t0 && landing.time < t1);
});

test('a body rising through a platform is reported as pass-up and never lands', () => {
  const platform = new PlatformTrack({ id: 'board', x: 0, y: 200, width: 200, height: 10 });
  const body = {
    width: 20,
    height: 20,
    leftAt: () => 10,
    bottomAt: (time: number) => 201 - 600 * time,
  };
  assert.equal(solveLanding(platform, body, 0, 1 / 60), null);
  const passUp = solvePassUp(platform, body, 0, 1 / 60);
  assert.ok(passUp);
  assert.equal(passUp.platformId, 'board');
});

test('a rising platform catches a descending body inside the same step', () => {
  const platform = new PlatformTrack({
    id: 'lift', x: 0, y: 200, width: 200, height: 10,
    motion: [{ duration: 1, toX: 0, toY: 150 }],
  });
  const t0 = 0.5;
  const t1 = 0.5 + 1 / 60;
  // Body bottom starts slightly above the lift top (175) and falls onto it.
  const body = {
    width: 20,
    height: 20,
    leftAt: () => 10,
    bottomAt: (time: number) => 173 + 240 * (time - t0) + 0.5 * 900 * (time - t0) ** 2,
  };
  const landing = solveLanding(platform, body, t0, t1);
  assert.ok(landing);
  assert.equal(landing.platformId, 'lift');
  assert.ok(landing.time > t0 && landing.time <= t1);
  assert.ok(Math.abs(landing.top - (200 - 50 * landing.time)) < 1e-6);
});

test('simultaneous seam candidates choose the same platform regardless of input order', () => {
  const make = (id: string) => ({
    platformId: id,
    time: 1.1811,
    top: 340,
    pose: new PlatformTrack({ id, x: 0, y: 340, width: 100, height: 8 }).poseAt(1.1811),
  });
  const left = make('top-left');
  const right = make('top-right');
  assert.equal(chooseLanding([left, right])!.platformId, 'top-left');
  assert.equal(chooseLanding([right, left])!.platformId, 'top-left');

  const earlier = { ...make('top-right'), time: 1.17 };
  assert.equal(chooseLanding([left, earlier])!.platformId, 'top-right');

  const higher = { ...make('top-right'), top: 330, time: 1.1811 };
  assert.equal(chooseLanding([left, higher])!.platformId, 'top-right');
});

test('payload resolves held direction and one-shot jump/drop triggers', () => {
  const commands = [
    { step: 3, moveX: 1 as const },
    { step: 7, moveX: 0 as const },
    { step: 12, jump: true },
    { step: 20, drop: true, jump: true },
  ];
  assert.deepEqual(resolveStepInput(commands, 1, 0), { moveX: 0, jump: false, drop: false });
  assert.deepEqual(resolveStepInput(commands, 3, 0), { moveX: 1, jump: false, drop: false });
  assert.deepEqual(resolveStepInput(commands, 5, 1), { moveX: 1, jump: false, drop: false });
  assert.deepEqual(resolveStepInput(commands, 7, 1), { moveX: 0, jump: false, drop: false });
  assert.deepEqual(resolveStepInput(commands, 12, 0), { moveX: 0, jump: true, drop: false });
  assert.deepEqual(resolveStepInput(commands, 20, 0), { moveX: 0, jump: false, drop: true });
});

test('standing on a moving platform carries the character with it', () => {
  const sim = runScenario(scenario({
    body: { x: 50, y: 100, width: 20, height: 20 },
    initialGroundedOn: 'mover',
    platforms: [{
      id: 'mover', x: 0, y: 120, width: 200, height: 10,
      motion: [{ duration: 1, toX: 100, toY: 100 }],
    }],
    commands: [{ step: 0, moveX: 0 }],
    totalSteps: 60,
  }));

  const entry = sim.timeline[30]!;
  const pose = entry.platforms.find((platform) => platform.id === 'mover')!;
  assert.equal(entry.state.groundedOn, 'mover');
  assert.equal(entry.state.y, pose.y - entry.state.height);
  // Riding means keeping the same platform-local offset, so x tracks the board.
  assert.ok(Math.abs((entry.state.x - pose.x) - 50) < 1e-6);
  assert.ok(Math.abs(entry.state.vx - pose.vx) < 1e-6);
  assert.ok(Math.abs(entry.state.vy - pose.vy) < 1e-6);
});

test('walking off the edge of a moving cart releases it at the crossing time', () => {
  const sim = runScenario(fastCartEdge);
  const leave = eventsOf(sim, 'leave')[0]!;
  assert.equal(leave.platformId, 'cart');
  assert.equal(leave.reason, 'walked-off');

  const step = leave.step;
  const cartTrack = createTracks(fastCartEdge.platforms).find((track) => track.id === 'cart')!;
  // Compare against the cart's pose at the exact release time, not the step start.
  const cartAtLeave = cartTrack.poseAt(leave.time);
  const relativeX = leave.x - cartAtLeave.x;
  assert.ok(relativeX > 0);
  // The release happens exactly where the walking edge meets the cart edge.
  assert.ok(Math.abs(relativeX - cartAtLeave.width) < 0.5);

  const after = sim.timeline[step + 1]!;
  assert.equal(after.state.groundedOn, null);
  // The cart keeps moving but the character keeps the release velocity instead.
  assert.ok(Math.abs(after.state.vx - (cartAtLeave.vx + 80)) < 1e-6);
});

test('active drop ignores only the departed board and the board below still catches', () => {
  const sim = runScenario(closeBoards);
  const drop = eventsOf(sim, 'drop')[0]!;
  assert.equal(drop.platformId, 'top-left');

  const land = eventsOf(sim, 'land')[0]!;
  assert.equal(land.platformId, 'lower');
  assert.ok(land.step >= drop.step);

  // The departed board never re-catches the character during the fall.
  const between = sim.events.filter((event) => event.platformId === 'top-left'
    && event.type === 'land' && event.step < 30);
  assert.deepEqual(between, []);
});

test('dropping through does not disable a second board further down', () => {
  const sim = runScenario(scenario({
    body: { x: 30, y: 300, width: 20, height: 20 },
    initialGroundedOn: 'upper',
    platforms: [
      { id: 'lower', x: 0, y: 360, width: 200, height: 10 },
      { id: 'upper', x: 0, y: 320, width: 200, height: 10 },
    ],
    commands: [{ step: 4, drop: true }],
    totalSteps: 60,
  }));
  const drop = eventsOf(sim, 'drop')[0]!;
  const land = eventsOf(sim, 'land')[0]!;
  assert.equal(drop.platformId, 'upper');
  assert.equal(land.platformId, 'lower');
  assert.equal(sim.timeline.at(-1)!.state.groundedOn, 'lower');
});

test('a drop through the only board ends with drop-end and keeps falling step by step', () => {
  const sim = runScenario(scenario({
    body: { x: 30, y: 300, width: 20, height: 20 },
    initialGroundedOn: 'only',
    platforms: [{ id: 'only', x: 0, y: 320, width: 200, height: 10 }],
    commands: [{ step: 2, drop: true }],
    totalSteps: 40,
  }));
  const drop = eventsOf(sim, 'drop')[0]!;
  const end = eventsOf(sim, 'drop-end')[0]!;
  assert.equal(end.platformId, 'only');
  assert.ok(end.time > drop.time);

  const state = sim.timeline.at(-1)!.state;
  assert.equal(state.droppedFrom, null);
  assert.equal(state.groundedOn, null);
  assert.ok(state.y > 340, 'character should have fallen well past the board');

  // Airborne motion continues every fixed step even without collisions.
  const beforeLast = sim.timeline.at(-2)!.state;
  assert.ok(state.y - beforeLast.y > 0);
  assert.ok(Math.abs(state.vy - (beforeLast.vy + baseConfig.gravity * baseConfig.fixedStep)) < 1e-6);
});

test('step snapshots expose time, position, velocity, platform id, and contact time', () => {
  const sim = runScenario(riseMeetsJump);
  const snapshot = sim.snapshotAt(59);
  assert.equal(snapshot.index, 59);
  assert.ok(Math.abs(snapshot.time - 59 / 60) < 1e-12);
  const state = snapshot.state;
  assert.ok(Number.isFinite(state.x) && Number.isFinite(state.y));
  assert.ok(Number.isFinite(state.vx) && Number.isFinite(state.vy));
  assert.equal(state.groundedOn, 'lift');
  assert.ok(Number.isFinite(state.lastContactTime!));
  assert.equal(state.lastContactPlatform, 'lift');
  assert.ok(state.lastContactTime! < snapshot.time);

  const platform = snapshot.platforms.find((pose) => pose.id === 'lift')!;
  assert.ok(Number.isFinite(platform.segmentStartTime!));
  assert.ok(platform.segmentEndTime! > platform.segmentStartTime!);
  assert.throws(() => sim.snapshotAt(-1), /index/);
  assert.throws(() => sim.snapshotAt(sim.totalSteps + 1), /index/);
});

test('replaying from any index reproduces the same suffixes and events', () => {
  for (const scenarioData of [riseMeetsJump, fastCartEdge, closeBoards]) {
    const sim = runScenario(scenarioData);
    for (const start of [0, 5, 21, 30, 60]) {
      if (start >= sim.totalSteps) continue;
      const replay = sim.replayFrom(start);
      const expectedEvents = sim.events.filter((event) => event.step >= start);
      assert.deepEqual(replay.events, expectedEvents, `${scenarioData.id} from ${start}`);
      assert.equal(replay.timeline.length, sim.totalSteps - start);
      replay.timeline.forEach((entry, offset) => {
        assert.deepEqual(entry.state, sim.timeline[start + 1 + offset]!.state,
          `${scenarioData.id} state mismatch at ${start + offset}`);
      });
    }
  }
});

test('scenario 1: jump, pass up through the bar, then land on the rising lift', () => {
  const sim = runScenario(riseMeetsJump);
  const types = sim.events.map((event) => `${event.type}:${event.platformId}`);
  assert.deepEqual(types, ['leave:ground', 'pass-up:bar', 'land:lift']);

  const leave = sim.events[0]!;
  const pass = sim.events[1]!;
  const land = sim.events[2]!;
  assert.ok(pass.time > leave.time);
  assert.ok(land.time > pass.time);
  // The rising lift catches the falling character mid-step rather than at a step end.
  assert.ok(Math.abs(land.time - land.step * baseConfig.fixedStep) > 1e-4);
  assert.equal(sim.timeline.at(-1)!.state.groundedOn, 'lift');
});

test('scenario 2: walk off the fast cart, then land on the deck below', () => {
  const sim = runScenario(fastCartEdge);
  const types = sim.events.map((event) => `${event.type}:${event.platformId}`);
  assert.deepEqual(types, ['leave:cart', 'land:deck']);
  assert.equal(sim.events[0]!.reason, 'walked-off');
  // The release happens part-way through a fixed step.
  assert.ok(Math.abs(sim.events[0]!.time - sim.events[0]!.step * baseConfig.fixedStep) > 1e-4);
});

test('scenario 3: drop to the lower board, jump through the seam, land by stable tie-break', () => {
  const sim = runScenario(closeBoards);
  const types = sim.events.map((event) => `${event.type}:${event.platformId}`);
  assert.deepEqual(types, [
    'drop:top-left',
    'land:lower',
    'leave:lower',
    'pass-up:top-left',
    'land:top-left',
  ]);

  // At the final landing the character straddles the seam and is caught by
  // the left board by the deterministic id tie-break.
  const land = sim.events.at(-1)!;
  const platform = sim.timeline[land.step]!.platforms.find((pose) => pose.id === 'top-left')!;
  assert.ok(land.x < platform.x + platform.width);
  assert.ok(land.x + sim.snapshotAt(land.step).state.width > platform.x + platform.width);

  for (const event of sim.events) {
    if (event.type !== 'land') continue;
    assert.ok(event.time >= event.step * baseConfig.fixedStep - 1e-9);
    assert.ok(event.time <= (event.step + 1) * baseConfig.fixedStep + 1e-9);
  }
});
