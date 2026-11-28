import test from 'node:test';
import assert from 'node:assert/strict';
import { MappingError, outputOrder, parseMappingExpression, validateMapping } from '../src/mapping.js';
import { labelsFromMask, maskFromLabels, normaliseLabel, tryNormaliseLabel } from '../src/labels.js';

test('labels map to speaker-mask bits and back in canonical order', () => {
  assert.equal(maskFromLabels(['FL', 'FR', 'FC', 'LFE', 'BL', 'BR']), 0x3f);
  assert.deepEqual(labelsFromMask(0x3f), ['FL', 'FR', 'FC', 'LFE', 'BL', 'BR']);
  assert.equal(labelsFromMask(0), null);
  assert.throws(() => labelsFromMask(0x80000000), /undefined speaker bit 31/);
  assert.equal(normaliseLabel('l'), 'FL');
  assert.equal(normaliseLabel('sw'), 'LFE');
  assert.equal(tryNormaliseLabel('not-a-label'), null);
});

test('bare mapping expressions require exactly one label per physical channel', () => {
  const mapping = parseMappingExpression('FL,FR,FC,LFE,BL,BR', 6);
  assert.equal(mapping.length, 6);
  assert.deepEqual(mapping.map((entry) => entry.target), ['FL', 'FR', 'FC', 'LFE', 'BL', 'BR']);
  assert.deepEqual(mapping.map((entry) => entry.channel), [0, 1, 2, 3, 4, 5]);
  assert.throws(() => parseMappingExpression('FL,FR,FC', 6), /assigns 3 channels but the file has 6/);
});

test('explicit index syntax catches row transposition and rejects duplicates/out-of-range', () => {
  const swapped = parseMappingExpression('0:FR,1:FL,2:FC,3:LFE,4:BL,5:BR', 6);
  assert.deepEqual(swapped.map((entry) => entry.target), ['FR', 'FL', 'FC', 'LFE', 'BL', 'BR']);
  assert.throws(() => parseMappingExpression('0:FL,1:FL,2:FC,3:LFE,4:BL,5:BR', 6), /duplicate-target|more than once|unique/);
  assert.throws(() => parseMappingExpression('0:FL,1:FR,2:FC,3:LFE,4:BL,5:BR,6:BC', 6), /out of range/);
  assert.throws(() => parseMappingExpression('0:FL,1:FR,2:FC,3:LFE,4:BL', 6), /assigns 5 channels/);
  assert.throws(() => parseMappingExpression('0:FL,1:XX,2:FC,3:LFE,4:BL,5:BR', 6), /unknown channel label: XX/);
});

test('mapping rejects missing targets outright; it never invents a default', () => {
  assert.throws(
    () => validateMapping([{ channel: 0, target: 'FL' }], { channelCount: 6 }),
    /mapping has 1 entries but the file has 6 channels/,
  );
  assert.throws(
    () => validateMapping([{ channel: 0 }, { channel: 1, target: 'FR' }], { channelCount: 2 }),
    (error) => error instanceof MappingError && error.code === 'missing-target',
  );
  assert.throws(
    () => validateMapping([{ channel: 0, target: 'FL' }, { channel: 1, target: 'FL' }], { channelCount: 2 }),
    (error) => error instanceof MappingError && error.code === 'duplicate-target',
  );
  assert.throws(
    () => validateMapping([{ channel: 0, target: 'FL' }, { channel: 1, target: 'FL' }, { channel: 2, target: 'FR' }], { channelCount: 3 }),
    (error) => error instanceof MappingError && error.code === 'duplicate-target',
  );
});

test('source declarations are kept next to the verified target', () => {
  const mapping = parseMappingExpression('FL->FR,FR->FL,FC,LFE,BL,BR', 6);
  assert.equal(mapping[0].target, 'FR');
  assert.equal(mapping[0].source, 'FL');
  assert.equal(mapping[2].source, null);
});

test('output order follows speaker-mask bit order, not a default 5.1 guess', () => {
  const mapping = validateMapping([
    { channel: 0, target: 'BR' },
    { channel: 1, target: 'LFE' },
    { channel: 2, target: 'FC' },
    { channel: 3, target: 'FR' },
    { channel: 4, target: 'FL' },
    { channel: 5, target: 'BL' },
  ], { channelCount: 6 });
  const order = outputOrder(mapping);
  assert.deepEqual(order.labels, ['FL', 'FR', 'FC', 'LFE', 'BL', 'BR']);
  assert.deepEqual(order.sourcePerOutput, [4, 3, 2, 1, 5, 0]);
});
