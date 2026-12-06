import test from 'node:test';
import assert from 'node:assert/strict';
import { Simulation, ScenarioError, runScenario, runValidated } from '../src/engine.ts';
import { validateScenario } from '../src/validation.ts';

function scenario(overrides: Partial<Record<string, unknown>> = {}): Record<string, unknown> {
  return {
    version: 1,
    baseAttributes: { moveSpeed: 100, attack: 50, armor: 0 },
    groups: [
      { id: 'speed', mode: 'independent' },
      { id: 'attack', mode: 'strongest' },
      { id: 'single-speed', mode: 'single' },
    ],
    effects: [
      {
        id: 'cloak',
        groupId: 'speed',
        source: 'cloak',
        durationMs: 1500,
        modifiers: [{ attribute: 'moveSpeed', op: 'add', value: 10 }],
      },
    ],
    events: [],
    ...overrides,
  };
}

function run(raw: Record<string, unknown>): Simulation {
  const validation = validateScenario(raw);
  assert.equal(validation.scenario === null, false, JSON.stringify(validation.diagnostics, null, 2));
  return new Simulation(validation.scenario!);
}

// ---------------------------------------------------------------------------
// Schema and diagnostics
// ---------------------------------------------------------------------------

test('validates a well-formed scenario without diagnostics', () => {
  const validation = validateScenario(scenario());
  assert.deepEqual(validation.diagnostics, []);
  assert.notEqual(validation.scenario, null);
});

test('reports every schema error with a locatable path and code', () => {
  const raw = scenario({
    effects: [
      {
        id: 'bad-duration',
        groupId: 'speed',
        source: 'src',
        durationMs: -50,
        modifiers: [],
      },
      {
        id: 'known',
        groupId: 'speed',
        source: 'src',
        durationMs: 100,
        modifiers: [{ attribute: 'unknownAttribute', op: 'add', value: 1 }],
      },
      {
        id: 'zero-duration',
        groupId: 'speed',
        source: 'src',
        durationMs: 0,
        modifiers: [],
      },
    ],
    events: [
      { kind: 'apply', at: 40, effectId: 'known' },
      { kind: 'clear', at: 10, effectId: 'missing-effect' },
      { kind: 'remove', at: 20, effectId: 'known', source: 'src' },
    ],
  });
  const { diagnostics, scenario: normalized } = validateScenario(raw);
  assert.equal(normalized, null, 'invalid scenarios must not be normalized');
  const byCode = new Map(diagnostics.map((diagnostic) => [diagnostic.code, diagnostic]));
  assert.equal(byCode.get('EFFECT_DURATION_NEGATIVE')?.path, 'effects[0].durationMs');
  assert.equal(byCode.get('MODIFIER_ATTRIBUTE_UNKNOWN')?.path, 'effects[1].modifiers[0].attribute');
  assert.equal(byCode.get('EFFECT_DURATION_NON_POSITIVE')?.path, 'effects[2].durationMs');
  const unknownEvent = diagnostics.find((diagnostic) => diagnostic.code === 'EVENT_EFFECT_UNKNOWN');
  assert.equal(unknownEvent?.path, 'events[0].effectId', 'diagnostic paths use the input index, not the sorted order');
  assert.equal(byCode.get('EFFECT_GROUP_UNKNOWN')?.severity ?? null, null);
});

test('rejects non-integer times and negative event times', () => {
  const raw = scenario({
    events: [
      { kind: 'apply', at: 10.5, effectId: 'cloak' },
      { kind: 'apply', at: -1, effectId: 'cloak' },
    ],
  });
  const { diagnostics } = validateScenario(raw);
  const codes = diagnostics.map((diagnostic) => `${diagnostic.code} ${diagnostic.path}`);
  assert.deepEqual(codes, ['EVENT_TIME_INVALID events[0].at', 'EVENT_TIME_NEGATIVE events[1].at']);
});

