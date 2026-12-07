import type {
  BodyDefinition,
  BodyState,
  Command,
  LeaveReason,
  MoveDirection,
  PlatformId,
  PhysicsConfig,
  PlatformPose,
  Scenario,
  Simulation,
  SimulationEvent,
  SimulationEventType,
  SimulationSnapshot,
  StepInput,
  TimelineEntry,
} from './types.ts';
import { createTracks, type PlatformTrack } from './platforms.ts';
import {
  chooseLanding,
  overlapsSpan,
  solveLanding,
  solvePassUp,
  COLLISION_EPSILON,
  type BodyStepPath,
  type LandingCandidate,
} from './collision.ts';

const MIN_STEP = 1e-4;
const MAX_STEP = 0.25;
const CLEAR_SEARCH_ITERATIONS = 48;

export function assertConfig(config: PhysicsConfig): PhysicsConfig {
  for (const [name, value] of Object.entries(config)) {
    if (!Number.isFinite(value)) throw new TypeError(`${name} must be a finite number`);
  }
  if (config.fixedStep < MIN_STEP || config.fixedStep > MAX_STEP) {
    throw new RangeError(`fixedStep must be between ${MIN_STEP} and ${MAX_STEP}`);
  }
  if (config.gravity <= 0) throw new RangeError('gravity must be positive (downward)');
  if (config.moveSpeed < 0 || config.jumpSpeed < 0) throw new RangeError('speeds must be non-negative');
  return { ...config };
}

function assertBody(body: BodyDefinition): BodyDefinition {
  for (const [name, value] of Object.entries(body)) {
    if (!Number.isFinite(value)) throw new TypeError(`body ${name} must be a finite number`);
  }
  if (body.width <= 0 || body.height <= 0) throw new RangeError('body width and height must be positive');
  return { ...body };
}

function validateScenario(scenario: Scenario, tracks: PlatformTrack[]): void {
  if (typeof scenario.id !== 'string' || scenario.id.length === 0) throw new TypeError('scenario id is required');
  if (!Number.isInteger(scenario.totalSteps) || scenario.totalSteps < 1) {
    throw new RangeError('totalSteps must be a positive integer');
  }
  for (const command of scenario.commands) {
    if (!Number.isInteger(command.step) || command.step < 0 || command.step >= scenario.totalSteps) {
      throw new RangeError(`command step ${command.step} must be an integer in [0, ${scenario.totalSteps})`);
    }
    if (command.moveX !== undefined && ![-1, 0, 1].includes(command.moveX)) {
      throw new TypeError('moveX must be -1, 0, or 1');
    }
  }
  if (scenario.initialGroundedOn !== undefined) {
    const found = tracks.find((track) => track.id === scenario.initialGroundedOn);
    if (!found) throw new Error(`initialGroundedOn references unknown platform ${scenario.initialGroundedOn}`);
  }
}

function commandsAt(commands: readonly Command[], step: number): Command[] {
  return commands.filter((command) => command.step === step);
}

function heldMoveThrough(commands: readonly Command[], step: number): MoveDirection {
  let held: MoveDirection = 0;
  for (const command of commands) {
    if (command.step <= step && command.moveX !== undefined) held = command.moveX;
  }
  return held;
}

/**
 * Resolves one step's input. `moveX` is the held direction restored from
 * history; `jump` and `drop` are one-shot triggers. Drop wins when both arrive
 * in the same step because it is the deliberate pass-through gesture.
 */
export function resolveStepInput(commands: readonly Command[], step: number, held: MoveDirection): StepInput {
  let moveX = held;
  const input: StepInput = { moveX, jump: false, drop: false };
  for (const command of commandsAt(commands, step)) {
    if (command.moveX !== undefined) moveX = command.moveX;
    if (command.jump === true) input.jump = true;
    if (command.drop === true) input.drop = true;
  }
  input.moveX = moveX;
  if (input.drop) input.jump = false;
  return input;
}

function makeEvent(
  type: SimulationEventType,
  step: number,
  time: number,
  platformId: PlatformId | null,
  x: number,
  y: number,
  reason?: LeaveReason,
): SimulationEvent {
  const event: SimulationEvent = { type, step, time, platformId, x, y };
  if (reason !== undefined) event.reason = reason;
  return event;
}

interface Context {
  tracks: PlatformTrack[];
  trackById: Map<PlatformId, PlatformTrack>;
  config: PhysicsConfig;
  dt: number;
}

interface AirStart {
  x: number;
  y: number;
  vx: number;
  vy: number;
}

