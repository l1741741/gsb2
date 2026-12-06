import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { runScenario } from '../src/engine.ts';

const here = dirname(fileURLToPath(import.meta.url));
const demoRaw = JSON.parse(readFileSync(resolve(here, '../fixtures/demo.json'), 'utf8')) as unknown;

test('demo stacks two potions, refreshes the oldest at the cap, and removes all potion layers together', () => {
  const result = runScenario(demoRaw, { timePoints: [150, 250] });
  const at150 = result.timePoints[0]!.groups.find((entry) => entry.groupId === 'movement')!;
  const potion150 = at150.stacks.find((stack) => stack.effectId === 'potion')!;
  assert.equal(potion150.count, 2, 'two applications fill two stacks under maxStacks 2');
  assert.equal(potion150.maxStacks, 2);

  const at250 = result.timePoints[1]!;
  const potion250 = at250.groups
    .find((entry) => entry.groupId === 'movement')!
    .stacks.find((stack) => stack.effectId === 'potion')!;
  assert.equal(potion250.count, 2, 'the third application refreshes instead of adding a third stack');
  assert.ok((at250.attributes['moveSpeed'] ?? 0) > 100, 'move speed buffed at 250ms');

  const refresh = result.events.find((record) => record.phase === 'apply' && record.at === 200)!;
  assert.equal(refresh.refreshedLayers.length, 1);
  assert.equal(refresh.addedLayers.length, 0);
});

test('demo removes only the potion source at 900ms while boots expires at the same millisecond', () => {
  const result = runScenario(demoRaw, { timePoints: [899, 900] });
  const at899 = result.timePoints[0]!;
  const at900 = result.timePoints[1]!;
  const potionLayersAt899 = at899.groups
    .find((entry) => entry.groupId === 'movement')!
    .layers.filter((layer) => layer.effectId === 'potion');
  assert.equal(potionLayersAt899.length >= 1, true);

  // The boots layer expires at 900 (phase 1) before the explicit remove (phase 2). Its
  // own tick at 900 is suppressed because expiry runs first.
  const boundary = result.events.filter((record) => record.at === 900);
  assert.deepEqual(boundary.map((record) => record.phase), ['expire', 'remove']);
  assert.equal(boundary[0]!.removedLayers[0]!.effectId, 'boots');
  const remaining = at900.groups
    .find((entry) => entry.groupId === 'movement')!
    .layers.map((layer) => layer.effectId);
  assert.equal(remaining.includes('potion'), false);
});

test('demo single group replaces the older ward', () => {
  const result = runScenario(demoRaw, { timePoints: [499, 500] });
  const slot499 = result.timePoints[0]!.groups.find((entry) => entry.groupId === 'shieldSlot')!;
  const slot500 = result.timePoints[1]!.groups.find((entry) => entry.groupId === 'shieldSlot')!;
  assert.equal(slot499.layers.length, 1);
  assert.equal(slot499.layers[0]!.effectId, 'ward');
  assert.equal(slot500.layers.length, 1);
  assert.equal(slot500.layers[0]!.effectId, 'extraWard');
  const apply = result.events.find((record) => record.at === 500 && record.phase === 'apply')!;
  assert.equal(apply.removedLayers.length, 1);
  assert.equal(apply.addedLayers.length, 1);
});

test('demo multiplicative boots factor applies after potion additions', () => {
  const result = runScenario(demoRaw, { timePoints: [250] });
  // moveSpeed = (100 + 15 + 15) × 1.1 = 143; tick pulses are one-off
  assert.equal(result.timePoints[0]!.attributes['moveSpeed'], 143);
});