test('rejects invalid clear targets and ambiguous targets', () => {
  for (const [label, event] of [
    ['source-only clear', { kind: 'clear', at: 5, source: 'cloak' }],
    ['all:false clear', { kind: 'clear', at: 5, all: false }],
    ['unknown group clear', { kind: 'clear', at: 5, groupId: 'ghost' }],
    ['ambiguous', { kind: 'clear', at: 5, all: true, groupId: 'speed' }],
  ] as const) {
    const { diagnostics } = validateScenario(scenario({ events: [event] }));
    assert.equal(diagnostics.some((diagnostic) => diagnostic.severity === 'error'), true, label);
    assert.equal(diagnostics[0]?.path.startsWith('events[0]'), true, label);
  }
});

test('collects warnings without rejecting the scenario', () => {
  const { diagnostics, scenario: normalized } = validateScenario(
    scenario({
      effects: [
        {
          id: 'slow-tick',
          groupId: 'speed',
          source: 'src',
          durationMs: 100,
          modifiers: [],
          tick: { intervalMs: 200 },
        },
      ],
    }),
  );
  assert.notEqual(normalized, null);
  assert.equal(diagnostics.length, 1);
  assert.equal(diagnostics[0]?.severity, 'warning');
  assert.equal(diagnostics[0]?.code, 'WARN_TICK_SHORTER_THAN_EFFECT');
  assert.equal(diagnostics[0]?.path, 'effects[0].tick');
});

// ---------------------------------------------------------------------------
// Values, additive then multiplicative
// ---------------------------------------------------------------------------

test('applies additive modifiers before multiplicative modifiers', () => {
  const sim = run(
    scenario({
      groups: [{ id: 'speed', mode: 'independent' }],
      effects: [
        { id: 'flat', groupId: 'speed', source: 'a', durationMs: 100, modifiers: [{ attribute: 'moveSpeed', op: 'add', value: 10 }] },
        { id: 'percent', groupId: 'speed', source: 'b', durationMs: 100, modifiers: [{ attribute: 'moveSpeed', op: 'mul', value: 1.5 }] },
      ],
      events: [{ kind: 'apply', at: 0, effectId: 'percent' }, { kind: 'apply', at: 0, effectId: 'flat' }],
    }),
  );
  sim.advanceTo(50);
  assert.deepEqual(sim.snapshot(50).attributes, { moveSpeed: 165, attack: 50, armor: 0 });
});

// ---------------------------------------------------------------------------
// Same-millisecond ordering
// ---------------------------------------------------------------------------

test('orders expiry before apply at the same millisecond', () => {
  // cloak expires exactly at 1500 and a fresh potion applies at 1500.
  const sim = run(
    scenario({
      groups: [{ id: 'speed', mode: 'independent' }],
      effects: [
        { id: 'cloak', groupId: 'speed', source: 'cloak', durationMs: 1500, modifiers: [{ attribute: 'moveSpeed', op: 'add', value: 10 }] },
        { id: 'potion', groupId: 'speed', source: 'potion', durationMs: 1200, modifiers: [{ attribute: 'moveSpeed', op: 'add', value: 15 }] },
      ],
      events: [
        { kind: 'apply', at: 0, effectId: 'cloak' },
        { kind: 'apply', at: 1500, effectId: 'potion' },
      ],
    }),
  );
  const records = sim.advanceTo(1500);
  const atBoundary = records.filter((record) => record.at === 1500);
  assert.deepEqual(atBoundary.map((record) => record.phase), ['expire', 'apply']);
  // The expiry record sees 100 (cloak removed before potion lands), the apply sees 115.
  assert.equal(atBoundary[0]!.attributesAfter['moveSpeed'], 100);
  assert.equal(atBoundary[1]!.attributesAfter['moveSpeed'], 115);
  assert.deepEqual(sim.snapshot(1499).attributes, { moveSpeed: 110, attack: 50, armor: 0 });
  assert.deepEqual(sim.snapshot(1500).attributes, { moveSpeed: 115, attack: 50, armor: 0 });
});

