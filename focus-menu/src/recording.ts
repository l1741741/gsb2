import { describeOp, fingerprintLayout } from './layout.ts';
import { FocusEngine, isKeyName } from './engine.ts';
import type { EngineState } from './engine.ts';
import type {
  InputEvent,
  LayoutOp,
  RecordingJson,
  StepReason,
  StepResult,
} from './types.ts';

export interface TimelineValidation {
  readonly errors: readonly string[];
  readonly warnings: readonly string[];
}

const OP_NAMES: ReadonlySet<string> = new Set([
  'addItem',
  'removeItem',
  'setItemDisabled',
  'setItemVisible',
  'setItemRect',
  'setItemOverrides',
  'setGroupDisabled',
  'setGroupVisible',
  'setGroupRect',
  'setGroupOverrides',
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function validateOp(raw: unknown, path: string, errors: string[]): void {
  if (!isRecord(raw)) {
    errors.push(`${path} must be an object`);
    return;
  }
  if (typeof raw.op !== 'string' || !OP_NAMES.has(raw.op)) {
    errors.push(`${path}.op is not a known layout op`);
    return;
  }
  const op = raw as unknown as LayoutOp;
  switch (op.op) {
    case 'addItem':
      if (!isRecord(op.item)) errors.push(`${path}.item must be an item object`);
      break;
    case 'removeItem':
      if (typeof op.itemId !== 'string' || op.itemId.length === 0) errors.push(`${path}.itemId must be a non-empty string`);
      break;
    case 'setItemDisabled':
      if (typeof op.itemId !== 'string' || op.itemId.length === 0) errors.push(`${path}.itemId must be a non-empty string`);
      if (typeof op.disabled !== 'boolean') errors.push(`${path}.disabled must be a boolean`);
      break;
    case 'setItemVisible':
      if (typeof op.itemId !== 'string' || op.itemId.length === 0) errors.push(`${path}.itemId must be a non-empty string`);
      if (typeof op.visible !== 'boolean') errors.push(`${path}.visible must be a boolean`);
      break;
    case 'setItemRect':
      if (typeof op.itemId !== 'string' || op.itemId.length === 0) errors.push(`${path}.itemId must be a non-empty string`);
      if (!isRecord(op.rect)) errors.push(`${path}.rect must be an object`);
      break;
    case 'setItemOverrides':
      if (typeof op.itemId !== 'string' || op.itemId.length === 0) errors.push(`${path}.itemId must be a non-empty string`);
      if (!isRecord(op.overrides)) errors.push(`${path}.overrides must be an object`);
      break;
    case 'setGroupDisabled':
      if (typeof op.groupId !== 'string' || op.groupId.length === 0) errors.push(`${path}.groupId must be a non-empty string`);
      if (typeof op.disabled !== 'boolean') errors.push(`${path}.disabled must be a boolean`);
      break;
    case 'setGroupVisible':
      if (typeof op.groupId !== 'string' || op.groupId.length === 0) errors.push(`${path}.groupId must be a non-empty string`);
      if (typeof op.visible !== 'boolean') errors.push(`${path}.visible must be a boolean`);
      break;
    case 'setGroupRect':
      if (typeof op.groupId !== 'string' || op.groupId.length === 0) errors.push(`${path}.groupId must be a non-empty string`);
      if (!isRecord(op.rect)) errors.push(`${path}.rect must be an object`);
      break;
    case 'setGroupOverrides':
      if (typeof op.groupId !== 'string' || op.groupId.length === 0) errors.push(`${path}.groupId must be a non-empty string`);
      if (!isRecord(op.overrides)) errors.push(`${path}.overrides must be an object`);
      break;
  }
}

/**
 * Structural timeline checks. Timestamp order is enforced rather than repaired:
 * a recording whose `at` values go backwards is ambiguous, and silently sorting
 * it would make "replay as recorded" and "replay sorted" disagree.
 */
export function validateTimeline(events: readonly InputEvent[]): TimelineValidation {
  const errors: string[] = [];
  const warnings: string[] = [];
  let previousAt = -Infinity;

  events.forEach((event, index) => {
    const path = `events[${index}]`;
    if (!isRecord(event)) {
      errors.push(`${path} must be an object`);
      return;
    }
    if (typeof event.at !== 'number' || !Number.isFinite(event.at) || event.at < 0) {
      errors.push(`${path}.at must be a non-negative finite number`);
      return;
    }
    if (event.at < previousAt) {
      errors.push(`${path}.at ${event.at} is earlier than the previous event ${previousAt}`);
    }
    previousAt = Math.max(previousAt, event.at);

    if (event.type === 'key') {
      if (!isKeyName(event.key)) errors.push(`${path}.key is not a known key`);
    } else if (event.type === 'layout') {
      if (!Array.isArray(event.ops) || event.ops.length === 0) {
        errors.push(`${path}.ops must be a non-empty array`);
      } else {
        event.ops.forEach((op, opIndex) => validateOp(op, `${path}.ops[${opIndex}]`, errors));
      }
    } else {
      errors.push(`${path}.type must be "key" or "layout"`);
    }
  });

  const keys = events.filter((event) => isRecord(event) && event.type === 'key').length;
  if (keys === 0) warnings.push('the recording has no key events');
  return { errors, warnings };
}

export function describeReason(reason: StepReason): string {
  switch (reason.kind) {
    case 'initial':
    case 'overlay-open':
    case 'ignored-key':
      return reason.message;
    case 'overlay-close':
      return reason.restore.message;
    case 'layout-update':
      return `${reason.ops.join('; ')} -> ${reason.focus.message}`;
    case 'direction': {
      const lines = [reason.message];
      if (reason.candidates.length > 0) {
        const top = reason.candidates.slice(0, 3).map((candidate) => {
          return `${candidate.itemId} rank[${candidate.rank.join(',')}] d²=${candidate.distanceSquared.toFixed(2)}`;
        });
        lines.push(`candidates: ${top.join(' | ')}`);
      }
      return lines.join('\n');
    }
  }
}

/** Everything about a step that must match between a fresh play and a seek. */
export function stepDigest(result: StepResult): string {
  return JSON.stringify({
    focus: result.focus?.itemId ?? null,
    group: result.focus?.groupId ?? null,
    pageRect: result.focus?.pageRect ?? null,
    visible: result.focus?.visibleInViewport ?? null,
    scroll: result.scroll,
    overlay: result.overlay,
    reason: result.reason,
    layoutRevision: result.layoutRevision,
  });
}

export interface ReplayOptions {
  /** Optional override of the layout, used by the preview when the JSON is edited. */
  layout?: unknown;
}

export class Replay {
  readonly recordingName: string;
  readonly validation: TimelineValidation;
  readonly results: readonly StepResult[];
  readonly events: readonly InputEvent[];
  readonly engine: FocusEngine;
  private readonly states: readonly EngineState[];
  private readonly layoutDigests: readonly string[];

  constructor(recording: RecordingJson | unknown, options: ReplayOptions = {}) {
    const raw = isRecord(recording) ? recording : null;
    if (raw === null) throw new TypeError('recording must be an object');
    const layout = options.layout !== undefined ? options.layout : raw.layout;
    const events = raw.events;
    if (!Array.isArray(events)) throw new TypeError('recording.events must be an array');

    const engine = new FocusEngine(layout);
    const validation = validateTimeline(events as InputEvent[]);
    if (validation.errors.length > 0) {
      throw new TypeError(`invalid recording: ${validation.errors.join('; ')}`);
    }

    this.engine = engine;
    this.recordingName = typeof raw.name === 'string' ? raw.name : engine.layout.id;
    this.events = events as InputEvent[];
    this.validation = validation;

    const initial = engine.initialState();
    const states: EngineState[] = [initial.state];
    const layoutDigests: string[] = [fingerprintLayout(initial.state.layout)];
    const results: StepResult[] = [
      engine.snapshot(initial.state, 0, null, initial.reason, null),
    ];

    this.events.forEach((event, index) => {
      const previous = states[index] as EngineState;
      const advanced = engine.advance(previous, event);
      states.push(advanced.state);
      layoutDigests.push(fingerprintLayout(advanced.state.layout));
      results.push(engine.snapshot(advanced.state, index + 1, event, advanced.reason, advanced.error));
    });

    this.states = states;
    this.layoutDigests = layoutDigests;
    this.results = results;
  }

  get length(): number {
    return this.results.length;
  }

  /** Step 0 is before any event; `stepCount` is the number of recorded events. */
  get stepCount(): number {
    return this.events.length;
  }

  at(step: number): StepResult {
    if (!Number.isInteger(step)) throw new TypeError('step must be an integer');
    const clamped = Math.min(Math.max(step, 0), this.stepCount);
    return this.results[clamped] as StepResult;
  }

  stateAt(step: number): EngineState {
    const clamped = Math.min(Math.max(step, 0), this.stepCount);
    return this.states[clamped] as EngineState;
  }

  layoutDigestAt(step: number): string {
    const clamped = Math.min(Math.max(step, 0), this.stepCount);
    return this.layoutDigests[clamped] as string;
  }

  digestAt(step: number): string {
    return stepDigest(this.at(step));
  }

  /**
   * Replays only the first `step` events with a fresh engine. Used by the seek
   * consistency check; the caller compares the digest with `digestAt(step)`.
   */
  replayTo(step: number): { result: StepResult; layoutDigest: string } {
    if (!Number.isInteger(step) || step < 0 || step > this.stepCount) {
      throw new RangeError(`step must be an integer in [0, ${this.stepCount}]`);
    }
    const fresh = new FocusEngine(this.engine.layout);
    const initial = fresh.initialState();
    let state = initial.state;
    let lastEvent: InputEvent | null = null;
    let reason: StepReason = initial.reason;
    let error: string | null = null;
    for (let index = 0; index < step; index += 1) {
      lastEvent = this.events[index] as InputEvent;
      const advanced = fresh.advance(state, lastEvent);
      state = advanced.state;
      reason = advanced.reason;
      error = advanced.error;
    }
    return {
      result: fresh.snapshot(state, step, lastEvent, reason, error),
      layoutDigest: fingerprintLayout(state.layout),
    };
  }

  /** All steps, for a table view or a "play" loop in the preview. */
  timeline(): readonly StepResult[] {
    return this.results;
  }

  formatStep(step: number): string {
    const result = this.at(step);
    const focus = result.focus ? `${result.focus.itemId} (${result.focus.groupId})` : '-';
    const scroll = result.scroll
      .map((entry) => `${entry.groupId}: x=${entry.x} y=${entry.y} max=${entry.maxX}/${entry.maxY}`)
      .join('; ');
    return [
      `step ${result.step} @${result.at}${result.event ? ` ${result.event.type}` : ' (initial)'}`,
      `focus: ${focus}`,
      `scroll: ${scroll || 'none'}`,
      `reason: ${describeReason(result.reason)}`,
      ...(result.error ? [`error: ${result.error}`] : []),
    ].join('\n');
  }
}

export function replayRecording(recording: RecordingJson | unknown): Replay {
  return new Replay(recording);
}

export { describeOp };
