import { GameEngine } from './engine.js';
import type { LevelSpec } from './types.js';
import type { Action, GameState } from './types.js';

/**
 * Deterministic replay support. The simulation contains no randomness or
 * clock reads, so replaying the exact action log from the initial state must
 * reproduce every state byte-for-byte. The FNV-1a digest of the canonical
 * state JSON makes drift (or a tampered log) visible.
 */

export interface ReplayStep {
  index: number;
  action: Action;
  state: GameState;
}

export interface ReplayResult {
  states: GameState[];
  steps: ReplayStep[];
  finalDigest: string;
  solved: boolean;
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(',')}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  const body = keys
    .map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`)
    .join(',');
  return `{${body}}`;
}

export function canonicalize(state: GameState): string {
  return stableStringify(state);
}

/** 32-bit FNV-1a over the canonical state string, rendered as 8 hex digits. */
export function stateDigest(state: GameState): string {
  const text = canonicalize(state);
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    // 32-bit FNV prime, Math.imul keeps the multiplication in 32 bits.
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

/** Compact, URL-safe-ish action log encoding (one JSON array per line). */
export function encodeLog(actions: readonly Action[]): string {
  return actions.map((action) => JSON.stringify(action)).join('\n');
}

export function decodeLog(text: string): Action[] {
  const actions: Action[] = [];
  const lines = text.split('\n').map((line) => line.trim()).filter(Boolean);
  for (const line of lines) {
    actions.push(JSON.parse(line) as Action);
  }
  return actions;
}

/**
 * Replay an action log against a fresh engine. Any rejected action aborts the
 * replay — a valid log only ever contains accepted actions.
 */
export function replay(level: LevelSpec, actions: readonly Action[]): ReplayResult {
  const engine = new GameEngine(level);
  const initial = engine.getState();
  const states: GameState[] = [initial];
  const steps: ReplayStep[] = [];

  actions.forEach((action, index) => {
    const result = engine.apply(action);
    if (!result.ok) {
      throw new Error(
        `replay aborted at step ${index}: ${result.reason ?? 'unknown'} (${result.detail ?? ''})`,
      );
    }
    const state = engine.getState();
    states.push(state);
    steps.push({ index, action, state });
  });

  const finalState = engine.getState();
  return {
    states,
    steps,
    finalDigest: stateDigest(finalState),
    solved: engine.isSolved(finalState),
  };
}

/**
 * Cross-check that a live engine's current state matches a fresh replay of its
 * log. Used by the demo after every accepted action and by the test suite.
 */
export function assertDeterministic(
  level: LevelSpec,
  actions: readonly Action[],
  expected: GameState,
): void {
  const result = replay(level, actions);
  const replayed = result.states[result.states.length - 1]!;
  if (stateDigest(replayed) !== stateDigest(expected)) {
    throw new Error(
      'deterministic replay mismatch: the engine produced different states from the same action log',
    );
  }
}