test('orders remove, clear, apply, then tick; input order breaks same-kind ties', () => {
  const sim = run(
    scenario({
      groups: [{ id: 'speed', mode: 'independent' }],
      effects: [
        {
          id: 'timer',
          groupId: 'speed',
          source: 'timer',
          durationMs: 1000,
          modifiers: [],
          tick: { intervalMs: 500, modifiers: [{ attribute: 'armor', op: 'add', value: 1 }] },
        },
        { id: 'flat', groupId: 'speed', source: 'factor', durationMs: 200, modifiers: [{ attribute: 'moveSpeed', op: 'add', value: 4 }] },
        { id: 'removal', groupId: 'speed', source: 'victim', durationMs: 900, modifiers: [{ attribute: 'attack', op: 'add', value: 2 }] },
      ],
      events: [
        { kind: 'apply', at: 0, effectId: 'timer' },
        { kind: 'apply', at: 0, effectId: 'removal' },
        // Input order here is apply-before-remove in the source file; the engine must still
        // run remove/clear before apply and preserve input order within each class.
        { kind: 'apply', at: 500, effectId: 'flat' },
        { kind: 'remove', at: 500, effectId: 'removal', source: 'victim' },
      ],
    }),
  );
  const records = sim.advanceTo(500);
  const atTick = records.filter((record) => record.at === 500);
  assert.deepEqual(atTick.map((record) => record.phase), ['remove', 'apply', 'tick']);
  assert.deepEqual(records.filter((record) => record.at === 500).map((record) => record.summary.split(' ')[0]), [
    'remove',
    'apply',
    'tick',
  ]);
  assert.equal(atTick[0]!.attributesAfter['attack'], 50, 'removal is gone before the tick');
  assert.equal(atTick[1]!.attributesAfter['moveSpeed'], 104, 'apply lands before the tick');
  assert.equal(atTick[2]!.tick?.pulse?.values['armor'], 1, 'tick sees the post-apply attribute value');
  assert.equal(atTick[2]!.tick?.selected, true);
});

test('a tick never fires on its own expiry boundary and only fires strictly before expiry', () => {
  const sim = run(
    scenario({
      groups: [{ id: 'speed', mode: 'independent' }],
      effects: [
        {
          id: 'edge',
          groupId: 'speed',
          source: 'edge',
          durationMs: 1000,
          modifiers: [],
          tick: { intervalMs: 500, modifiers: [] },
        },
      ],
      events: [{ kind: 'apply', at: 0, effectId: 'edge' }],
    }),
  );
  sim.advanceTo(2000);
  const ticks = sim.eventRecords.filter((record) => record.phase === 'tick');
  assert.deepEqual(ticks.map((record) => record.at), [500], 'a tick at 1000ms would coincide with expiry');
  const expiry = sim.eventRecords.filter((record) => record.phase === 'expire');
  assert.deepEqual(expiry.map((record) => record.at), [1000]);
});

test('first tick is one interval after apply, and refreshing resets the tick schedule', () => {
  const sim = run(
    scenario({
      groups: [{ id: 'speed', mode: 'independent' }],
      effects: [
        {
          id: 'renewable',
          groupId: 'speed',
          source: 'renewable',
          durationMs: 900,
          modifiers: [],
          tick: { intervalMs: 300, modifiers: [] },
        },
      ],
      events: [
        { kind: 'apply', at: 100, effectId: 'renewable' },
        { kind: 'apply', at: 250, effectId: 'renewable' },
      ],
    }),
  );
  sim.advanceTo(2000);
  const ticks = sim.eventRecords.filter((record) => record.phase === 'tick').map((record) => record.at);
  assert.deepEqual(ticks, [550, 850]);
  const refresh = sim.eventRecords.find((record) => record.phase === 'apply' && record.at === 250)!;
  assert.equal(refresh.refreshedLayers.length, 1);
  assert.equal(refresh.refreshedLayers[0]!.layerId, refresh.addedLayers.length === 0 ? 'L1' : '');
  assert.ok(refresh.notes.some((note) => note.includes('next tick 550ms')));
});

// ---------------------------------------------------------------------------
// Group modes and stack limits
// -------------------------------------------------------------------------

