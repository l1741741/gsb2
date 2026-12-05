/** Fixed layout of a block on the corridor grid. */
export interface BlockConfig {
  /** Stable block id; also the key used by the loader's records. */
  readonly id: string;
  /** Left edge in world units. */
  readonly x: number;
  /** Top edge in world units. */
  readonly y: number;
  readonly width: number;
  readonly height: number;
  /** Ids of blocks that share an edge with this one and are worth preloading. */
  readonly neighbours: readonly string[];
  /** Entity records shipped with this block's read. */
  readonly entities: readonly EntityRecord[];
}

/** One entity as stored in a block read. `id` is stable across blocks. */
export interface EntityRecord {
  readonly id: string;
  readonly kind: string;
  /** Local position inside the block. */
  readonly x: number;
  readonly y: number;
  /** Mutable gameplay fields; the loader keeps the freshest copy of these. */
  readonly state: Readonly<Record<string, unknown>>;
  /** Extra display fields (colours, labels). Immutable in this sample. */
  readonly display?: Readonly<Record<string, unknown>>;
}

/** A world-space copy of an entity plus which block instance is being drawn. */
export interface PlacedEntity {
  readonly id: string;
  readonly kind: string;
  /** The block that currently owns the single visible instance of this entity. */
  readonly blockId: string;
  readonly x: number;
  readonly y: number;
  readonly state: Readonly<Record<string, unknown>>;
  readonly display: Readonly<Record<string, unknown>>;
}

export type BlockStatus = 'unloaded' | 'loading' | 'ready' | 'failed';

export interface ReadTiming {
  /** Delay before the read settles, in manual-clock milliseconds. */
  readonly delayMs?: number;
  /** When true the read rejects with `ReadFailure`. */
  readonly fail?: boolean;
  readonly reason?: string;
}

/** One timing per request, or a single timing reused for every request of a block. */
export type BlockTiming = ReadTiming | readonly ReadTiming[];
/** Per-block timings; timing for a block can change between runs. */
export type TimingTable = Readonly<Record<string, BlockTiming>>;

export interface LoaderOptions {
  readonly blocks: readonly BlockConfig[];
  /** The clock that owns all read timers. */
  readonly clock: Clock;
  readonly timing?: TimingTable;
  readonly fallbackTiming?: ReadTiming;
}

export interface Focus {
  /** World position of the party; the block under this point plus its neighbours are resident. */
  readonly x: number;
  readonly y: number;
}

export interface BlockSnapshot {
  readonly id: string;
  readonly status: BlockStatus;
  readonly resident: boolean;
  /** Monotonic request number of the read currently in flight or last settled. */
  readonly requestSeq: number;
  /** Number of entity references this block contributes while ready. */
  readonly instances: number;
  readonly failure: { readonly requestSeq: number; readonly reason: string } | null;
}

export interface LoaderStats {
  /** Reads started, including those later discarded. */
  readonly requestsStarted: number;
  /** Reads that wrote into the scene. */
  readonly settlementsApplied: number;
  /** Reads that settled after their block left the resident set or was superseded. */
  readonly settlementsIgnored: number;
}

export interface SceneSnapshot {
  readonly timeMs: number;
  readonly focus: Focus;
  readonly focusBlock: string | null;
  readonly resident: readonly string[];
  readonly blocks: readonly BlockSnapshot[];
  /** One entry per stable entity id, regardless of how many blocks reference it. */
  readonly entities: readonly PlacedEntity[];
  readonly placedCount: number;
  /** Total references from ready blocks; larger than placedCount when entities are shared. */
  readonly referenceCount: number;
  /** Entity ids that more than one ready block currently references. */
  readonly sharedIds: readonly string[];
  readonly stats: LoaderStats;
}

/** Persistent state that survives unloading a block. */
export interface KnownEntity {
  readonly id: string;
  readonly kind: string;
  readonly state: Readonly<Record<string, unknown>>;
  /** Configured blocks that reference this entity. */
  readonly referencedBy: readonly string[];
  /** Ready blocks that currently contribute a reference. */
  readonly placedBy: readonly string[];
}

/** Structural view of the active scene, used by the preview and by scripts. */
export interface EntitySceneAdapter {
  snapshot(): SceneSnapshot;
  listBlocks(): readonly BlockSnapshot[];
  isLoading(blockId: string): boolean;
  isFailed(blockId: string): boolean;
  failureOf(blockId: string): { readonly requestSeq: number; readonly reason: string } | null;
  knownEntities(): readonly KnownEntity[];
  blockBounds(blockId: string): { readonly x: number; readonly y: number; readonly width: number; readonly height: number };
}

/** Scheduling clock for block reads. The scene owns all timers. */
export interface Clock {
  now(): number;
  schedule(timing: ReadTiming): Promise<void>;
}