/**
 * Moves an airborne character across [startTime, stepEnd] under gravity, solving
 * one-way landings against every platform except the one being dropped through.
 * The unused remainder of the step after a landing is ridden out on the platform
 * so a moving board does not "leave the character behind" mid-step.
 */
function simulateAirborne(
  start: AirStart,
  state: BodyState,
  step: number,
  startTime: number,
  stepEnd: number,
  input: StepInput,
  context: Context,
): { state: BodyState; events: SimulationEvent[] } {
  const { tracks, config } = context;
  const gravity = config.gravity;
  const bottom0 = start.y + state.height;
  const path: BodyStepPath = {
    width: state.width,
    height: state.height,
    leftAt: (time) => start.x + start.vx * (time - startTime),
    bottomAt: (time) => bottom0 + start.vy * (time - startTime)
      + 0.5 * gravity * (time - startTime) * (time - startTime),
  };

  const candidates: LandingCandidate[] = [];
  const passUps: Array<{ platformId: PlatformId; time: number; top: number }> = [];
  for (const track of tracks) {
    if (track.id === state.droppedFrom) continue;
    const landing = solveLanding(track, path, startTime, stepEnd);
    if (landing) candidates.push(landing);
    const passUp = solvePassUp(track, path, startTime, stepEnd);
    if (passUp) passUps.push({ platformId: passUp.platformId, time: passUp.time, top: passUp.pose.y });
  }
  const landing = chooseLanding(candidates);

  const events: SimulationEvent[] = [];
  const next: BodyState = { ...state };

  for (const passUp of passUps) {
    if (landing && landing.time <= passUp.time) continue;
    events.push(makeEvent('pass-up', step, passUp.time, passUp.platformId,
      path.leftAt(passUp.time), passUp.top - state.height));
  }

  if (landing) {
    const pose = landing.pose;
    const contactX = path.leftAt(landing.time);
    const relativeX = contactX - pose.x;
    const endPose = context.trackById.get(landing.platformId)!.poseAt(stepEnd);
    const remainder = stepEnd - landing.time;
    next.x = endPose.x + relativeX + input.moveX * config.moveSpeed * remainder;
    next.y = endPose.y - state.height;
    next.vx = endPose.vx + input.moveX * config.moveSpeed;
    next.vy = endPose.vy;
    next.groundedOn = landing.platformId;
    next.droppedFrom = null;
    next.lastContactTime = landing.time;
    next.lastContactPlatform = landing.platformId;
    events.push(makeEvent('land', step, landing.time, landing.platformId,
      contactX, pose.y - state.height));
  } else {
    next.x = path.leftAt(stepEnd);
    next.y = path.bottomAt(stepEnd) - state.height;
    next.vx = start.vx;
    next.vy = start.vy + gravity * (stepEnd - startTime);
    next.groundedOn = null;
    if (state.droppedFrom !== null) {
      const dropped = context.trackById.get(state.droppedFrom);
      if (dropped) {
        const clearTime = fullyClearTime(dropped, path, state, startTime, stepEnd);
        if (clearTime !== null) {
          next.droppedFrom = null;
          events.push(makeEvent('drop-end', step, clearTime, dropped.id,
            path.leftAt(clearTime), path.bottomAt(clearTime) - state.height));
        }
      } else {
        next.droppedFrom = null;
      }
    }
  }

  events.sort((a, b) => a.time - b.time);
  return { state: next, events };
}

/**
 * First time in the step where the character's top edge is fully below the
 * dropped platform's bottom edge, i.e. the pass-through is complete.
 */
function fullyClearTime(
  track: PlatformTrack,
  path: BodyStepPath,
  state: BodyState,
  startTime: number,
  stepEnd: number,
): number | null {
  const clearedAt = (time: number): boolean => {
    const top = path.bottomAt(time) - state.height;
    return top >= track.poseAt(time).y + track.height - COLLISION_EPSILON;
  };
  if (clearedAt(startTime)) return startTime;
  if (!clearedAt(stepEnd)) return null;
  let low = startTime;
  let high = stepEnd;
  for (let i = 0; i < CLEAR_SEARCH_ITERATIONS; i += 1) {
    const mid = (low + high) / 2;
    if (clearedAt(mid)) high = mid;
    else low = mid;
  }
  return high;
}

