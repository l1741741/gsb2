import { timingFor } from './clock.ts';
import type {
  BlockConfig,
  BlockSnapshot,
  Clock,
  EntityRecord,
  EntitySceneAdapter,
  Focus,
  KnownEntity,
  LoaderOptions,
  PlacedEntity,
  ReadTiming,
  SceneSnapshot,
  TimingTable,
} from './types.ts';

type BlockStatus = 'unloaded' | 'loading' | 'ready' | 'failed';

interface BlockState {
  readonly config: BlockConfig;
  status: BlockStatus;
  /** Number of reads actually started for this block (1-based). */
  loadSeq: number;
  /**
   * Monotonic token; bumped whenever a read starts or the block unloads, so a
   * read that settles after either event is recognised as stale.
   */
  token: number;
  failure: { requestSeq: number; reason: string } | null;
  /** Local entity records of this block, keyed by stable entity id. */
  readonly records: Map<string, EntityRecord>;
}

/** Stored entity state; ownership is derived from ready blocks on each rebuild. */
interface EntityState {
  readonly id: string;
  readonly kind: string;
  readonly state: Readonly<Record<string, unknown>>;
  readonly referencedBy: readonly string[];
}

/**
 * Owns the persistent entity map and the per-block load records.
 *
 * Residency: the block under the focus point plus its configured neighbours.
 * Crossing into another block therefore changes the resident set as a whole.
 *
 * Invariants:
 * - An entity has one stable id and at most one visible instance, even when
 *   several ready blocks reference it.
 * - A block's contribution is dropped only when that block stops being ready;
 *   other ready blocks keep the same instance and its edited state.
 * - Only the newest read of a still-resident block may settle. A read that
 *   settles after the block left the resident set, or after a newer read
 *   superseded it, never writes into the scene. Re-entering starts a fresh
 *   read that settles against the current round.
 */
export class BlockScene implements EntitySceneAdapter {
  readonly #blocks = new Map<string, BlockState>();
  /** Entity state, keyed by stable id. Survives unloading. */
  readonly #entities = new Map<string, EntityState>();
  readonly #referencedBy = new Map<string, string[]>();
  /** Which ready blocks currently reference an entity. */
  readonly #placedBy = new Map<string, Set<string>>();
  readonly #clock: Clock;
  readonly #fallbackTiming: ReadTiming;
  #timing: TimingTable;
  readonly #originBlocks = new Map<string, string>();
  #resident: string[] = [];
  #focusBlock: string | null = null;
  #focus: Focus = { x: 0, y: 0 };
  readonly #stats = { requestsStarted: 0, settlementsApplied: 0, settlementsIgnored: 0 };

  constructor(options: LoaderOptions) {
    if (!options || typeof options !== 'object') throw new TypeError('BlockScene needs options');
    if (!Array.isArray(options.blocks) || options.blocks.length === 0) {
      throw new TypeError('at least one block config is required');
    }
    if (!options.clock || typeof options.clock.schedule !== 'function') {
      throw new TypeError('a clock is required');
    }
    this.#clock = options.clock;
    this.#timing = options.timing ?? {};
    this.#fallbackTiming = options.fallbackTiming ?? {};

    const seen = new Set<string>();
    for (const config of options.blocks) {
      validateConfig(config);
      if (seen.has(config.id)) throw new Error(`duplicate block id "${config.id}"`);
      seen.add(config.id);
      const records = new Map<string, EntityRecord>();
      for (const record of config.entities) records.set(record.id, record);
      this.#blocks.set(config.id, { config, status: 'unloaded', loadSeq: 0, token: 0, failure: null, records });
    }
    for (const block of this.#blocks.values()) {
      for (const neighbour of block.config.neighbours) {
        if (!this.#blocks.has(neighbour)) {
          throw new Error(`block "${block.config.id}" lists unknown neighbour "${neighbour}"`);
        }
      }
      for (const record of block.config.entities) {
        const owners = this.#referencedBy.get(record.id) ?? [];
        if (!owners.includes(block.config.id)) owners.push(block.config.id);
        this.#referencedBy.set(record.id, owners);
      }
    }
  }

  /** Per-request timings may be swapped between runs; in-flight reads keep theirs. */
  setTiming(timing: TimingTable): void {
    this.#timing = timing;
  }

  get focus(): Focus {
    return this.#focus;
  }

  get focusBlock(): string | null {
    return this.#focusBlock;
  }

  /** Set where the party stands; residency is the block there plus its neighbours. */
  setFocus(focus: Focus): void {
    if (!Number.isFinite(focus.x) || !Number.isFinite(focus.y)) {
      throw new TypeError('focus needs finite x and y');
    }
    this.#focus = focus;
    this.#focusBlock = this.#blockAt(focus.x, focus.y);
    const resident = this.#focusBlock === null ? [] : this.#residentsOf(this.#focusBlock);
    const previous = this.#resident;
    this.#resident = resident;
    for (const id of resident) {
      const block = this.#blocks.get(id)!;
      if (!previous.includes(id) && (block.status === 'unloaded' || block.status === 'failed')) this.#startRead(id);
    }
    for (const id of previous) {
      if (!resident.includes(id)) this.#unload(id);
    }
  }

