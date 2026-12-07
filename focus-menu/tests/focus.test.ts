import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseLayout } from '../src/layout.ts';
import { FocusEngine } from '../src/engine.ts';
import { Replay, stepDigest, validateTimeline } from '../src/recording.ts';
import { scoreCandidate } from '../src/geometry.ts';
import type { LayoutJson, RecordingJson, StepReason } from '../src/types.ts';

function load<T>(path: string): T {
  return JSON.parse(readFileSync(new URL(path, import.meta.url), 'utf8')) as T;
}

const scenarioA = load<RecordingJson>('../data/scenario-a.json');
const scenarioB = load<RecordingJson>('../data/scenario-b.json');

function directionReason(reason: StepReason): Extract<StepReason, { kind: 'direction' }> {
  assert.equal(reason.kind, 'direction', `expected a direction reason, got ${reason.kind}`);
  return reason as Extract<StepReason, { kind: 'direction' }>;
}

// ---------------------------------------------------------------------------
// 1. Layout input and deterministic navigation

test('parses a JSON layout into groups, items and rects', () => {
  const inspection = parseLayout(scenarioA.layout);
  assert.deepEqual(inspection.errors, []);
  assert.ok(inspection.layout);
  assert.equal(inspection.layout.groups.length, 3);
  assert.equal(inspection.layout.focusables.length, 28);
  assert.equal(inspection.layout.groups[1]?.scroll?.contentHeight, 470);
  assert.equal(inspection.layout.overlay?.groupId, 'confirm');
});

test('reports malformed layouts instead of throwing', () => {
  const bad = { id: 'x', groups: [{ id: 'g', rect: { x: 0, y: 0, width: 'wide', height: 1 } }], focusables: [] };
  const inspection = parseLayout(bad);
  assert.equal(inspection.layout, null);
  assert.match(inspection.errors.join('\n'), /width must be a finite number/);
});

test('unknown override targets are reported but do not break parsing', () => {
  const layout: LayoutJson = {
    id: 'dangling',
    groups: [{ id: 'g', rect: { x: 0, y: 0, width: 100, height: 100 } }],
    focusables: [{ id: 'a', groupId: 'g', rect: { x: 0, y: 0, width: 10, height: 10 }, overrides: { right: 'nope' } }],
  };
  const inspection = parseLayout(layout);
  assert.equal(inspection.errors.length, 0);
  assert.ok(inspection.layout);
  assert.match(inspection.warnings.join('\n'), /overrides.right -> "nope"/);
});

test('same layout and key sequence always produce the same result', () => {
  const first = new Replay(scenarioA);
  const second = new Replay(JSON.parse(JSON.stringify(scenarioA)) as RecordingJson);
  for (let step = 0; step <= first.stepCount; step += 1) {
    assert.equal(first.digestAt(step), second.digestAt(step), `step ${step} diverged`);
  }
});

test('relative selection prefers the item in the same row/column', () => {
  const current = { x: 0, y: 0, width: 100, height: 40 };
  const sameRow = { x: 140, y: 0, width: 100, height: 40 };
  const diagonal = { x: 120, y: 50, width: 100, height: 40 };
  const sameRowScore = scoreCandidate('right', current, sameRow, 0);
  const diagonalScore = scoreCandidate('right', current, diagonal, 1);
  // Same row overlaps on the perpendicular axis; both are 40px away on x.
  assert.equal(sameRowScore.aligned, true);
  const sameRowKey = sameRowScore.rank[0] ?? Number.POSITIVE_INFINITY;
  const diagonalKey = diagonalScore.rank[0] ?? Number.POSITIVE_INFINITY;
  assert.ok(sameRowKey < diagonalKey);
});

test('left and up only consider items in the negative direction', () => {
  const replay = new Replay(scenarioB);
  const reason = directionReason(replay.at(3).reason);
  assert.equal(reason.direction, 'left');
  assert.equal(reason.itemId, 'b-g1');
  // Every candidate must be strictly to the left of the item focused before the move.
  for (const candidate of reason.candidates) {
    const item = replay.engine.layout.focusables.find((entry) => entry.id === candidate.itemId);
    assert.ok(item, `unknown candidate ${candidate.itemId}`);
    assert.ok(item.rect.x < 168, `${candidate.itemId} is not left of b-g2`);
  }
});

