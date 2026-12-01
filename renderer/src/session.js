// Session wrapper: undo, restart, and deterministic replay.
//
// The rules engine is pure; this small class owns the mutable parts a player
// expects. Every accepted action pushes a snapshot, so undo restores grip and
// turn state exactly. Replay runs an action list against a fresh state and
// reports the first step that no longer applies.

import {
  applyAction,
  cloneState,
  createState,
  describeFailure,
  isVictory,
  serializeState,
} from './engine.js';

export class Session {
  constructor(level) {
    if (!level) throw new TypeError('a normalized level is required');
    this.level = level;
    this.state = createState(level);
    this.history = [];
    this.actions = [];
  }

  get won() {
    return this.state.won;
  }

  get active() {
    return this.state.active;
  }

  perform(action) {
    const result = applyAction(this.level, this.state, action);
    if (!result.ok) return result;
    this.history.push({ state: cloneState(this.state), actions: this.actions.length });
    this.actions.push(action);
    this.state = result.state;
    return result;
  }

  canUndo() {
    return this.history.length > 0;
  }

  undo() {
    const entry = this.history.pop();
    if (!entry) return false;
    this.state = entry.state;
    this.actions.length = entry.actions;
    return true;
  }

  restart() {
    this.state = createState(this.level);
    this.history = [];
    this.actions = [];
  }

  // Replay from the level's opening position. Uses this session's own state so
  // a completed game can be replayed without restarting first.
  replay(actions = this.actions) {
    const result = replayActions(this.level, actions, createState(this.level));
    if (result.ok) {
      this.state = result.state;
      this.actions = [...actions];
      this.history = [];
    }
    return result;
  }

  snapshotKey() {
    return serializeState(this.state);
  }
}

export function replayActions(level, actions, initialState = createState(level)) {
  let state = initialState;
  for (let index = 0; index < actions.length; index += 1) {
    const result = applyAction(level, state, actions[index]);
    if (!result.ok) {
      return {
        ok: false,
        index,
        action: actions[index],
        state,
        error: result,
        message: `第 ${index + 1} 步无法执行：${describeFailure(result)}`,
      };
    }
    state = result.state;
  }
  return {
    ok: isVictory(state, level),
    state,
    steps: actions.length,
    message: isVictory(state, level) ? '回放完成' : '回放走完了动作，但没有归位',
  };
}