/** Offset inside the step at which a walking character stops overlapping its board. */
function edgeLeaveOffset(
  track: PlatformTrack,
  previous: BodyState,
  input: StepInput,
  config: PhysicsConfig,
  t0: number,
): number | null {
  if (input.moveX === 0) return null;
  const pose = track.poseAt(t0);
  const relativeX = previous.x - pose.x;
  if (input.moveX === 1) {
    if (relativeX >= track.width - COLLISION_EPSILON) return 0;
    return (track.width - relativeX) / config.moveSpeed;
  }
  if (relativeX + previous.width <= COLLISION_EPSILON) return 0;
  return (relativeX + previous.width) / config.moveSpeed;
}

/**
 * One fixed step. Returns the state after the step and the events resolved
 * inside it with exact step-local times.
 */
function stepOnce(
  previous: BodyState,
  input: StepInput,
  step: number,
  t0: number,
  context: Context,
): { state: BodyState; events: SimulationEvent[] } {
  const { dt, config, trackById } = context;
  const t1 = t0 + dt;
  const carrier = previous.groundedOn !== null ? trackById.get(previous.groundedOn) ?? null : null;
  const events: SimulationEvent[] = [];
  const base: BodyState = { ...previous };

  if (base.groundedOn !== null && base.droppedFrom !== null) base.droppedFrom = null;

  if (!carrier) base.groundedOn = null;

  if (carrier && input.drop) {
    const pose = carrier.poseAt(t0);
    base.x = previous.x;
    base.y = pose.y - base.height;
    base.vx = pose.vx + input.moveX * config.moveSpeed;
    base.vy = pose.vy;
    base.groundedOn = null;
    base.droppedFrom = carrier.id;
    events.push(makeEvent('drop', step, t0, carrier.id, base.x, base.y));
    const moved = simulateAirborne(
      { x: base.x, y: base.y, vx: base.vx, vy: base.vy },
      base, step, t0, t1, input, context,
    );
    return { state: moved.state, events: [...events, ...moved.events] };
  }

  if (carrier && input.jump) {
    const pose = carrier.poseAt(t0);
    base.x = previous.x;
    base.y = pose.y - base.height;
    base.vx = pose.vx + input.moveX * config.moveSpeed;
    base.vy = -config.jumpSpeed;
    base.groundedOn = null;
    events.push(makeEvent('leave', step, t0, carrier.id, base.x, base.y, 'jumped'));
    const moved = simulateAirborne(
      { x: base.x, y: base.y, vx: base.vx, vy: base.vy },
      base, step, t0, t1, input, context,
    );
    return { state: moved.state, events: [...events, ...moved.events] };
  }

  if (carrier) {
    const pose = carrier.poseAt(t0);
    const endPose = carrier.poseAt(t1);
    const relativeX = previous.x - pose.x;
    const walk = input.moveX * config.moveSpeed * dt;
    const relativeEnd = relativeX + walk;
    const supportedAtEnd = relativeEnd + previous.width > COLLISION_EPSILON
      && relativeEnd < endPose.width - COLLISION_EPSILON;

    if (supportedAtEnd) {
      base.x = endPose.x + relativeEnd;
      base.y = endPose.y - base.height;
      base.vx = endPose.vx + input.moveX * config.moveSpeed;
      base.vy = endPose.vy;
      base.groundedOn = carrier.id;
      base.droppedFrom = null;
      return { state: base, events };
    }

    const leaveOffset = edgeLeaveOffset(carrier, previous, input, config, t0) ?? 0;
    const leaveTime = Math.min(t0 + leaveOffset, t1);
    const poseLeave = carrier.poseAt(leaveTime);
    const relativeLeave = relativeX + input.moveX * config.moveSpeed * (leaveTime - t0);
    const leaveState: BodyState = {
      ...base,
      x: poseLeave.x + relativeLeave,
      y: poseLeave.y - base.height,
      vx: poseLeave.vx + input.moveX * config.moveSpeed,
      vy: poseLeave.vy,
      groundedOn: null,
      droppedFrom: null,
    };
    events.push(makeEvent('leave', step, leaveTime, carrier.id, leaveState.x, leaveState.y, 'walked-off'));
    const moved = simulateAirborne(
      { x: leaveState.x, y: leaveState.y, vx: leaveState.vx, vy: leaveState.vy },
      leaveState, step, leaveTime, t1, input, context,
    );
    return { state: moved.state, events: [...events, ...moved.events] };
  }

  const moved = simulateAirborne(
    { x: previous.x, y: previous.y, vx: previous.vx, vy: previous.vy },
    previous, step, t0, t1, input, context,
  );
  return { state: moved.state, events: [...events, ...moved.events] };
}