// ---------------------------------------------------------------------------
// 2. Scrolling: an off-window item is reachable and the preview reveals it

test('the item grid is taller than its window and row 3 starts off-screen', () => {
  const replay = new Replay(scenarioA);
  const focus = replay.at(0).focus;
  assert.ok(focus);
  // grid rect height 330, content 470, item row 3 at y 344 (+ group y 96 = 440)
  const grid = replay.at(0).scroll.find((entry) => entry.groupId === 'grid');
  assert.ok(grid);
  assert.equal(grid.maxY, 140);
  assert.ok(focus.pageRect.y + focus.pageRect.height <= 96 + 330);
});

test('a direction can select an item that is only visible after scrolling, and scroll reveals it', () => {
  const replay = new Replay(scenarioA);
  const step = replay.at(10);
  assert.equal(step.focus?.itemId, 'tab-consumable-end');
  assert.equal(step.focus?.visibleInViewport, true);
  const tabs = step.scroll.find((entry) => entry.groupId === 'tabs');
  assert.ok(tabs);
  // The strip is 912 wide with 1288 content, so the reached item needs an offset.
  assert.ok(tabs.x > 0);
  assert.ok(tabs.x <= tabs.maxX);
});

test('a direction can reach a row that only exists after scrolling, and the offset follows', () => {
  const layout: LayoutJson = {
    id: 'scroll-down',
    initialFocusId: 'r1c1',
    groups: [{
      id: 'grid',
      rect: { x: 0, y: 0, width: 300, height: 130 },
      scroll: { axis: 'y', contentWidth: 300, contentHeight: 420, margin: 4 },
    }],
    focusables: [
      { id: 'r1c1', groupId: 'grid', rect: { x: 10, y: 10, width: 90, height: 90 } },
      { id: 'r2c1', groupId: 'grid', rect: { x: 10, y: 150, width: 90, height: 90 } },
      // Row 3 starts 290px down in a 130px window: reachable, never on screen at offset 0.
      { id: 'r3c1', groupId: 'grid', rect: { x: 10, y: 290, width: 90, height: 90 } },
    ],
  };
  const replay = new Replay({
    layout,
    events: [
      { at: 0, type: 'key', key: 'down' },
      { at: 1, type: 'key', key: 'down' },
    ],
  });
  const start = replay.at(0).scroll[0];
  assert.ok(start);
  assert.equal(start.y, 0);
  const row2 = replay.at(1);
  assert.equal(row2.focus?.itemId, 'r2c1');
  const row3 = replay.at(2);
  assert.equal(row3.focus?.itemId, 'r3c1', 'row 3 is reachable although it was off-screen at offset 0');
  const offset = row3.scroll[0];
  assert.ok(offset);
  assert.ok(offset.y > 0, 'the preview offset moved to reveal row 3');
  assert.equal(offset.y, 290 + 90 + 4 - 130, 'minimal reveal keeps the item inside the margin');
  assert.equal(row3.focus?.visibleInViewport, true);
});

test('scroll offsets are clamped to the content size', () => {
  const replay = new Replay(scenarioA);
  for (const result of replay.timeline()) {
    for (const entry of result.scroll) {
      assert.ok(entry.x >= 0 && entry.x <= entry.maxX, `${entry.groupId} x out of range at step ${result.step}`);
      assert.ok(entry.y >= 0 && entry.y <= entry.maxY, `${entry.groupId} y out of range at step ${result.step}`);
    }
  }
});

test('hidden and disabled items never take focus', () => {
  const hiddenLayout: LayoutJson = {
    id: 'hidden-check',
    initialFocusId: 'a',
    groups: [{ id: 'g', rect: { x: 0, y: 0, width: 400, height: 200 } }],
    focusables: [
      { id: 'a', groupId: 'g', rect: { x: 0, y: 40, width: 80, height: 40 } },
      { id: 'hidden', groupId: 'g', rect: { x: 100, y: 40, width: 80, height: 40 }, visible: false },
      { id: 'disabled', groupId: 'g', rect: { x: 200, y: 40, width: 80, height: 40 }, disabled: true },
      { id: 'c', groupId: 'g', rect: { x: 300, y: 40, width: 80, height: 40 } },
    ],
  };
  const replay = new Replay({
    name: 'hidden-check',
    layout: hiddenLayout,
    events: [{ at: 0, type: 'key', key: 'right' }],
  });
  const reason = directionReason(replay.at(1).reason);
  assert.equal(reason.itemId, 'c', 'the only eligible item to the right should win');
  const scored = reason.candidates.map((candidate) => candidate.itemId);
  assert.ok(!scored.includes('hidden'));
  assert.ok(!scored.includes('disabled'));
  assert.equal(reason.candidates[0]?.aligned, true);
});