  /** Force a new read for a resident block, e.g. to retry after a failure. */
  reload(blockId: string): void {
    if (!this.#resident.includes(blockId)) throw new Error(`block "${blockId}" is not resident`);
    this.#startRead(blockId);
  }

  /** Record a gameplay change; the one visible instance reflects it immediately. */
  setEntityState(id: string, patch: Record<string, unknown>): void {
    const entity = this.#entities.get(id);
    if (!entity) throw new Error(`unknown entity "${id}"`);
    const owners = this.#placedBy.get(id);
    if (!owners || owners.size === 0) throw new Error(`entity "${id}" has no loaded reference`);
    this.#entities.set(id, { ...entity, state: { ...entity.state, ...patch } });
  }

  stateOf(id: string): Readonly<Record<string, unknown>> | null {
    return this.#entities.get(id)?.state ?? null;
  }

  /** Which configured blocks reference the id (ready or not). */
  referencedBy(id: string): readonly string[] {
    return this.#referencedBy.get(id) ?? [];
  }

  /** Which ready blocks currently contribute a reference. */
  placedBy(id: string): readonly string[] {
    return [...(this.#placedBy.get(id) ?? [])].sort(compareIds);
  }

  snapshot(): SceneSnapshot {
    const entities: PlacedEntity[] = [];
    for (const entity of this.#entities.values()) {
      const owners = this.#placedBy.get(entity.id);
      if (!owners || owners.size === 0) continue;
      const owner = this.#originOwner(entity.id, owners);
      if (!owner) continue;
      const origin = owner.records.get(entity.id)!;
      entities.push({
        id: entity.id,
        kind: entity.kind,
        blockId: owner.config.id,
        x: owner.config.x + origin.x,
        y: owner.config.y + origin.y,
        state: entity.state,
        display: { ...(origin.display ?? {}) },
      });
    }
    entities.sort((a, b) => compareIds(a.id, b.id));
    const sharedIds = [...this.#placedBy].filter(([, owners]) => owners.size > 1).map(([id]) => id).sort(compareIds);
    const blocks = this.listBlocks();
    let referenceCount = 0;
    for (const block of blocks) referenceCount += block.instances;
    return {
      timeMs: this.#clock.now(),
      focus: this.#focus,
      focusBlock: this.#focusBlock,
      resident: [...this.#resident],
      blocks,
      entities,
      placedCount: entities.length,
      referenceCount,
      sharedIds,
      stats: { ...this.#stats },
    };
  }

  listBlocks(): BlockSnapshot[] {
    return [...this.#blocks.values()]
      .map((block) => ({
        id: block.config.id,
        status: block.status,
        resident: this.#resident.includes(block.config.id),
        requestSeq: block.loadSeq,
        instances: block.status === 'ready' ? block.config.entities.length : 0,
        failure: block.failure ? { ...block.failure } : null,
      }))
      .sort((a, b) => compareIds(a.id, b.id));
  }

  isLoading(blockId: string): boolean {
    return this.#need(blockId).status === 'loading';
  }

  isFailed(blockId: string): boolean {
    return this.#need(blockId).status === 'failed';
  }

  failureOf(blockId: string): { requestSeq: number; reason: string } | null {
    const failure = this.#need(blockId).failure;
    return failure ? { ...failure } : null;
  }

  knownEntities(): KnownEntity[] {
    return [...this.#entities.values()]
      .map((entity) => ({
        ...entity,
        referencedBy: [...entity.referencedBy],
        placedBy: [...(this.#placedBy.get(entity.id) ?? [])].sort(compareIds),
      }))
      .sort((a, b) => compareIds(a.id, b.id));
  }

  blockBounds(blockId: string): { x: number; y: number; width: number; height: number } {
    const { x, y, width, height } = this.#need(blockId).config;
    return { x, y, width, height };
  }

  /** The configured block under, or nearest to, a point. */
  #blockAt(x: number, y: number): string | null {
    let best: string | null = null;
    let bestDistance = Number.POSITIVE_INFINITY;
    for (const block of this.#blocks.values()) {
      const { id, width, height } = block.config;
      const distance = rectDistance(x, y, block.config.x, block.config.y, width, height);
      if (distance < bestDistance) {
        best = id;
        bestDistance = distance;
      }
    }
    return best;
  }

  #residentsOf(blockId: string): string[] {
    const block = this.#blocks.get(blockId)!;
    return [...new Set([block.config.id, ...block.config.neighbours])].sort(compareIds);
  }

  /**
   * Start a read. Settlement is guarded by the token captured here: a read
   * that settles after the block left the resident set, or after a newer read
   * superseded it, is ignored.
   */
  #startRead(blockId: string): void {
    const block = this.#need(blockId);
    block.loadSeq += 1;
    block.token += 1;
    this.#stats.requestsStarted += 1;
    const token = block.token;
    const seq = block.loadSeq;
    block.status = 'loading';
    block.failure = null;
    const timing = timingFor(this.#timing, blockId, seq, this.#fallbackTiming);
    this.#clock.schedule(timing).then(
      () => {
        if (!this.#isCurrent(block, token)) {
          this.#stats.settlementsIgnored += 1;
          return;
        }
        this.#stats.settlementsApplied += 1;
        this.#commit(block);
      },
      () => {
        if (!this.#isCurrent(block, token)) {
          this.#stats.settlementsIgnored += 1;
          return;
        }
        this.#stats.settlementsApplied += 1;
        block.status = 'failed';
        block.failure = { requestSeq: seq, reason: timing.reason ?? 'read rejected' };
        this.#rebuild();
      },
    );
  }

  #isCurrent(block: BlockState, token: number): boolean {
    return block.token === token && this.#resident.includes(block.config.id);
  }

  #commit(block: BlockState): void {
    block.status = 'ready';
    block.failure = null;
    for (const record of block.config.entities) {
      const existing = this.#entities.get(record.id);
      // A fresh read only seeds state the first time the entity is seen. State
      // edited while the entity was unloaded is kept, not reset by the read.
      this.#entities.set(
        record.id,
        existing
          ? { ...existing }
          : {
              id: record.id,
              kind: record.kind,
              state: { ...record.state },
              referencedBy: this.#referencedBy.get(record.id) ?? [block.config.id],
            },
      );
    }
    this.#rebuild();
  }

  /**
   * Recompute which ready blocks contribute each entity and who displays it.
   * The displayed owner stays the same while it is ready, so a shared entity
   * does not jump when another block loads or unloads.
   */
  #rebuild(): void {
    const owners = new Map<string, Set<string>>();
    for (const block of this.#blocks.values()) {
      if (block.status !== 'ready') continue;
      for (const record of block.config.entities) {
        const set = owners.get(record.id) ?? new Set<string>();
        set.add(block.config.id);
        owners.set(record.id, set);
      }
    }
    this.#placedBy.clear();
    for (const [id, set] of owners) {
      this.#placedBy.set(id, set);
      this.#originOwner(id, set);
    }
  }

  /** Stable display owner for an entity: kept while it is a ready reference. */
  #originOwner(id: string, owners: Set<string>): BlockState | null {
    const current = this.#originBlocks.get(id);
    if (current) {
      const block = this.#blocks.get(current);
      if (block && owners.has(current)) return block;
    }
    const first = [...owners].sort(compareIds)[0];
    if (!first) return null;
    this.#originBlocks.set(id, first);
    return this.#blocks.get(first)!;
  }

  #unload(blockId: string): void {
    const block = this.#need(blockId);
    block.status = 'unloaded';
    block.failure = null;
    // Invalidate anything in flight.
    block.token += 1;
    this.#rebuild();
  }

  #need(blockId: string): BlockState {
    const block = this.#blocks.get(blockId);
    if (!block) throw new Error(`unknown block "${blockId}"`);
    return block;
  }
}