function posesAt(tracks: PlatformTrack[], time: number): PlatformPose[] {
  return tracks.map((track) => track.poseAt(time));
}

function initialState(scenario: Scenario, tracks: PlatformTrack[]): BodyState {
  const body = scenario.body;
  let y = body.y;
  let groundedOn: PlatformId | null = null;
  if (scenario.initialGroundedOn !== undefined) {
    const track = tracks.find((candidate) => candidate.id === scenario.initialGroundedOn)!;
    y = track.poseAt(0).y - body.height;
    groundedOn = track.id;
  }
  return {
    x: body.x,
    y,
    width: body.width,
    height: body.height,
    vx: 0,
    vy: 0,
    groundedOn,
    droppedFrom: null,
    lastContactTime: groundedOn !== null ? 0 : null,
    lastContactPlatform: groundedOn,
  };
}

interface SegmentResult {
  timeline: TimelineEntry[];
  events: SimulationEvent[];
  finalState: BodyState;
}

function simulateSegment(
  scenario: Scenario,
  tracks: PlatformTrack[],
  config: PhysicsConfig,
  startIndex: number,
  startState: BodyState,
  startHeld: MoveDirection,
): SegmentResult {
  const context: Context = {
    tracks,
    trackById: new Map(tracks.map((track) => [track.id, track])),
    config,
    dt: config.fixedStep,
  };
  const timeline: TimelineEntry[] = [];
  const events: SimulationEvent[] = [];
  let state = { ...startState };
  let held = startHeld;

  for (let step = startIndex; step < scenario.totalSteps; step += 1) {
    const t0 = step * config.fixedStep;
    const t1 = t0 + config.fixedStep;
    for (const command of commandsAt(scenario.commands, step)) {
      if (command.moveX !== undefined) held = command.moveX;
    }
    const input = resolveStepInput(scenario.commands, step, held);
    const outcome = stepOnce(state, input, step, t0, context);
    state = outcome.state;
    events.push(...outcome.events);
    timeline.push({
      index: step + 1,
      time: t1,
      state: { ...state },
      platforms: posesAt(tracks, t1),
      input,
    });
  }

  return { timeline, events, finalState: state };
}

/**
 * Runs the whole scenario. A scenario is pure data: no wall clock, randomness,
 * or frame-rate dependence enters the simulation, so the same input always
 * produces the same events at the same times.
 */
export function runScenario(scenario: Scenario): Simulation {
  const config = assertConfig(scenario.config);
  assertBody(scenario.body);
  const tracks = createTracks(scenario.platforms);
  validateScenario(scenario, tracks);

  const start = initialState(scenario, tracks);
  const result = simulateSegment(scenario, tracks, config, 0, start, heldMoveThrough(scenario.commands, -1));

  const timeline: TimelineEntry[] = [{
    index: 0,
    time: 0,
    state: { ...start },
    platforms: posesAt(tracks, 0),
    input: null,
  }, ...result.timeline];

  const snapshotAt = (index: number): SimulationSnapshot => {
    if (!Number.isInteger(index) || index < 0 || index > scenario.totalSteps) {
      throw new RangeError(`snapshot index must be an integer in [0, ${scenario.totalSteps}]`);
    }
    const entry = timeline[index]!;
    return {
      index,
      time: entry.time,
      state: { ...entry.state },
      heldMoveX: index === 0 ? 0 : heldMoveThrough(scenario.commands, index - 1),
      platforms: entry.platforms.map((pose) => ({ ...pose })),
    };
  };

  const replayFrom = (index: number) => {
    const snapshot = snapshotAt(index);
    const replayed = simulateSegment(
      scenario, tracks, config, index, snapshot.state, snapshot.heldMoveX,
    );
    return {
      fromIndex: index,
      timeline: replayed.timeline,
      events: replayed.events,
    };
  };

  return {
    scenarioId: scenario.id,
    config,
    fixedStep: config.fixedStep,
    totalSteps: scenario.totalSteps,
    timeline,
    events: result.events,
    snapshotAt,
    replayFrom,
  };
}

export function summarizeEvents(events: readonly SimulationEvent[]): string[] {
  return events.map((event) => {
    const parts = [`#${event.step}`, event.type, event.platformId ?? '-'];
    if (event.reason) parts.push(`(${event.reason})`);
    parts.push(`t=${event.time.toFixed(4)}`, `x=${event.x.toFixed(2)}`, `y=${event.y.toFixed(2)}`);
    return parts.join(' ');
  });
}
