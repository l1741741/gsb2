import test from 'node:test';
import assert from 'node:assert/strict';

import { applyAction, createState, isVictory, normalizeLevel, serializeState } from '../src/engine.js';
import { replayActions, Session } from '../src/session.js';
import { LEVELS, PIVOT_SCENARIO } from '../src/levels.js';

function levelFrom(raw) {
  return normalizeLevel(raw);
}

function campaignLevel(index = 0) {
  return levelFrom(LEVELS[index]);
}

test('session undo restores the exact prior state including turn and grips', () => {
  const level = campaignLevel(0);
  const session = new Session(level);
  const solution = level.solution;
  assert.ok(solution && solution.length >= 2, 'level needs a stored solution');
  const opening = serializeState(session.state);
  const snapshots = [opening];
  for (let i = 0; i < solution.length; i += 1) {
    const result = session.perform(solution[i]);
    assert.ok(result.ok, `step ${i + 1} should apply`);
    snapshots.push(serializeState(session.state));
  }
  assert.equal(session.state.won, true);

  for (let i = solution.length - 1; i >= 0; i -= 1) {
    assert.equal(session.undo(), true);
    assert.equal(serializeState(session.state), snapshots[i]);
  }
  assert.equal(session.state.won, false);
  assert.equal(session.undo(), false);
});

test('session undo unwinds a handoff and its counter', () => {
  const level = levelFrom({
    id: 'handoff-session',
    radius: 4,
    blocked: [],
    workers: [
      { name: '甲', cell: [1, 0], grip: 'head' },
      { name: '乙', cell: [0, 1] },
    ],
    beam: { cells: [[0, 0], [-1, 0], [-2, 0]], nose: [0, 0] },
    target: { cells: [[2, 0], [1, 0], [0, 0]], nose: [2, 0] },
  });
  const session = new Session(level);
  const opening = serializeState(session.state);
  const result = session.perform({ type: 'handoff', from: 0, to: 1, end: 'head' });
  assert.ok(result.ok);
  assert.equal(session.state.handoffs, 1);
  assert.equal(session.undo(), true);
  assert.equal(session.state.handoffs, 0);
  assert.equal(serializeState(session.state), opening);
});

test('a rejected action does not create an undo step', () => {
  const level = campaignLevel(0);
  const session = new Session(level);
  assert.ok(session.perform({ type: 'release', worker: 0, end: 'head' }).ok);
  assert.ok(session.perform({ type: 'release', worker: 1, end: 'tail' }).ok);
  const historyDepth = session.history.length;
  const refused = session.perform({ type: 'translate', dir: 0 });
  assert.equal(refused.ok, false);
  assert.equal(session.history.length, historyDepth);
  assert.equal(session.actions.length, historyDepth);
});

test('restart returns to the level opening state', () => {
  const level = campaignLevel(1);
  const session = new Session(level);
  for (let i = 0; i < 2; i += 1) assert.ok(session.perform({ type: 'translate', dir: 1 }).ok);
  session.restart();
  assert.deepEqual(session.state, createState(level));
  assert.deepEqual(session.actions, []);
  assert.equal(session.canUndo(), false);
});

test('replay of a recorded action list reproduces the winning state', () => {
  const level = campaignLevel(0);
  const session = new Session(level);
  for (const action of level.solution ?? []) {
    const result = session.perform(action);
    assert.ok(result.ok, `${JSON.stringify(action)} should apply`);
  }
  const recorded = [...session.actions];
  const replay = replayActions(level, recorded);
  assert.equal(replay.ok, true);
  assert.equal(replay.state.won, true);
  assert.equal(serializeState(replay.state), serializeState(session.state));
});

test('replay reports the exact step that no longer applies', () => {
  const level = campaignLevel(0);
  const broken = [
    { type: 'translate', dir: 0 },
    { type: 'teleport', dir: 0 },
    { type: 'translate', dir: 0 },
  ];
  const result = replayActions(level, broken);
  assert.equal(result.ok, false);
  assert.equal(result.index, 1);
  assert.match(result.message, /第 2 步/);
});

test('replay that runs out of actions without winning is reported as a miss', () => {
  const level = campaignLevel(0);
  const result = replayActions(level, [{ type: 'translate', dir: 0 }]);
  assert.equal(result.ok, false);
  assert.equal(result.state.won, false);
  assert.match(result.message, /没有归位/);
});

test('session replay can run after a completed game', () => {
  const level = campaignLevel(0);
  const session = new Session(level);
  for (const action of level.solution ?? []) {
    assert.ok(session.perform(action).ok);
  }
  assert.equal(session.won, true);
  const replay = session.replay();
  assert.equal(replay.ok, true);
  assert.equal(session.won, true);
  assert.equal(session.actions.length, (level.solution ?? []).length);
});

test('the pivot scenario cannot be solved by translation alone', () => {
  const level = levelFrom(PIVOT_SCENARIO);
  const start = createState(level);
  // Exhaustively try pure translations up to 5 steps. The target has the same
  // footprint with the nose reversed, so no pure translation can win.
  function search(state, depth) {
    if (isVictory(state, level)) return true;
    if (depth === 0) return false;
    for (let dir = 0; dir < 6; dir += 1) {
      const result = applyAction(level, state, { type: 'translate', dir });
      if (result.ok && search(result.state, depth - 1)) return true;
    }
    return false;
  }
  assert.equal(search(start, 5), false);
});
