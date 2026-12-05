import { ManualClock } from '../../src/blocks/clock.ts';
import { BlockScene } from '../../src/blocks/scene.ts';
import type { BlockConfig, SceneSnapshot, TimingTable } from '../../src/blocks/types.ts';

/** Three edge-to-edge rooms: west, middle, east. */
export const ROOM_WIDTH = 220;
export const ROOM_HEIGHT = 180;

export function threeRooms(): BlockConfig[] {
  return [
    {
      id: 'room-west',
      x: 0,
      y: 0,
      width: ROOM_WIDTH,
      height: ROOM_HEIGHT,
      neighbours: ['room-mid'],
      entities: [
        // Shared with room-mid: both rooms reference the same chest id.
        { id: 'chest-01', kind: 'chest', x: ROOM_WIDTH - 40, y: 96, state: { open: false, count: 2 }, display: { label: 'Chest 01 (共享)' } },
        { id: 'torch-w1', kind: 'torch', x: 28, y: 26, state: { lit: true }, display: { label: 'Torch W' } },
        { id: 'coin-w1', kind: 'coin', x: 90, y: 120, state: { taken: false }, display: { label: 'Coin W' } },
      ],
    },
    {
      id: 'room-mid',
      x: ROOM_WIDTH,
      y: 0,
      width: ROOM_WIDTH,
      height: ROOM_HEIGHT,
      neighbours: ['room-west', 'room-east'],
      entities: [
        // References the same chest id at its own local position.
        { id: 'chest-01', kind: 'chest', x: 20, y: 96, state: { open: false, count: 2 }, display: { label: 'Chest 01 (共享)' } },
        { id: 'door-m2', kind: 'door', x: ROOM_WIDTH / 2, y: ROOM_HEIGHT - 10, state: { locked: true }, display: { label: 'Door 02' } },
        { id: 'torch-m2', kind: 'torch', x: ROOM_WIDTH / 2, y: 20, state: { lit: false }, display: { label: 'Torch M' } },
      ],
    },
    {
      id: 'room-east',
      x: ROOM_WIDTH * 2,
      y: 0,
      width: ROOM_WIDTH,
      height: ROOM_HEIGHT,
      neighbours: ['room-mid'],
      entities: [
        // Shared with room-mid.
        { id: 'door-m2', kind: 'door', x: 10, y: ROOM_HEIGHT - 10, state: { locked: true }, display: { label: 'Door 02' } },
        { id: 'chest-e3', kind: 'chest', x: 150, y: 70, state: { open: false, count: 1 }, display: { label: 'Chest E' } },
        { id: 'coin-e3', kind: 'coin', x: 60, y: 108, state: { taken: false }, display: { label: 'Coin E' } },
      ],
    },
  ];
}

/** Round 1 timings: west is slow, mid is medium, east is fast. */
export const replayTiming: TimingTable = {
  'room-west': [{ delayMs: 600 }],
  'room-mid': [{ delayMs: 120 }],
  'room-east': [{ delayMs: 40 }],
};

export interface Checkpoint {
  readonly label: string;
  readonly timeMs: number;
  readonly focusBlock: string | null;
  readonly statuses: readonly string[];
  readonly resident: readonly string[];
  /** The single visible instance of each entity id. */
  readonly ids: readonly string[];
  readonly state: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
  readonly placedCount: number;
  readonly referenceCount: number;
  readonly sharedIds: readonly string[];
  /** Failed blocks mapped to their failure reason. */
  readonly failures: Readonly<Record<string, string>>;
  readonly stats: { readonly requestsStarted: number; readonly settlementsApplied: number; readonly settlementsIgnored: number };
}

export interface Harness {
  readonly clock: ManualClock;
  readonly scene: BlockScene;
  /** Move the focus point. Residency follows the block plus its neighbours. */
  moveTo(x: number, y: number): void;
  /** Advance the manual clock, then let queued settlements run. */
  settle(ms: number): Promise<void>;
  /** Let every pending read settle in its own due order. */
  flush(): Promise<number>;
  edit(id: string, patch: Record<string, unknown>): void;
  snapshot(): SceneSnapshot;
  checkpoint(label: string): Checkpoint;
}

export function makeHarness(blocks: BlockConfig[] = threeRooms(), timing: TimingTable = replayTiming): Harness {
  const clock = new ManualClock();
  const scene = new BlockScene({ blocks, clock, timing, fallbackTiming: { delayMs: 100 } });

  const harness: Harness = {
    clock,
    scene,
    moveTo(x, y) {
      scene.setFocus({ x, y });
    },
    async settle(ms) {
      clock.advance(ms);
      await drainMicrotasks();
    },
    async flush() {
      const steps = clock.runToIdle();
      await drainMicrotasks();
      return steps;
    },
    edit(id, patch) {
      scene.setEntityState(id, patch);
    },
    snapshot() {
      return scene.snapshot();
    },
    checkpoint(label) {
      const shot = scene.snapshot();
      const state: Record<string, Readonly<Record<string, unknown>>> = {};
      for (const entity of shot.entities) state[entity.id] = entity.state;
      const failures: Record<string, string> = {};
      for (const block of shot.blocks) if (block.failure) failures[block.id] = block.failure.reason;
      return {
        label,
        timeMs: shot.timeMs,
        focusBlock: shot.focusBlock,
        statuses: shot.blocks.map((block) => `${block.id}:${block.status}`),
        resident: shot.resident,
        ids: shot.entities.map((entity) => entity.id),
        state,
        placedCount: shot.placedCount,
        referenceCount: shot.referenceCount,
        sharedIds: shot.sharedIds,
        failures,
        stats: shot.stats,
      };
    },
  };
  return harness;
}

/** Let promise reactions queued by the clock run before the next observation. */
export async function drainMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

export type { TimingTable };