function validateConfig(config: BlockConfig): void {
  if (!config || typeof config !== 'object') throw new TypeError('block configs must be objects');
  if (typeof config.id !== 'string' || config.id === '') throw new TypeError('every block needs a non-empty id');
  for (const key of ['x', 'y', 'width', 'height'] as const) {
    if (!Number.isFinite(config[key])) throw new TypeError(`block "${config.id}" needs finite ${key}`);
  }
  if (config.width <= 0 || config.height <= 0) throw new TypeError(`block "${config.id}" needs positive width and height`);
  if (!Array.isArray(config.neighbours) || !Array.isArray(config.entities)) {
    throw new TypeError(`block "${config.id}" needs neighbours and entities arrays`);
  }
  const ids = new Set<string>();
  for (const record of config.entities) {
    if (typeof record.id !== 'string' || record.id === '') throw new TypeError(`block "${config.id}" has an entity without id`);
    if (ids.has(record.id)) throw new Error(`block "${config.id}" lists entity "${record.id}" twice`);
    ids.add(record.id);
    if (!Number.isFinite(record.x) || !Number.isFinite(record.y)) {
      throw new TypeError(`entity "${record.id}" in block "${config.id}" needs finite local x and y`);
    }
    if (!record.state || typeof record.state !== 'object') throw new TypeError(`entity "${record.id}" needs a state object`);
  }
}

function rectDistance(px: number, py: number, x: number, y: number, width: number, height: number): number {
  const dx = px < x ? x - px : px > x + width ? px - (x + width) : 0;
  const dy = py < y ? y - py : py > y + height ? py - (y + height) : 0;
  return Math.hypot(dx, dy);
}

function compareIds(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
