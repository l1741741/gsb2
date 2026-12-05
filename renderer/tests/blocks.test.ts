import test from 'node:test';
import assert from 'node:assert/strict';
import { ManualClock } from '../src/blocks/clock.ts';
import { BlockScene } from '../src/blocks/scene.ts';
import type { BlockConfig, TimingTable } from '../src/blocks/types.ts';

/** Three rooms in a chain: a-b-c, where a and c are not neighbours. */
function rooms(): BlockConfig[] {
  return [
    {
      id: 'a',
      x: 0,
      y: 0,
      width: 100,
      height: 100,
      neighbours: ['b'],
      entities: [
        { id: 'shared', kind: 'chest', x: 90, y: 50, state: { open: false } },
        { id: 'a-only', kind: 'coin', x: 10, y: 10, state: { taken: false } },
      ],
    },
    {
      id: 'b',
      x: 100,
      y: 0,
      width: 100,
      height: 100,
      neighbours: ['a', 'c'],
      entities: [
        { id: 'shared', kind: 'chest', x: 10, y: 50, state: { open: false } },
        { id: 'b-only', kind: 'coin', x: 10, y: 10, state: { taken: false } },
      ],
    },
    {
      id: 'c',
      x: 200,
      y: 0,
      width: 100,
      height: 100,
      neighbours: ['b'],
      entities: [{ id: 'c-only', kind: 'coin', x: 10, y: 10, state: { taken: false } }],
    },
  ];
}

async function tick(clock: ManualClock, ms: number): Promise<void> {
  clock.advance(ms);
  await Promise.resolve();
  await Promise.resolve();
}

function make(timing: TimingTable): { clock: ManualClock; scene: BlockScene; at(x: number, y: number): void } {
  const clock = new ManualClock();
  const scene = new BlockScene({ blocks: rooms(), clock, timing });
  return {
    clock,
    scene,
    at(x, y) {
      scene.setFocus({ x, y });
    },
  };
}

const ids = (scene: BlockScene): string[] => scene.snapshot().entities.map((entity) => entity.id);
const statusOf = (scene: BlockScene, id: string): string =>
  scene.listBlocks().find((block) => block.id === id)?.status ?? 'missing';

test('crossing into another block swaps the resident set', async () => {
  const { clock, scene, at } = make({ '*': { delayMs: 5 } });
  assert.deepEqual(scene.snapshot().resident, []);
  at(50, 50);
  assert.deepEqual(scene.snapshot().resident, ['a', 'b']);
  assert.equal(scene.isLoading('a'), true);
  assert.equal(scene.isLoading('c'), false);
  at(250, 50);
  assert.deepEqual(scene.snapshot().resident, ['b', 'c'], 'block a left, c entered');
  assert.equal(statusOf(scene, 'a'), 'unloaded');
  assert.equal(scene.isLoading('c'), true);
  await tick(clock, 5);
  assert.deepEqual(ids(scene), ['b-only', 'c-only', 'shared']);
});

test('a shared entity is visible once while both blocks are ready', async () => {
  const { clock, scene, at } = make({ '*': { delayMs: 5 } });
  at(50, 50);
  await tick(clock, 5);
  const snapshot = scene.snapshot();
  assert.equal(snapshot.placedCount, 3);
  assert.deepEqual(snapshot.entities.map((entity) => entity.id), ['a-only', 'b-only', 'shared']);
  assert.deepEqual(snapshot.sharedIds, ['shared'], 'shared is referenced by two ready blocks');
  assert.equal(snapshot.referenceCount, 4, 'four references from two ready blocks');
  assert.equal(scene.placedBy('shared').length, 2);
});

test('unloading one block keeps a shared entity visible through the other block', async () => {
  const { clock, scene, at } = make({ '*': { delayMs: 5 } });
  at(150, 50); // b: all three rooms resident
  await tick(clock, 5);
  assert.deepEqual(scene.snapshot().resident, ['a', 'b', 'c']);
  assert.deepEqual(ids(scene), ['a-only', 'b-only', 'c-only', 'shared']);
  scene.setEntityState('shared', { open: true });

  at(250, 50); // c: a leaves
  assert.deepEqual(scene.snapshot().resident, ['b', 'c']);
  assert.deepEqual(ids(scene), ['b-only', 'c-only', 'shared'], 'a-only vanished, shared survived via b');
  assert.equal(scene.placedBy('shared').length, 1);
  assert.equal(scene.stateOf('shared')?.open, true);
});