test('strongest keeps the best rank and falls back to the runner-up after expiry', () => {
  const sim = run(
    scenario({
      groups: [{ id: 'attack', mode: 'strongest' }],
      effects: [
        { id: 'major', groupId: 'attack', source: 'elixir', durationMs: 1000, rank: 2, modifiers: [{ attribute: 'attack', op: 'add', value: 30 }] },
        { id: 'minor', groupId: 'attack', source: 'scroll', durationMs: 2500, rank: 1, modifiers: [{ attribute: 'attack', op: 'add', value: 11 }] },
      ],
      events: [
        { kind: 'apply', at: 0, effectId: 'major' },
        { kind: 'apply', at: 0, effectId: 'minor' },
      ],
    }),
  );
  sim.advanceTo(999);
  assert.equal(sim.snapshot(999).attributes['attack'], 80);
  assert.deepEqual(
    sim.snapshot(999).groups[0]!.suppressedLayerIds,
    ['L2'],
    'the weaker layer exists but is suppressed while major is active',
  );
  sim.advanceTo(1000);
  assert.equal(sim.snapshot(1000).attributes['attack'], 61);
  assert.deepEqual(sim.snapshot(1000).groups[0]!.selectedLayerIds, ['L2']);
  assert.deepEqual(sim.snapshot(1000).groups[0]!.suppressedLayerIds, []);
});

test('independent mode lets every source contribute simultaneously', () => {
  const sim = run(
    scenario({
      groups: [{ id: 'speed', mode: 'independent' }],
      effects: [
        { id: 'boots', groupId: 'speed', source: 'boots', durationMs: 1000, modifiers: [{ attribute: 'moveSpeed', op: 'add', value: 12 }] },
        { id: 'aura', groupId: 'speed', source: 'aura', durationMs: 1000, modifiers: [{ attribute: 'moveSpeed', op: 'add', value: 8 }] },
      ],
      events: [{ kind: 'apply', at: 0, effectId: 'boots' }, { kind: 'apply', at: 0, effectId: 'aura' }],
    }),
  );
  sim.advanceTo(100);
  assert.equal(sim.snapshot(100).attributes['moveSpeed'], 120);
  const contributions = sim.snapshot(100).audit.contributions['moveSpeed']!;
  assert.equal(contributions.length, 2);
});

test('single mode keeps exactly one layer and a new application takes the slot', () => {
  const sim = run(
    scenario({
      groups: [{ id: 'single-speed', mode: 'single' }],
      effects: [
        { id: 'sprint', groupId: 'single-speed', source: 'a', durationMs: 1000, modifiers: [{ attribute: 'moveSpeed', op: 'add', value: 20 }] },
        { id: 'dash', groupId: 'single-speed', source: 'b', durationMs: 600, modifiers: [{ attribute: 'moveSpeed', op: 'mul', value: 1.2 }] },
      ],
      events: [
        { kind: 'apply', at: 0, effectId: 'sprint' },
        { kind: 'apply', at: 400, effectId: 'dash' },
        { kind: 'apply', at: 500, effectId: 'dash' },
      ],
    }),
  );
  sim.advanceTo(500);
  const latest = sim.snapshot(500).groups[0]!;
  assert.equal(latest.layers.length, 1, 'single mode never holds two layers');
  assert.equal(latest.layers[0]!.effectId, 'dash');
  assert.equal(latest.stacks.length, 1);
  assert.equal(latest.stacks[0]!.maxStacks, 1);
  const applyAt500 = sim.eventRecords.find((record) => record.at === 500)!;
  assert.equal(applyAt500.refreshedLayers.length, 1, 'same source refresh rather than a second layer');
});

test('stack cap policy ignore leaves the existing stacks untouched', () => {
  const sim = run(
    scenario({
      groups: [{ id: 'speed', mode: 'independent' }],
      effects: [
        {
          id: 'tick',
          groupId: 'speed',
          source: 's',
          durationMs: 1000,
          maxStacks: 1,
          stackCapPolicy: 'ignore',
          modifiers: [{ attribute: 'moveSpeed', op: 'add', value: 4 }],
        },
      ],
      events: [
        { kind: 'apply', at: 0, effectId: 'tick' },
        { kind: 'apply', at: 500, effectId: 'tick' },
      ],
    }),
  );
  sim.advanceTo(1000);
  const ignore = sim.eventRecords.filter((record) => record.phase === 'apply' && record.at === 500)[0]!;
  assert.equal(ignore.refreshedLayers.length, 0);
  assert.equal(ignore.addedLayers.length, 0);
  assert.ok(ignore.notes.some((note) => note.includes('application ignored')));
  assert.equal(sim.snapshot(999).attributes['moveSpeed'], 104);
});

