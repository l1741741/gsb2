export type PlatformId = string;

export type MoveDirection = -1 | 0 | 1;

/**
 * One segment of piecewise-linear platform motion. The platform travels from
 * its position at the segment start to (toX, toY) over `duration` seconds.
 * After the final segment it holds its last position.
 */
export interface MotionSegment {
  duration: number;
  toX: number;
  toY: number;
}

export interface PlatformDefinition {
  id: PlatformId;
  x: number;
  y: number;
  width: number;
  height: number;
  motion?: readonly MotionSegment[];
}

export interface PlatformPose {
  id: PlatformId;
  /** Left edge. */
  x: number;
  /** Top edge; coordinates grow downward. */
  y: number;
  width: number;
  height: number;
  vx: number;
  vy: number;
  /** Index into the platform's motion array, or null when holding still. */
  segmentIndex: number | null;
  segmentStartTime: number | null;
  segmentEndTime: number | null;
}

export interface BodyDefinition {
  /** Left edge of the character rectangle. */
  x: number;
  /** Top edge of the character rectangle. */
  y: number;
  width: number;
  height: number;
}

export interface BodyState {
  x: number;
  y: number;
  width: number;
  height: number;
  vx: number;
  /** Positive downward, matching canvas/screen coordinates. */
  vy: number;
  /** Platform carrying the character, if any. */
  groundedOn: PlatformId | null;
  /** One-way platform the character is temporarily falling through. */
  droppedFrom: PlatformId | null;
  /** Time of the most recent successful landing. */
  lastContactTime: number | null;
  lastContactPlatform: PlatformId | null;
}

/** Input resolved for one fixed step; `moveX` is the held value. */
export interface StepInput {
  moveX: MoveDirection;
  jump: boolean;
  drop: boolean;
}

/**
 * Scripted command. `moveX` is held until a later command replaces it.
 * `jump` and `drop` are one-shot triggers applied in that exact fixed step.
 */
export interface Command {
  step: number;
  moveX?: MoveDirection;
  jump?: boolean;
  drop?: boolean;
}

export interface PhysicsConfig {
  fixedStep: number;
  gravity: number;
  moveSpeed: number;
  jumpSpeed: number;
}

export interface Scenario {
  id: string;
  title: string;
  description: string;
  body: BodyDefinition;
  /** Platform the character starts standing on, if any. */
  initialGroundedOn?: PlatformId;
  config: PhysicsConfig;
  platforms: readonly PlatformDefinition[];
  commands: readonly Command[];
  /** Number of fixed steps to simulate. */
  totalSteps: number;
}

export type LeaveReason = 'walked-off' | 'jumped';

export type SimulationEventType = 'leave' | 'drop' | 'drop-end' | 'land' | 'pass-up';

export interface SimulationEvent {
  type: SimulationEventType;
  /** Fixed-step index in which the event was resolved. */
  step: number;
  /** Exact event time, interpolated inside the step where applicable. */
  time: number;
  platformId: PlatformId | null;
  reason?: LeaveReason;
  /** Character top-left at the event. */
  x: number;
  y: number;
}

/** State after `index` completed fixed steps. Index 0 is the start state. */
export interface TimelineEntry {
  index: number;
  time: number;
  state: BodyState;
  platforms: PlatformPose[];
  /** Input applied during the step that produced this entry; null at start. */
  input: StepInput | null;
}

export interface SimulationSnapshot {
  index: number;
  time: number;
  state: BodyState;
  heldMoveX: MoveDirection;
  platforms: PlatformPose[];
}

export interface SimulationResult {
  scenarioId: string;
  config: PhysicsConfig;
  timeline: TimelineEntry[];
  events: SimulationEvent[];
}

export interface ReplayResult {
  fromIndex: number;
  timeline: TimelineEntry[];
  events: SimulationEvent[];
}

export interface Simulation {
  scenarioId: string;
  config: PhysicsConfig;
  fixedStep: number;
  totalSteps: number;
  /** Entries 0..totalSteps; entry i is the state after i completed steps. */
  timeline: TimelineEntry[];
  events: SimulationEvent[];
  snapshotAt(index: number): SimulationSnapshot;
  /** Re-runs steps from `index` using only the snapshot and later commands. */
  replayFrom(index: number): ReplayResult;
}