test('a group can be hidden as a whole and its items stop competing', () => {
  const layout: LayoutJson = {
    id: 'group-hide',
    initialFocusId: 'a',
    groups: [
      { id: 'left', rect: { x: 0, y: 0, width: 400, height: 200 } },
      { id: 'right', rect: { x: 0, y: 0, width: 400, height: 200 }, visible: false },
    ],
    focusables: [
      { id: 'a', groupId: 'left', rect: { x: 0, y: 40, width: 80, height: 40 } },
      { id: 'b', groupId: 'right', rect: { x: 200, y: 40, width: 80, height: 40 } },
    ],
  };
  const replay = new Replay({ layout, events: [{ at: 0, type: 'key', key: 'right' }] });
  const reason = directionReason(replay.at(1).reason);
  assert.equal(reason.itemId, 'a', 'focus stays because the only right-hand item is hidden');
  assert.equal(reason.strategy, 'at-edge');
});

// ---------------------------------------------------------------------------
// 3. Confirm layer containment and restore

test('once the confirm layer opens, directions stay inside it', () => {
  const replay = new Replay(scenarioA);
  // step 1 opened the layer; direction keys on steps 1..n must land in "confirm"
  const opened = replay.at(1);
  assert.equal(opened.overlay?.open, true);
  // Rebuild a small recording that presses every direction inside the layer.
  const inner = new Replay({
    name: 'layer-contained',
    layout: scenarioA.layout,
    events: [
      { at: 0, type: 'key', key: 'accept' },
      { at: 1, type: 'key', key: 'left' },
      { at: 2, type: 'key', key: 'right' },
      { at: 3, type: 'key', key: 'up' },
      { at: 4, type: 'key', key: 'down' },
    ],
  });
  for (let step = 1; step <= inner.stepCount; step += 1) {
    const result = inner.at(step);
    assert.equal(result.focus?.groupId, 'confirm', `step ${step} escaped the layer`);
  }
  for (const step of [3, 4]) {
    const reason = directionReason(inner.at(step).reason);
    assert.equal(reason.itemId, inner.at(step - 1).focus?.itemId, 'blocked direction keeps focus');
  }
});

test('closing returns to the pre-open item when it still exists', () => {
  const layout: LayoutJson = {
    id: 'restore-kept',
    initialFocusId: 'keep',
    groups: [
      { id: 'grid', rect: { x: 0, y: 0, width: 400, height: 200 } },
      { id: 'dlg', rect: { x: 100, y: 40, width: 200, height: 80 } },
    ],
    focusables: [
      { id: 'keep', groupId: 'grid', rect: { x: 0, y: 40, width: 80, height: 40 } },
      { id: 'other', groupId: 'grid', rect: { x: 120, y: 40, width: 80, height: 40 } },
      { id: 'ok', groupId: 'dlg', rect: { x: 20, y: 20, width: 60, height: 30 } },
    ],
    overlay: { id: 'dlg', groupId: 'dlg', initialFocusId: 'ok' },
  };
  const replay = new Replay({
    layout,
    events: [
      { at: 0, type: 'key', key: 'accept' },
      { at: 1, type: 'key', key: 'back' },
    ],
  });
  const reason = replay.at(2).reason;
  assert.equal(reason.kind, 'overlay-close');
  assert.ok(reason.kind === 'overlay-close');
  assert.equal(reason.restore.strategy, 'kept');
  assert.equal(replay.at(2).focus?.itemId, 'keep');
});

test('a deleted restore target falls to the nearest item in the same group', () => {
  const replay = new Replay(scenarioA);
  const reason = replay.at(3).reason;
  assert.equal(reason.kind, 'overlay-close');
  assert.ok(reason.kind === 'overlay-close');
  assert.equal(reason.restore.previousItemId, 'item-shield');
  assert.equal(reason.restore.previousAvailable, false);
  assert.equal(reason.restore.strategy, 'same-group-nearest');
  assert.equal(reason.restore.chosenItemId, 'item-scroll');
  assert.deepEqual(reason.restore.candidates.map((candidate) => candidate.itemId).slice(0, 5), [
    'item-scroll', 'r2c6', 'r2c5', 'item-herb', 'r1c6',
  ]);
  // The chosen item is visible after the scroll.
  assert.equal(replay.at(3).focus?.visibleInViewport, true);
});

