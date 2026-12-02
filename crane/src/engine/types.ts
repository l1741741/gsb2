/**
 * Static level definitions and the state model for the crane puzzle.
 *
 * Board layout (top-down view):
 * - Two rail rows (top = 0, bottom = 1), each with `width` cells.
 * - A gap row between the rails. Boxes span both rails and the gap, so a box
 *   of size N occupies columns [col, col + N) over all three rows.
 * - A crane stands on exactly one rail cell. Its hook may sit on levels
 *   0..maxLevel. A box of size N spans levels [top, top + N); a hook is a
 *   point at its level.
 */

export type CraneId = 'A' | 'B';
export type Rail = 0 | 1;

export interface CraneSpec {
  id: CraneId;
  rail: Rail;
  col: number;
  /** Initial hook level for an empty crane. */
  level: number;
}

export interface BoxSpec {
  id: string;
  /** Footprint width in cells; also the box height (levels). */
  size: 1 | 2;
  col: number;
  /** Lowest level the box occupies. */
  top: number;
}

export interface GoalSpec {
  boxId: string;
  col: number;
}

export interface LevelSpec {
  id: string;
  name: string;
  brief: string;
  width: number;
  maxLevel: number;
  /** Pit cells: a placed box gets no support from these columns. */
  pits: number[];
  /** Fixed buffer gates: rail -> columns that crane hooks can never enter. */
  gates: Readonly<Partial<Record<Rail, number[]>>>;
  cranes: CraneSpec[];
  boxes: BoxSpec[];
  goals: GoalSpec[];
}

export interface CraneState {
  id: CraneId;
  rail: Rail;
  col: number;
  level: number;
  /** Carried box id, or null when empty-handed. */
  carrying: string | null;
}

export interface BoxState {
  id: string;
  size: 1 | 2;
  col: number;
  top: number;
  /** Crane ids currently gripping the box (0, 1 or 2). */
  heldBy: CraneId[];
}

export type GameStatus = 'playing' | 'solved';

export interface GameState {
  levelId: string;
  turn: number;
  status: GameStatus;
  cranes: Record<CraneId, CraneState>;
  boxes: Record<string, BoxState>;
}

/**
 * Player actions. Every legal action consumes exactly one turn; rejected
 * actions never reach the log and never increment the turn counter.
 */
export type Action =
  | { type: 'move'; crane: CraneId; dir: -1 | 1 }
  | { type: 'lift'; crane: CraneId }
  | { type: 'lower'; crane: CraneId }
  | { type: 'handover'; from: CraneId; to: CraneId }
  | { type: 'syncMove'; dir: -1 | 1 }
  | { type: 'undo' };

/** Machine-readable rejection codes; ui.ts maps them to Chinese text. */
export type RejectReason =
  | 'UNKNOWN_CRANE'
  | 'OUT_OF_BOUNDS'
  | 'GATE_BLOCKED'
  | 'BOX_PARTIALLY_HELD'
  | 'NO_BELOW_SUPPORT'
  | 'HALF_OVER_PIT'
  | 'UNEVEN_SUPPORT'
  | 'OBJECT_IN_WAY'
  | 'CRANE_IN_WAY'
  | 'CEILING_REACHED'
  | 'FLOOR_REACHED'
  | 'HANDOVER_POSITION'
  | 'HANDOVER_LEVEL'
  | 'HANDOVER_TARGET_BUSY'
  | 'HANDOVER_SOURCE_EMPTY'
  | 'HANDOVER_LARGE_BOX'
  | 'NOT_CARRYING'
  | 'SYNC_REQUIRED'
  | 'NOTHING_TO_UNDO';

export interface CheckResult {
  ok: boolean;
  reason?: RejectReason;
  /** Human-oriented detail for the preview/conflict panel. */
  detail?: string;
}
