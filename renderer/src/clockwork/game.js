// Deterministic puzzle state, history, and replayable records.
//
// State changes only through discrete actions; no wall clock, no animation
// timing, no floating point. Replaying a record applies the same actions in
// the same order and necessarily reaches the same exact readings.
//
// Actions:
//   { type: 'place', cogId, mountId }   install (or move) one cog
//   { type: 'remove', mountId }         take a cog off a mount
//   { type: 'crank', turns: integer }   turn the crank (UI sends 1 or -1)
//
// A crank action is rejected while a contradictory loop jams the crank.
//
// Win state is evaluated from the current mechanism and crank position every
// time; it is never latched. Both dials must sit exactly on their targets and
// the crank must have moved at least once.

import { normalizeLevel } from './level.js';
import { solveMechanism } from './mechanism.js';
import {
  rat,
  mul,
  add,
  wrapTicks,
  eql,
  isInteger,
  format,
  sign,
} from './rational.js';

export const RECORD_VERSION = 1;

function initialState() {
  return Object.freeze({
    placements: new Map(),
    crankSteps: 0,
  });
}

function applyAction(level, state, action) {
  if (!action || typeof action !== 'object') {
    throw new TypeError('action must be an object');
  }
  const mounts = new Map(level.mounts.map((mount) => [mount.id, mount]));
  switch (action.type) {
    case 'place': {
      const mount = mounts.get(action.mountId);
      if (!mount) throw new RangeError(`unknown mount: ${action.mountId}`);
      if (mount.fixedTeeth !== undefined) {
        throw new RangeError(`mount ${mount.id} is fixed and cannot take a cog`);
      }
      if (!level.cogs.some((cog) => cog.id === action.cogId)) {
        throw new RangeError(`unknown cog: ${action.cogId}`);
      }
      const placements = new Map(state.placements);
      for (const [mountId, cogId] of placements) {
        if (cogId === action.cogId) placements.delete(mountId);
      }
      placements.set(mount.id, action.cogId);
      return { placements, crankSteps: state.crankSteps };
    }
    case 'remove': {
      const mount = mounts.get(action.mountId);
      if (!mount) throw new RangeError(`unknown mount: ${action.mountId}`);
      if (!state.placements.has(mount.id)) return state;
      const placements = new Map(state.placements);
      placements.delete(mount.id);
      return { placements, crankSteps: state.crankSteps };
    }
    case 'crank': {
      if (!Number.isSafeInteger(action.turns) || action.turns === 0) {
        throw new RangeError('crank turns must be a non-zero safe integer');
      }
      const solution = solveMechanism(level, state.placements);
      if (solution.crank.locked) {
        throw new RangeError('crank is jammed by a contradictory loop');
      }
      return { placements: state.placements, crankSteps: state.crankSteps + action.turns };
    }
    default:
      throw new TypeError(`unknown action type: ${action.type}`);
  }
}

export function readDial(dial, dialStatus, crankSteps) {
  if (!dialStatus.usable) return null;
  const start = rat(dial.start ?? 0);
  const delta = mul(dialStatus.ticksPerCrank, rat(crankSteps));
  return wrapTicks(add(start, delta), dial.period);
}

export function readingOnTarget(dial, reading) {
  return reading !== null && isInteger(reading) && eql(reading, rat(dial.target));
}

export class ClockworkGame {
  constructor(level) {
    this.level = normalizeLevel(level);
    this.initial = initialState();
    this.state = this.initial;
    this.history = [];
    this.result = this.#evaluate(this.state);
  }

  get placements() {
    return this.state.placements;
  }

  get crankSteps() {
    return this.state.crankSteps;
  }

  get solved() {
    return this.result.solvedNow;
  }

  #evaluate(state) {
    const solution = solveMechanism(this.level, state.placements);
    const dials = new Map();
    let allOnTarget = this.level.dials.length > 0;
    for (const dial of this.level.dials) {
      const status = solution.dials.get(dial.id);
      const reading = readDial(dial, status, state.crankSteps);
      const onTarget = readingOnTarget(dial, reading);
      if (!onTarget) allOnTarget = false;
      dials.set(dial.id, { ...status, dial, reading, onTarget });
    }
    const solvedNow = allOnTarget && state.crankSteps !== 0;
    return { solution, dials, solvedNow };
  }

  #commit(state) {
    this.state = state;
    this.result = this.#evaluate(state);
    return this.snapshot();
  }

  dispatch(action) {
    const next = applyAction(this.level, this.state, action);
    this.history.push({ ...action });
    return this.#commit(next);
  }

  canUndo() {
    return this.history.length > 0;
  }

  // Undo rebuilds the state by replaying the remaining prefix. Rebuilding
  // (rather than inverse-applying) keeps one code path for forward and
  // backward history and guarantees undo can never drift from a fresh replay.
  undo() {
    if (this.history.length === 0) return this.snapshot();
    this.history.pop();
    return this.#replayPrefix(this.history);
  }

  reset() {
    this.history = [];
    return this.#commit(this.initial);
  }

  #replayPrefix(actions) {
    let state = this.initial;
    for (const action of actions) state = applyAction(this.level, state, action);
    return this.#commit(state);
  }

  snapshot() {
    const { solution, dials, solvedNow } = this.result;
    const placements = new Map(this.state.placements);
    const placedByCog = new Map();
    for (const [mountId, cogId] of placements) placedByCog.set(cogId, mountId);
    return {
      level: this.level,
      placements,
      crankSteps: this.state.crankSteps,
      solved: solvedNow,
      solvedBy: solvedNow ? this.state.crankSteps : null,
      canUndo: this.history.length > 0,
      history: this.history.map((action) => ({ ...action })),
      solution,
      dials,
      shafts: solution.shafts,
      components: solution.components,
      jam: solution.jam,
      inventory: this.level.cogs.map((cog) => ({
        ...cog,
        mountId: placedByCog.get(cog.id) ?? null,
      })),
    };
  }

  exportRecord(extra = {}) {
    return {
      version: RECORD_VERSION,
      levelId: this.level.id,
      actions: this.history.map((action) => ({ ...action })),
      crankSteps: this.state.crankSteps,
      solved: this.result.solvedNow,
      solvedBy: this.result.solvedNow ? this.state.crankSteps : null,
      ...extra,
    };
  }
}

export function replayRecord(level, record, { strict = true } = {}) {
  if (!record || typeof record !== 'object') throw new TypeError('record must be an object');
  if (record.version !== RECORD_VERSION) {
    throw new RangeError(`unsupported record version: ${record.version}`);
  }
  if (record.levelId !== level.id) {
    throw new RangeError(`record is for level ${record.levelId}, not ${level.id}`);
  }
  if (!Array.isArray(record.actions)) throw new TypeError('record.actions must be an array');
  const game = new ClockworkGame(level);
  record.actions.forEach((action, index) => {
    try {
      game.dispatch(action);
    } catch (error) {
      if (!strict) return;
      throw new Error(`action ${index} (${action?.type ?? 'unknown'}): ${error.message}`, {
        cause: error,
      });
    }
  });
  return game;
}

export function formatReading(reading) {
  if (reading === null) return '—';
  return isInteger(reading) ? `${reading.n}` : format(reading);
}

export function directionLabel(ticksPerCrank) {
  if (!ticksPerCrank) return '—';
  return sign(ticksPerCrank) > 0 ? '顺时针' : '逆时针';
}