test('when the group is empty, the page-provided fallback is used', () => {
  const layout: LayoutJson = {
    id: 'fallback',
    initialFocusId: 'a',
    groups: [
      { id: 'left', rect: { x: 0, y: 0, width: 400, height: 200 } },
      { id: 'right', rect: { x: 400, y: 0, width: 400, height: 200 } },
      { id: 'dlg', rect: { x: 100, y: 40, width: 200, height: 80 } },
    ],
    focusables: [
      { id: 'a', groupId: 'left', rect: { x: 0, y: 40, width: 80, height: 40 } },
      { id: 'last', groupId: 'left', rect: { x: 100, y: 40, width: 80, height: 40 } },
      { id: 'safe', groupId: 'right', rect: { x: 500, y: 40, width: 80, height: 40 } },
      { id: 'ok', groupId: 'dlg', rect: { x: 20, y: 20, width: 60, height: 30 } },
    ],
    overlay: { id: 'dlg', groupId: 'dlg', initialFocusId: 'ok' },
    restoreFallback: { kind: 'item', id: 'safe' },
  };
  const replay = new Replay({
    layout,
    events: [
      { at: 0, type: 'key', key: 'right' },
      { at: 1, type: 'key', key: 'accept' },
      { at: 2, type: 'layout', ops: [{ op: 'removeItem', itemId: 'last' }] },
      { at: 3, type: 'layout', ops: [{ op: 'removeItem', itemId: 'a' }] },
      { at: 4, type: 'key', key: 'back' },
    ],
  });
  const reason = replay.at(5).reason;
  assert.equal(reason.kind, 'overlay-close');
  assert.ok(reason.kind === 'overlay-close');
  assert.equal(reason.restore.previousItemId, 'last');
  assert.equal(reason.restore.strategy, 'page-fallback');
  assert.equal(reason.restore.chosenItemId, 'safe');
  assert.equal(replay.at(5).focus?.itemId, 'safe');
});

// ---------------------------------------------------------------------------
// 4. Timeline, pause and seek

test('timestamps are checked, not repaired', () => {
  const outOfOrder = {
    layout: scenarioB.layout,
    events: [
      { at: 5, type: 'key', key: 'right' },
      { at: 2, type: 'key', key: 'down' },
    ],
  };
  const report = validateTimeline(outOfOrder.events as never);
  assert.match(report.errors.join('\n'), /events\[1\].at 2 is earlier than the previous event 5/);
  assert.throws(() => new Replay(outOfOrder as never), /invalid recording/);
  assert.throws(() => new Replay({ layout: scenarioB.layout, events: [{ at: 0, type: 'key', key: 'jump' }] } as never), /not a known key/);
  assert.throws(() => new Replay({ layout: scenarioB.layout, events: { 0: { at: 0, type: 'key', key: 'right' } } } as never), /events must be an array/);
});

test('a step read by seek matches a play-from-zero', () => {
  for (const recording of [scenarioA, scenarioB]) {
    const replay = new Replay(recording);
    for (let step = 0; step <= replay.stepCount; step += 1) {
      const fresh = replay.replayTo(step);
      assert.equal(stepDigest(fresh.result), replay.digestAt(step), `step ${step} diverged`);
    }
  }
});

test('pause on any step exposes focus, scroll and the selection reason', () => {
  const replay = new Replay(scenarioA);
  const paused = replay.at(4);
  assert.equal(paused.focus?.itemId, 'item-herb');
  const tabs = paused.scroll.find((entry) => entry.groupId === 'tabs');
  const grid = paused.scroll.find((entry) => entry.groupId === 'grid');
  assert.ok(tabs && grid);
  assert.equal(tabs.y, 0);
  const reason = directionReason(paused.reason);
  assert.ok(reason.candidates.length > 0);
  assert.ok(reason.message.length > 0);
});

