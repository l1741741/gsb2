import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { runScenario, Simulation, ScenarioError } from '../src/engine.ts';
import { validateScenario } from '../src/validation.ts';
import { formatEventReport, formatPointReport } from '../src/report.ts';

const here = dirname(fileURLToPath(import.meta.url));
const fixturePath = resolve(here, '../fixtures/hand-timeline.json');
const fixtureRaw = JSON.parse(readFileSync(fixturePath, 'utf8')) as unknown;

function simulate(timePoints: number[]) {
  return runScenario(fixtureRaw, { timePoints });
}

/** Full report through the end of all scheduled events, independent of any snapshots. */
function simulateAll() {
  const validation = validateScenario(fixtureRaw);
  assert.notEqual(validation.scenario, null);
  const sim = new Simulation(validation.scenario!);
  sim.advanceTo(3000);
  return { events: [...sim.eventRecords], timePoints: [] };
}

// ---------------------------------------------------------------------------
// Case 1: expiry at 1500ms and a new source applied at the same millisecond.
// Hand calculation:
//   moveSpeed = 100 base +10 cloak +15 potion (independent group)
//   at 1499ms -> 110 ; at 1500ms cloak leaves first, then potion lands -> 115
// ---------------------------------------------------------------------------

test('hand case 1: expiry before apply at the same millisecond', () => {
  const result = simulate([1499, 1500, 1501]);
  const boundary = result.events.filter((record) => record.at === 1500);
  assert.deepEqual(boundary.map((record) => record.phase), ['expire', 'apply', 'tick']);
  assert.equal(boundary[0]!.removedLayers[0]!.layerId, 'L1');
  assert.equal(boundary[0]!.attributesAfter['moveSpeed'], 100);
  assert.equal(boundary[1]!.addedLayers[0]!.layerId, 'L6');
  assert.equal(boundary[1]!.attributesAfter['moveSpeed'], 115);
  assert.deepEqual(result.timePoints[0]!.attributes, { moveSpeed: 110, attack: 61, armor: 0 });
  assert.deepEqual(result.timePoints[1]!.attributes, { moveSpeed: 115, attack: 61, armor: 0 });
  assert.deepEqual(result.timePoints[2]!.attributes, { moveSpeed: 115, attack: 61, armor: 0 });
});

test('hand case 1: potion never lands before cloak expiry at 1499ms', () => {
  const result = simulateAll();
  const potionApply = result.events.find((record) => record.eventId === 'E6');
  assert.equal(potionApply?.at, 1500);
  const potionAdded = result.events.find((record) => record.addedLayers.some((layer) => layer.layerId === 'L6'));
  assert.equal(potionAdded?.at, 1500);
  // Nothing adds L6 before 1500ms.
  assert.deepEqual(
    result.events.filter((record) => record.addedLayers.some((layer) => layer.layerId === 'L6')).map((record) => record.at),
    [1500],
  );
});

// ---------------------------------------------------------------------------
// Case 2: the strongest layer ends while the runner-up is still active.
// Hand calculation (strongest/attack group):
//   0..999ms     major(rank 2) selected, attack = 50 + 30 = 80
//   1000..1499	 major expired; minor(rank 1) still alive -> attack = 50 + 11 = 61
// ---------------------------------------------------------------------------

test('hand case 2: strongest expires and the runner-up takes over immediately', () => {
  const result = simulate([999, 1000, 1499]);
  assert.equal(result.timePoints[0]!.attributes['attack'], 80);
  assert.deepEqual(result.timePoints[0]!.groups[1]!.selectedLayerIds, ['L3']);
  assert.deepEqual(result.timePoints[0]!.groups[1]!.suppressedLayerIds, ['L4']);
  assert.equal(result.timePoints[1]!.attributes['attack'], 61);
  assert.deepEqual(result.timePoints[1]!.groups[1]!.selectedLayerIds, ['L4']);
  assert.deepEqual(result.timePoints[1]!.groups[1]!.suppressedLayerIds, []);
  const expire = result.events.find((record) => record.phase === 'expire' && record.at === 1000)!;
  assert.equal(expire.removedLayers[0]!.layerId, 'L3');
  assert.equal(expire.auditAfter.contributions['attack']![0]!.layer.layerId, 'L4');
  assert.equal(result.timePoints[2]!.attributes['attack'], 61);
});

// ---------------------------------------------------------------------------
// Case 3: a clear event between two periodic ticks.
// Hand calculation (haste group, 300ms period, cleared at 450ms):
//   ticks at 300ms only; 600ms would be next but the layer is cleared at 450ms.
// ---------------------------------------------------------------------------

test('hand case 3: clear lands between two periodic ticks', () => {
  const result = simulate([300, 449, 450, 600]);
  const hasteTicks = result.events.filter(
    (record) => record.phase === 'tick' && record.tick?.layer.effectId === 'haste',
  );
  assert.deepEqual(hasteTicks.map((record) => record.at), [300], 'no tick at 600ms after the clear');
  assert.equal(result.timePoints[0]!.attributes['armor'], 20);
  assert.equal(result.timePoints[1]!.attributes['armor'], 20, 'still active at 449ms');
  assert.equal(result.timePoints[2]!.attributes['armor'], 0, 'cleared at 450ms');
  assert.equal(result.timePoints[3]!.attributes['armor'], 0);
  const clear = result.events.find((record) => record.phase === 'clear')!;
  assert.equal(clear.eventId, 'E5');
  assert.equal(clear.at, 450);
  assert.equal(clear.removedLayers.length, 1);
  assert.equal(clear.removedLayers[0]!.layerId, 'L5');
});