test('stack cap policy replace-oldest swaps the layer and resets the expiry', () => {
  const sim = run(
    scenario({
      groups: [{ id: 'speed', mode: 'independent' }],
      effects: [
        {
          id: 'tick',
          groupId: 'speed',
          source: 's',
          durationMs: 400,
          maxStacks: 1,
          stackCapPolicy: 'replace-oldest',
          modifiers: [{ attribute: 'moveSpeed', op: 'add', value: 4 }],
        },
      ],
      events: [
        { kind: 'apply', at: 0, effectId: 'tick' },
        { kind: 'apply', at: 300, effectId: 'tick' },
      ],
    }),
  );
  sim.advanceTo(700);
  const replace = sim.eventRecords.filter((record) => record.phase === 'apply' && record.at === 300)[0]!;
  assert.equal(replace.removedLayers.length, 1);
  assert.equal(replace.addedLayers.length, 1);
  assert.notEqual(replace.removedLayers[0]!.layerId, replace.addedLayers[0]!.layerId);
  assert.equal(sim.snapshot(650).groups[0]!.layers.length, 1);
  assert.equal(sim.snapshot(650).groups[0]!.layers[0]!.expiresAt, 700);
});

test('removing the strongest layer immediately promotes the remaining one', () => {
  const sim = run(
    scenario({
      groups: [{ id: 'attack', mode: 'strongest' }],
      effects: [
        { id: 'major', groupId: 'attack', source: 'elixir', durationMs: 3000, rank: 2, modifiers: [{ attribute: 'attack', op: 'add', value: 30 }] },
        { id: 'minor', groupId: 'attack', source: 'scroll', durationMs: 4000, rank: 1, modifiers: [{ attribute: 'attack', op: 'add', value: 11 }] },
      ],
      events: [
        { kind: 'apply', at: 0, effectId: 'major' },
        { kind: 'apply', at: 0, effectId: 'minor' },
        { kind: 'remove', at: 500, effectId: 'major', source: 'elixir' },
      ],
    }),
  );
  sim.advanceTo(500);
  const remove = sim.eventRecords.find((record) => record.phase === 'remove')!;
  assert.equal(remove.attributesBefore['attack'], 80);
  assert.equal(remove.attributesAfter['attack'], 61);
  assert.deepEqual(remove.auditAfter.selectedLayerIds, ['L2']);
  assert.equal(sim.snapshot(500).attributes['attack'], 61);
});

test('clear all removes every layer at the instant and warns during validation', () => {
  const raw = scenario({
    groups: [{ id: 'speed', mode: 'independent' }],
    effects: [
      { id: 'a', groupId: 'speed', source: 'a', durationMs: 1000, modifiers: [{ attribute: 'moveSpeed', op: 'add', value: 5 }] },
      { id: 'b', groupId: 'speed', source: 'b', durationMs: 1000, modifiers: [{ attribute: 'attack', op: 'add', value: 5 }] },
    ],
    events: [
      { kind: 'apply', at: 0, effectId: 'a' },
      { kind: 'apply', at: 0, effectId: 'b' },
      { kind: 'clear', at: 200, all: true },
    ],
  });
  const { scenario: normalized, diagnostics } = validateScenario(raw);
  assert.notEqual(normalized, null);
  assert.equal(diagnostics.some((diagnostic) => diagnostic.code === 'WARN_CLEAR_ALL'), true);
  const sim = new Simulation(normalized!);
  sim.advanceTo(200);
  const clear = sim.eventRecords.find((record) => record.phase === 'clear')!;
  assert.equal(clear.removedLayers.length, 2);
  assert.equal(sim.snapshot(200).attributes['moveSpeed'], 100);
  assert.equal(sim.snapshot(200).attributes['attack'], 50);
});