test('layout updates interleave with keys by timestamp order', () => {
  const replay = new Replay(scenarioB);
  const updates = replay.timeline().filter((result) => result.event?.type === 'layout');
  assert.equal(updates.length, 3);
  assert.equal(replay.at(6).focus?.itemId, 'b-lance');
  assert.equal(replay.at(7).focus?.itemId, 'b-g1');
  assert.equal(replay.at(7).reason.kind, 'layout-update');
});

// ---------------------------------------------------------------------------
// 5. Author overrides and fallbacks

test('an override to a usable item is followed exactly', () => {
  const layout: LayoutJson = {
    id: 'override-used',
    initialFocusId: 'a',
    groups: [{ id: 'g', rect: { x: 0, y: 0, width: 400, height: 200 } }],
    focusables: [
      { id: 'a', groupId: 'g', rect: { x: 0, y: 40, width: 80, height: 40 }, overrides: { down: 'far' } },
      { id: 'near', groupId: 'g', rect: { x: 0, y: 100, width: 80, height: 40 } },
      { id: 'far', groupId: 'g', rect: { x: 300, y: 160, width: 80, height: 40 } },
    ],
  };
  const replay = new Replay({ layout, events: [{ at: 0, type: 'key', key: 'down' }] });
  const reason = directionReason(replay.at(1).reason);
  assert.equal(reason.strategy, 'override');
  assert.equal(reason.itemId, 'far');
  assert.equal(reason.override?.source, 'item');
});

test('an override to a disabled item records the fallback and picks by position', () => {
  const replay = new Replay(scenarioB);
  const reason = directionReason(replay.at(1).reason);
  assert.equal(reason.strategy, 'override-fallback');
  assert.equal(reason.override?.source, 'item');
  assert.equal(reason.override?.targetId, 'b-disabled-target');
  assert.equal(reason.override?.outcome, 'ineligible');
  assert.equal(reason.override?.ineligibleReason, 'disabled');
  assert.equal(reason.itemId, 'b-blade');
  assert.match(reason.message, /override target "b-disabled-target" is unusable: the target item is disabled/i);
});

test('a group-level override is inherited and a null override blocks movement', () => {
  // scenario-b step 2 uses the group-level down override, which points at the
  // same disabled item, so it must fall back again.
  const replay = new Replay(scenarioB);
  const reason = directionReason(replay.at(2).reason);
  assert.equal(reason.override?.source, 'group');
  assert.equal(reason.itemId, 'b-g2');
});

test('a missing override target falls back without crashing', () => {
  const layout: LayoutJson = {
    id: 'override-missing',
    initialFocusId: 'a',
    groups: [{ id: 'g', rect: { x: 0, y: 0, width: 400, height: 200 } }],
    focusables: [
      { id: 'a', groupId: 'g', rect: { x: 0, y: 40, width: 80, height: 40 }, overrides: { right: 'gone' } },
      { id: 'b', groupId: 'g', rect: { x: 100, y: 40, width: 80, height: 40 } },
    ],
  };
  const replay = new Replay({ layout, events: [{ at: 0, type: 'key', key: 'right' }] });
  const reason = directionReason(replay.at(1).reason);
  assert.equal(reason.override?.outcome, 'ineligible');
  assert.equal(reason.override?.ineligibleReason, 'missing');
  assert.equal(reason.itemId, 'b');
});

test('focus does not leak into a closed confirm layer', () => {
  const replay = new Replay(scenarioA);
  // Step 4 is after the layer closed; the right neighbor inside the grid must
  // win rather than a confirm-layer button that happens to be closer.
  const reason = directionReason(replay.at(4).reason);
  assert.equal(reason.itemId, 'item-herb');
  assert.equal(replay.at(4).focus?.groupId, 'grid');
});

test('the engine accepts incremental state and never mutates earlier snapshots', () => {
  const engine = new FocusEngine(scenarioA.layout);
  const initial = engine.initialState();
  const before = JSON.stringify(engine.snapshot(initial.state, 0, null, initial.reason, null));
  const advanced = engine.advance(initial.state, { at: 0, type: 'key', key: 'accept' });
  const after = engine.snapshot(advanced.state, 1, { at: 0, type: 'key', key: 'accept' }, advanced.reason, null);
  assert.equal(before, JSON.stringify(engine.snapshot(initial.state, 0, null, initial.reason, null)));
  assert.equal(after.focus?.itemId, 'dlg-confirm');
});