// ---------------------------------------------------------------------------
// Full report fixture used by docs/hand-timeline.md.
// ---------------------------------------------------------------------------

test('the documented event order matches the fixture', () => {
  const result = simulateAll();
  const summary = result.events.map((record) => `${record.at}:${record.phase}:${record.eventId ?? record.tick?.layer.layerId ?? '-'}`);
  assert.deepEqual(summary, [
    '0:apply:E0',
    '0:apply:E1',
    '0:apply:E2',
    '0:apply:E3',
    '0:apply:E4',
    '300:tick:L5',
    '450:clear:E5',
    '500:tick:L1',
    '750:tick:L2',
    '1000:expire:-',
    '1000:tick:L1',
    '1500:expire:-',
    '1500:apply:E6',
    '1500:tick:L2',
    '2000:expire:-',
    '2500:expire:-',
    '2700:expire:-',
  ]);
});

test('hand case 1 attribute history across the boundary', () => {
  const result = simulate([0, 500, 1000, 1500, 2000, 2700]);
  const samples = result.timePoints.map((snapshot) => `${snapshot.at}:${snapshot.attributes['moveSpeed']}`);
  assert.deepEqual(samples, ['0:110', '500:110', '1000:110', '1500:115', '2000:115', '2700:100']);
});

test('the fixture produces exactly one periodic tick on haste and no post-clear tick', () => {
  const result = simulate([600]);
  const armorTicks = result.events.filter((record) => record.phase === 'tick' && record.tick!.layer.effectId === 'haste');
  assert.equal(armorTicks.length, 1);
});

// ---------------------------------------------------------------------------
// Report formatting contracts
// ---------------------------------------------------------------------------

test('event report names layers in removed/added/refreshed lines and selected state', () => {
  const result = simulateAll();
  const text = formatEventReport(result, { title: 'hand timeline' });
  assert.match(text, /expired cloak\[L1\]/);
  assert.match(text, /removed   L5 haste "疾行" group=haste source=boots/);
  assert.match(text, /selected  L1, L2, L3/);
  assert.match(text, /suppressed L4/);
  assert.match(text, /contributions:/);
  assert.match(text, /attack: L3\(major\/elixir\) \+30 => 80/);
});

test('point report shows remaining time, next tick and stack counts', () => {
  const result = simulate([449]);
  const text = formatPointReport(result, { timePoints: [449] });
  assert.match(text, /-- t=449ms --/);
  assert.match(text, /next tick: 500ms L1 cloak\/cloak/);
  assert.match(text, /remaining=1051ms/);
  assert.match(text, /stacks: minor\/scroll = 1\/1/);
});

test('point report says nothing when no time points were requested', () => {
  const result = simulate([]);
  const text = formatPointReport(result, { timePoints: [] });
  assert.match(text, /no time points requested/);
});

// ---------------------------------------------------------------------------
// Direct-engine checks used by the docs
// ---------------------------------------------------------------------------

test('advanceTo in many small steps matches the documented one-jump order', () => {
  const validation = validateScenario(fixtureRaw);
  const sim = new Simulation(validation.scenario!);
  const produced = [];
  for (let time = 0; time <= 2800; time += 1) produced.push(...sim.advanceTo(time));
  const oneJump = simulate([2800]);
  assert.deepEqual(
    produced.map((record) => `${record.at}:${record.phase}:${record.seq}`),
    oneJump.events.map((record) => `${record.at}:${record.phase}:${record.seq}`),
  );
});

test('an invalid fixture is rejected with a diagnostic, not a crash', () => {
  assert.throws(
    () => runScenario({ baseAttributes: {}, groups: [], effects: [], events: [{ kind: 'apply', at: 5, effectId: 'ghost' }] }),
    (error: unknown) => error instanceof ScenarioError,
  );
});

test('time points filter snapshots but not the event work sheet', () => {
  // Asking only for 100ms must still list every later expiry in the event report.
  const result = simulate([100]);
  assert.equal(result.timePoints.length, 1);
  const lastExpiry = result.events.filter((record) => record.phase === 'expire').at(-1)!;
  assert.equal(lastExpiry.at, 2700);
  assert.equal(result.events.length, 17);
});

test('a requested time point still reflects that instant even when later events run', () => {
  const early = simulate([1500]);
  assert.equal(early.timePoints[0]!.attributes['moveSpeed'], 115);
  assert.equal(early.events.length, 17, 'full report runs past 1500ms');
  // The same snapshot is available from a simulation that has advanced beyond it.
  const validation = validateScenario(fixtureRaw);
  const sim = new Simulation(validation.scenario!);
  sim.advanceToEnd();
  assert.deepEqual(sim.snapshot(1500), early.timePoints[0]);
});