test('stale reads from a block that left the resident set never reach the scene', async () => {
  const { clock, scene, at } = make({ a: { delayMs: 500 }, b: { delayMs: 20 }, c: { delayMs: 20 } });
  at(50, 50); // a + b start reading
  await tick(clock, 10);
  at(250, 50); // c: a unloads mid-read
  assert.deepEqual(scene.snapshot().resident, ['b', 'c']);
  assert.equal(statusOf(scene, 'a'), 'unloaded');
  await tick(clock, 30);
  assert.deepEqual(ids(scene), ['b-only', 'c-only', 'shared']);
  await tick(clock, 1000); // a's slow read returns at t=500
  const snapshot = scene.snapshot();
  assert.deepEqual(ids(scene), ['b-only', 'c-only', 'shared'], 'a-only never appeared');
  assert.equal(statusOf(scene, 'a'), 'unloaded');
  assert.equal(snapshot.stats.settlementsIgnored, 1);
});

test('re-entering after a stale read starts a fresh read that settles current', async () => {
  const { clock, scene, at } = make({
    a: [{ delayMs: 500 }, { delayMs: 30 }],
    b: { delayMs: 20 },
    c: { delayMs: 20 },
  });
  at(50, 50);
  await tick(clock, 10);
  at(250, 50);
  await tick(clock, 600); // stale a read settles and is discarded
  assert.equal(statusOf(scene, 'a'), 'unloaded');
  at(50, 50); // b resident again, a starts a second read
  assert.equal(scene.listBlocks().find((block) => block.id === 'a')?.requestSeq, 2);
  await tick(clock, 30);
  assert.deepEqual(ids(scene), ['a-only', 'b-only', 'shared'], 'c left; a read #2 applied');
  assert.equal(scene.snapshot().stats.settlementsIgnored, 1);
});

test('state edited while loaded survives unload and reload', async () => {
  const { clock, scene, at } = make({ '*': { delayMs: 5 } });
  at(50, 50);
  await tick(clock, 5);
  scene.setEntityState('shared', { open: true });
  scene.setEntityState('a-only', { taken: true });
  at(250, 50); // a unloads
  await tick(clock, 5); // c finishes its read
  assert.deepEqual(ids(scene), ['b-only', 'c-only', 'shared']);
  assert.equal(scene.stateOf('shared')?.open, true, 'state kept while the block is unloaded');
  at(50, 50); // a reads again
  await tick(clock, 5);
  assert.deepEqual(ids(scene), ['a-only', 'b-only', 'shared']);
  assert.equal(scene.stateOf('shared')?.open, true);
  assert.equal(scene.stateOf('a-only')?.taken, true);
});

test('a failed read exposes a failure and leaves other blocks untouched', async () => {
  const { clock, scene, at } = make({ a: { delayMs: 10, fail: true, reason: 'disk error' }, b: { delayMs: 10 }, c: { delayMs: 10 } });
  at(50, 50);
  await tick(clock, 10);
  assert.equal(scene.isFailed('a'), true);
  assert.deepEqual(scene.failureOf('a'), { requestSeq: 1, reason: 'disk error' });
  assert.deepEqual(ids(scene), ['b-only', 'shared'], 'only b placements appear; shared is still referenced by b');
  assert.equal(scene.isLoading('b'), false);

  scene.setTiming({ a: { delayMs: 5 }, b: { delayMs: 10 }, c: { delayMs: 10 } });
  scene.reload('a');
  await tick(clock, 5);
  assert.equal(scene.isFailed('a'), false);
  assert.deepEqual(ids(scene), ['a-only', 'b-only', 'shared']);
});

test('leaving and re-entering a failed block retries its read automatically', async () => {
  const { clock, scene, at } = make({
    a: [{ delayMs: 10, fail: true, reason: 'first read failed' }, { delayMs: 10 }],
    b: { delayMs: 10 },
    c: { delayMs: 10 },
  });
  at(50, 50); // a + b
  await tick(clock, 10);
  assert.equal(statusOf(scene, 'a'), 'failed');
  assert.deepEqual(ids(scene), ['b-only', 'shared'], 'failed a placed nothing');
  at(250, 50); // c: a leaves; c starts reading
  await tick(clock, 10);
  assert.equal(statusOf(scene, 'a'), 'unloaded');
  assert.deepEqual(ids(scene), ['b-only', 'c-only', 'shared'], 'b and c keep their entities');
  at(50, 50); // back into a: resident again, starts request #2 which succeeds
  assert.equal(scene.isLoading('a'), true);
  await tick(clock, 10);
  assert.equal(scene.isFailed('a'), false);
  assert.deepEqual(ids(scene), ['a-only', 'b-only', 'shared']);
  assert.equal(scene.snapshot().stats.requestsStarted, 4);
});

test('reload refuses for a block that is not resident', () => {
  const { scene, at } = make({ '*': { delayMs: 1 } });
  at(50, 50);
  assert.throws(() => scene.reload('c'), /not resident/);
});