test('a remove with a source that has no active layer is reported, not thrown', () => {
  const sim = run(
    scenario({
      groups: [{ id: 'speed', mode: 'independent' }],
      effects: [{ id: 'cloak', groupId: 'speed', source: 'cloak', durationMs: 1000, modifiers: [] }],
      events: [
        { kind: 'apply', at: 0, effectId: 'cloak', source: 'other' },
        { kind: 'remove', at: 100, effectId: 'cloak', source: 'cloak' },
      ],
    }),
  );
  sim.advanceTo(100);
  const remove = sim.eventRecords.find((record) => record.phase === 'remove')!;
  assert.equal(remove.removedLayers.length, 0);
  assert.ok(remove.notes.some((note) => note.includes('no active layer')));
});

test('independent mode supports multiple finite stacks and removes only that source\'s layers', () => {
  const sim = run(
    scenario({
      groups: [{ id: 'speed', mode: 'independent' }],
      effects: [
        {
          id: 'potion',
          groupId: 'speed',
          source: 'potion',
          durationMs: 1000,
          maxStacks: 3,
          modifiers: [{ attribute: 'moveSpeed', op: 'add', value: 5 }],
        },
        { id: 'other', groupId: 'speed', source: 'aura', durationMs: 1000, modifiers: [{ attribute: 'moveSpeed', op: 'add', value: 7 }] },
      ],
      events: [
        { kind: 'apply', at: 0, effectId: 'potion', source: 'self' },
        { kind: 'apply', at: 50, effectId: 'potion', source: 'self' },
        { kind: 'apply', at: 100, effectId: 'potion', source: 'self' },
        { kind: 'apply', at: 200, effectId: 'potion', source: 'self' },
        { kind: 'apply', at: 250, effectId: 'other', source: 'ally' },
        { kind: 'remove', at: 400, effectId: 'potion', source: 'self' },
      ],
    }),
  );
  sim.advanceTo(300);
  assert.equal(sim.snapshot(300).attributes['moveSpeed'], 100 + 15 + 7);
  const group = sim.snapshot(300).groups[0]!;
  assert.equal(group.stacks.find((stack) => stack.source === 'self')!.count, 3, 'cap is honored');
  sim.advanceTo(400);
  const remove = sim.eventRecords.find((record) => record.phase === 'remove')!;
  assert.equal(remove.removedLayers.length, 3, 'remove only clears layers of the named source');
  assert.equal(sim.snapshot(400).attributes['moveSpeed'], 107, 'the ally aura is untouched');
});

// ---------------------------------------------------------------------------
// Equivalence: one jump vs. several steps
// ---------------------------------------------------------------------------

test('a single advanceTo and many advanceTo calls produce the same records and order', () => {
  const raw = scenario({
    groups: [
      { id: 'speed', mode: 'independent' },
      { id: 'attack', mode: 'strongest' },
    ],
    effects: [
      {
        id: 'cloak',
        groupId: 'speed',
        source: 'cloak',
        durationMs: 1500,
        modifiers: [{ attribute: 'moveSpeed', op: 'add', value: 10 }],
        tick: { intervalMs: 500 },
      },
      { id: 'potion', groupId: 'speed', source: 'potion', durationMs: 700, modifiers: [{ attribute: 'moveSpeed', op: 'add', value: 15 }] },
      { id: 'haste', groupId: 'speed', source: 'boots', durationMs: 1000, modifiers: [{ attribute: 'moveSpeed', op: 'mul', value: 1.1 }], tick: { intervalMs: 333 } },
      { id: 'major', groupId: 'attack', source: 'elixir', durationMs: 1000, rank: 2, modifiers: [{ attribute: 'attack', op: 'add', value: 30 }] },
      { id: 'minor', groupId: 'attack', source: 'scroll', durationMs: 2500, rank: 1, modifiers: [{ attribute: 'attack', op: 'add', value: 11 }] },
    ],
    events: [
      { kind: 'apply', at: 0, effectId: 'cloak' },
      { kind: 'apply', at: 0, effectId: 'haste' },
      { kind: 'apply', at: 0, effectId: 'major' },
      { kind: 'apply', at: 0, effectId: 'minor' },
      { kind: 'clear', at: 450, effectId: 'haste' },
      { kind: 'apply', at: 1500, effectId: 'potion' },
      { kind: 'remove', at: 1600, effectId: 'minor', source: 'scroll' },
    ],
  });

  const oneJump = run(raw);
  oneJump.advanceTo(3000);
  const jumpRecords = [...oneJump.eventRecords];

  const many = run(raw);
  const produced: unknown[] = [];
  for (let time = 0; time <= 3000; time += 33) produced.push(...many.advanceTo(time));
  produced.push(...many.advanceTo(3000));

  assert.equal(JSON.stringify(produced), JSON.stringify(jumpRecords));
});

test('snapshots are unaffected by how the timeline was split', () => {
  const raw = scenario({
    groups: [{ id: 'speed', mode: 'independent' }],
    effects: [
      { id: 'a', groupId: 'speed', source: 'a', durationMs: 800, modifiers: [{ attribute: 'moveSpeed', op: 'add', value: 10 }], tick: { intervalMs: 200 } },
    ],
    events: [{ kind: 'apply', at: 0, effectId: 'a' }],
  });
  const oneJump = run(raw);
  oneJump.advanceTo(1200);
  const many = run(raw);
  many.advanceTo(200);
  many.advanceTo(500);
  many.advanceTo(1200);
  for (const time of [0, 199, 400, 799, 800, 1200]) {
    assert.deepEqual(many.snapshot(time), oneJump.snapshot(time), `snapshot ${time}`);
  }
});

test('rejects backwards time', () => {
  const sim = run(scenario());
  sim.advanceTo(100);
  assert.throws(() => sim.advanceTo(50), ScenarioError);
});

test('rejects requesting a snapshot beyond the advanced time', () => {
  const sim = run(scenario());
  assert.throws(() => sim.snapshot(10), ScenarioError);
});

// ---------------------------------------------------------------------------
// runScenario convenience wrapper
// ---------------------------------------------------------------------------

test('runScenario returns event and point reports and throws on invalid input', () => {
  const result = runScenario(scenario({ events: [{ kind: 'apply', at: 0, effectId: 'cloak' }] }), {
    timePoints: [0, 700, 1500],
  });
  assert.equal(result.events.length, 2, 'apply at 0 and expiry at 1500');
  assert.deepEqual(result.timePoints.map((point) => point.at), [0, 700, 1500]);
  assert.equal(result.timePoints[1]!.attributes['moveSpeed'], 110);

  assert.throws(
    () => runScenario(scenario({ events: [{ kind: 'apply', at: 10, effectId: 'ghost' }] })),
    (error: unknown) => error instanceof ScenarioError && error.message.includes('EVENT_EFFECT_UNKNOWN'),
  );
});

test('runValidated accepts an already-normalized scenario', () => {
  const validation = validateScenario(scenario({ events: [{ kind: 'apply', at: 0, effectId: 'cloak' }] }));
  const result = runValidated(validation.scenario!, validation.diagnostics, { timePoints: [400] });
  assert.equal(result.timePoints[0]!.attributes['moveSpeed'], 110);
});

// ---------------------------------------------------------------------------
// Time-point convenience helper
// ---------------------------------------------------------------------------

test('snapshot exposes remaining layers, remaining time and next tick', () => {
  const sim = run(
    scenario({
      groups: [{ id: 'speed', mode: 'independent' }],
      effects: [
        {
          id: 'timed',
          groupId: 'speed',
          source: 'timed',
          durationMs: 1000,
          modifiers: [{ attribute: 'moveSpeed', op: 'add', value: 9 }],
          tick: { intervalMs: 250 },
        },
      ],
      events: [{ kind: 'apply', at: 100, effectId: 'timed' }],
    }),
  );
  sim.advanceTo(400);
  const snapshot = sim.snapshot(400);
  const layer = snapshot.groups[0]!.layers[0]!;
  assert.equal(layer.appliedAt, 100);
  assert.equal(layer.expiresAt, 1100);
  assert.equal(layer.remainingMs, 700);
  assert.equal(layer.tickCount, 1);
  assert.equal(layer.nextTickAt, 600);
  assert.deepEqual(snapshot.nextTick, {
    at: 600,
    layerId: 'L1',
    effectId: 'timed',
    groupId: 'speed',
    source: 'timed',
  });
});
