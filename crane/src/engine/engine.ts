import {
  boxColumns,
  boxesCollide,
  footprintsOverlap,
  hookInsideBox,
  hooksCollide,
  levelOverlap,
} from './geometry.js';
import { getLevel } from './levels.js';
import type {
  Action,
  BoxState,
  CheckResult,
  CraneId,
  CraneState,
  GameState,
  LevelSpec,
  RejectReason,
} from './types.js';

export interface AppliedAction {
  action: Action;
  /** Snapshot of the state before the action, enabling O(1) undo. */
  before: GameState;
}

function reject(reason: RejectReason, detail: string): CheckResult {
  return { ok: false, reason, detail };
}

const OK: CheckResult = { ok: true };

export function createInitialState(level: LevelSpec): GameState {
  const cranes = {} as Record<CraneId, CraneState>;
  for (const spec of level.cranes) {
    cranes[spec.id] = {
      id: spec.id,
      rail: spec.rail,
      col: spec.col,
      level: spec.level,
      carrying: null,
    };
  }
  const boxes: Record<string, BoxState> = {};
  for (const spec of level.boxes) {
    boxes[spec.id] = {
      id: spec.id,
      size: spec.size,
      col: spec.col,
      top: spec.top,
      heldBy: [],
    };
  }
  return {
    levelId: level.id,
    turn: 0,
    status: 'playing',
    cranes,
    boxes,
  };
}

function clone(state: GameState): GameState {
  return structuredClone(state);
}

export class GameEngine {
  readonly level: LevelSpec;
  private state: GameState;
  private history: AppliedAction[] = [];

  constructor(levelOrId: LevelSpec | string, state?: GameState) {
    this.level =
      typeof levelOrId === 'string' ? getLevel(levelOrId) : levelOrId;
    this.state = state ? clone(state) : createInitialState(this.level);
  }

  getState(): GameState {
    return clone(this.state);
  }

  get turn(): number {
    return this.state.turn;
  }

  get historyLength(): number {
    return this.history.length;
  }

  /**
   * Validate an action against the current state without mutating anything.
   * Used both by apply() and by the UI's conflict preview.
   */
  check(action: Action): CheckResult {
    switch (action.type) {
      case 'move':
        return this.checkMove(action.crane, action.dir);
      case 'lift':
        return this.checkLift(action.crane);
      case 'lower':
        return this.checkLower(action.crane);
      case 'handover':
        return this.checkHandover(action.from, action.to);
      case 'syncMove':
        return this.checkSyncMove(action.dir);
      case 'undo':
        return this.history.length > 0
          ? OK
          : reject('NOTHING_TO_UNDO', '没有可撤销的动作');
      default:
        return reject('UNKNOWN_CRANE', '未知动作');
    }
  }

  /**
   * Apply an action. Rejected actions leave the state untouched and return the
   * rejection result, so a failed command never consumes a turn and never
   * enters the replay log.
   */
  apply(action: Action): CheckResult {
    const result = this.check(action);
    if (!result.ok) return result;

    if (action.type === 'undo') {
      const entry = this.history.pop();
      if (entry) this.state = entry.before;
      return OK;
    }

    const before = clone(this.state);
    this.mutate(action);
    this.state.turn += 1;
    if (this.isSolved(this.state)) this.state.status = 'solved';
    this.history.push({ action, before });
    return OK;
  }

  // ------------------------------------------------------------------ moves

  private checkMove(id: CraneId, dir: -1 | 1): CheckResult {
    const crane = this.state.cranes[id];
    if (!crane) return reject('UNKNOWN_CRANE', `吊车 ${id} 不存在`);

    // A large box must always be moved by both cranes together.
    if (crane.carrying) {
      const carried = this.state.boxes[crane.carrying];
      if (carried && carried.size === 2) {
        return reject(
          'SYNC_REQUIRED',
          '大件由双机共同托举，单机移动会把一端留在空中，请使用「双机同移」',
        );
      }
    }

    const nextCol = crane.col + dir;
    const gateError = this.gateOrBounds(crane.rail, nextCol);
    if (gateError) return gateError;

    return this.checkHorizontalPath(crane, nextCol);
  }

  private checkSyncMove(dir: -1 | 1): CheckResult {
    const a = this.state.cranes.A;
    const b = this.state.cranes.B;
    if (!a || !b) return reject('UNKNOWN_CRANE', '需要两台吊车');
    const big = this.sharedBox(a, b);
    if (!big || big.size !== 2) {
      return reject(
        'SYNC_REQUIRED',
        '双机同移仅在两车共同托举同一件大件时可用',
      );
    }
    for (const crane of [a, b]) {
      const nextCol = crane.col + dir;
      const gateError = this.gateOrBounds(crane.rail, nextCol);
      if (gateError) return gateError;
    }
    // One probe with either crane validates box/box and box/hook collisions,
    // because the two hooks move in lockstep with the box.
    return this.checkHorizontalPath(a, a.col + dir, big);
  }

  private gateOrBounds(
    rail: CraneState['rail'],
    col: number,
  ): CheckResult | null {
    if (col < 0 || col >= this.level.width) {
      return reject('OUT_OF_BOUNDS', `第 ${col} 列超出轨道范围`);
    }
    const gates = this.level.gates[rail] ?? [];
    if (gates.includes(col)) {
      return reject('GATE_BLOCKED', `第 ${col} 列的限位门禁止吊车通过`);
    }
    return null;
  }

  /**
   * Horizontal collision check for a crane (and the box it carries) stepping
   * onto `nextCol`. Collision uses half-open level intervals, so objects with
   * genuine vertical clearance pass over each other.
   */
  private checkHorizontalPath(
    crane: CraneState,
    nextCol: number,
    carriedOverride?: BoxState,
  ): CheckResult {
    const carried =
      carriedOverride ??
      (crane.carrying ? this.state.boxes[crane.carrying] : undefined);

    // Other crane hooks.
    for (const other of Object.values(this.state.cranes)) {
      if (other.id === crane.id) continue;
      // The other holder of a carried box moves in lockstep, never blocks.
      if (carried && carried.heldBy.includes(other.id)) continue;
      const probe: CraneState = { ...crane, col: nextCol };
      if (hooksCollide(probe, other)) {
        return reject(
          'CRANE_IN_WAY',
          `吊车 ${other.id} 的吊钩挡在第 ${nextCol} 列同一高度`,
        );
      }
      // Carried box sweeping into the other crane's hook.
      if (carried && other.col === nextCol && hookInsideBox(other.level, carried)) {
        return reject(
          'CRANE_IN_WAY',
          `吊车 ${other.id} 的吊钩位于箱体所占高度内，无法穿过`,
        );
      }
    }

    // Other boxes.
    for (const box of Object.values(this.state.boxes)) {
      if (carried && box.id === carried.id) continue;
      const probeBox: BoxState | undefined = carried
        ? { ...carried, col: carried.col + (nextCol - crane.col) }
        : undefined;

      if (probeBox) {
        if (boxesCollide(probeBox, box)) {
          return reject(
            'OBJECT_IN_WAY',
            `箱子 ${box.id} 高度重叠且占用相邻格，箱体不能互相穿过`,
          );
        }
      } else if (columnOverlapAt(box, nextCol) && hookInsideBox(crane.level, box)) {
        // Docking exception: an empty crane whose hook is exactly level with
        // a size-1 box may enter its column to grip it or receive a handover.
        // Size-2 boxes stay fully blocked for a single crane — they require
        // the synchronized two-crane procedure instead.
        const docking =
          box.size === 1 &&
          box.heldBy.length <= 1 &&
          !box.heldBy.includes(crane.id) &&
          crane.level === box.top;
        if (docking) continue;
        return reject(
          'OBJECT_IN_WAY',
          `箱子 ${box.id} 挡在第 ${nextCol} 列的当前高度，提升吊钩或通过交接靠泊`,
        );
      }
    }
    return OK;
  }

  // ------------------------------------------------------------------ lift

  private checkLift(id: CraneId): CheckResult {
    const crane = this.state.cranes[id];
    if (!crane) return reject('UNKNOWN_CRANE', `吊车 ${id} 不存在`);

    if (!crane.carrying) return this.checkGrip(crane);
    return this.checkRise(crane);
  }

  /** Empty crane: either grip a box on the spot, or raise a bare hook. */
  private checkGrip(crane: CraneState): CheckResult {
    const candidates = Object.values(this.state.boxes).filter((box) =>
      columnOverlapAt(box, crane.col),
    );
    if (candidates.length === 0) {
      return this.checkBareHookVertical(crane, 1);
    }

    for (const box of candidates) {
      if (!hookInsideBox(crane.level, box)) {
        return reject(
          'OBJECT_IN_WAY',
          `箱子 ${box.id} 不在吊钩当前高度，无法抓取`,
        );
      }
      if (box.heldBy.includes(crane.id)) continue;

      if (box.size === 1) {
        if (box.heldBy.length > 0) {
          return reject(
            'HANDOVER_TARGET_BUSY',
            `箱子 ${box.id} 已被 ${box.heldBy.join('、')} 托举，请通过交接获取`,
          );
        }
      } else {
        if (box.heldBy.length === 1) {
          // Second grip is legal only at the opposite end, so the two cranes
          // jointly span the whole box and neither end stays unsupported.
          const holder = this.state.cranes[box.heldBy[0]!]!;
          const oppositeCol = holder.col === box.col ? box.col + 1 : box.col;
          if (crane.col !== oppositeCol) {
            return reject(
              'BOX_PARTIALLY_HELD',
              '大件已有一端被托举，第二台车必须在另一端对位共同抓取',
            );
          }
        } else if (box.heldBy.length >= 2) {
          return reject('HANDOVER_TARGET_BUSY', '大件已被双机托举');
        } else {
          // First grip of a size-2 box is only allowed while it rests fully
          // on supports; the paired crane must grip the other end before any
          // move.
          const support = this.supportReport(box);
          if (!support.fullySupported) {
            return reject(
              'NO_BELOW_SUPPORT',
              '大件悬空时不允许单机抓取，必须双机同时托举',
            );
          }
        }
      }
    }
    return OK;
  }

  private checkRise(crane: CraneState): CheckResult {
    const carried = this.state.boxes[crane.carrying!]!;
    const riseTop = carried.top + carried.size;
    const riseBottom = carried.top;
    if (riseTop > this.level.maxLevel) {
      return reject('CEILING_REACHED', '已达到最大起升高度');
    }

    // Boxes occupying the level the box rises into.
    for (const box of Object.values(this.state.boxes)) {
      if (box.id === carried.id) continue;
      if (
        footprintsOverlap(carried, box) &&
        levelOverlap(riseBottom, carried.size, box.top, box.size)
      ) {
        return reject(
          'OBJECT_IN_WAY',
          `上方箱子 ${box.id} 阻挡起升，箱体高度不同时不能互相穿过`,
        );
      }
    }

    // The other crane's hook must not sit in the swept level interval.
    for (const other of Object.values(this.state.cranes)) {
      if (other.id === crane.id) continue;
      if (carried.heldBy.includes(other.id)) continue;
      if (
        footprintsOverlap(carried, { ...carried, col: other.col, size: 1 }) &&
        other.level >= riseBottom &&
        other.level < riseTop
      ) {
        return reject(
          'CRANE_IN_WAY',
          `吊车 ${other.id} 的吊钩挡在起升路径上`,
        );
      }
    }
    return OK;
  }

  private checkBareHookVertical(
    crane: CraneState,
    dir: 1 | -1,
  ): CheckResult {
    const next = crane.level + dir;
    if (dir === 1 && next > this.level.maxLevel) {
      return reject('CEILING_REACHED', '吊钩已达到最大起升高度');
    }
    if (dir === -1 && next < 0) {
      return reject('FLOOR_REACHED', '吊钩已在最低高度');
    }
    for (const box of Object.values(this.state.boxes)) {
      if (!columnOverlapAt(box, crane.col) || !(next >= box.top && next < box.top + box.size)) {
        continue;
      }
      // Unhook exception: a bare hook may descend through a fully landed,
      // unsupported-by-cranes box occupying the same cell, because the ground
      // (not the hook) is carrying the box. Ascending into one is still
      // blocked, and a held box always blocks.
      if (dir === -1 && box.heldBy.length === 0) continue;
      return reject(
        'OBJECT_IN_WAY',
        `箱子 ${box.id} 占据该高度，空吊钩无法穿过`,
      );
    }
    for (const other of Object.values(this.state.cranes)) {
      if (other.id === crane.id) continue;
      if (hooksCollide({ ...crane, level: next }, other)) {
        return reject('CRANE_IN_WAY', `吊车 ${other.id} 的吊钩挡在该高度`);
      }
    }
    return OK;
  }

  // ----------------------------------------------------------------- lower

  private checkLower(id: CraneId): CheckResult {
    const crane = this.state.cranes[id];
    if (!crane) return reject('UNKNOWN_CRANE', `吊车 ${id} 不存在`);
    if (!crane.carrying) return this.checkBareHookVertical(crane, -1);

    const carried = this.state.boxes[crane.carrying]!;

    // If the box rests on full supports right now, this action releases it.
    if (this.supportReport(carried).fullySupported) return OK;

    // Airborne: the action would descend by one level. Validate the swept
    // space, then evaluate support at the *destination* position — a box one
    // level above solid ground must land and release in a single command,
    // rather than getting stuck holding a box that already touches ground.
    const destTop = carried.top - 1;
    if (destTop < 0) {
      const support = this.supportReport(carried);
      return reject(
        support.reason ?? 'NO_BELOW_SUPPORT',
        support.detail ?? '下方没有完整承托面，不能把箱子留在坑上',
      );
    }
    for (const box of Object.values(this.state.boxes)) {
      if (box.id === carried.id) continue;
      if (
        footprintsOverlap(carried, box) &&
        levelOverlap(destTop, carried.size, box.top, box.size)
      ) {
        return reject('OBJECT_IN_WAY', `下方箱子 ${box.id} 阻挡下降`);
      }
    }
    for (const other of Object.values(this.state.cranes)) {
      if (other.id === crane.id || carried.heldBy.includes(other.id)) continue;
      if (
        columnOverlapAt(carried, other.col) &&
        other.level >= destTop &&
        other.level < destTop + carried.size
      ) {
        return reject('CRANE_IN_WAY', `吊车 ${other.id} 的吊钩挡在下降路径上`);
      }
    }

    const destination: BoxState = { ...carried, top: destTop };
    // A step whose destination reaches a potential landing surface (ground
    // level or another box's top face) must complete the support check:
    // half-over-pit and mixed-height supports are rejected here. Pure
    // airborne steps only need the swept-space checks already performed.
    if (destTop === 0 || this.hasSupportBeneath(destination)) {
      const landing = this.supportReport(destination);
      if (!landing.fullySupported) {
        return reject(
          landing.reason ?? 'NO_BELOW_SUPPORT',
          landing.detail ?? '下降后仍无完整承托面',
        );
      }
    }
    return OK;
  }

  // -------------------------------------------------------------- handover

  private checkHandover(fromId: CraneId, toId: CraneId): CheckResult {
    const from = this.state.cranes[fromId];
    const to = this.state.cranes[toId];
    if (!from || !to) return reject('UNKNOWN_CRANE', '交接双方都必须存在');
    if (fromId === toId) {
      return reject('HANDOVER_TARGET_BUSY', '不能交接给自己');
    }
    if (!from.carrying) {
      return reject('HANDOVER_SOURCE_EMPTY', `吊车 ${fromId} 没有托举任何箱子`);
    }
    const box = this.state.boxes[from.carrying]!;
    if (box.size === 2) {
      return reject('HANDOVER_LARGE_BOX', '大件只能双机共同托举，不能单机交接');
    }
    if (to.carrying) {
      return reject('HANDOVER_TARGET_BUSY', `吊车 ${toId} 已托举箱子 ${to.carrying}`);
    }
    if (to.col !== from.col) {
      return reject(
        'HANDOVER_POSITION',
        `交接需要两车在同一列对齐（当前 ${fromId} 在第 ${from.col} 列，${toId} 在第 ${to.col} 列）`,
      );
    }
    if (to.level !== from.level) {
      return reject(
        'HANDOVER_LEVEL',
        `交接需要吊钩与箱体顶层处于同一高度（当前 ${fromId}=${from.level}，${toId}=${to.level}）`,
      );
    }
    if (to.level !== box.top) {
      return reject(
        'HANDOVER_LEVEL',
        `吊钩高度 ${to.level} 与箱体顶层 L${box.top} 不一致，无法接管`,
      );
    }
    return OK;
  }

  // ------------------------------------------------------------- mutation

  private mutate(action: Action): void {
    switch (action.type) {
      case 'move':
        this.doMove(action.crane, action.dir);
        break;
      case 'syncMove':
        this.doSyncMove(action.dir);
        break;
      case 'lift':
        this.doLift(action.crane);
        break;
      case 'lower':
        this.doLower(action.crane);
        break;
      case 'handover':
        this.doHandover(action.from, action.to);
        break;
      case 'undo':
        break;
    }
  }

  private doMove(id: CraneId, dir: -1 | 1): void {
    const crane = this.state.cranes[id];
    const nextCol = crane.col + dir;
    if (crane.carrying) {
      const box = this.state.boxes[crane.carrying]!;
      box.col += dir;
    }
    crane.col = nextCol;
  }

  private doSyncMove(dir: -1 | 1): void {
    const a = this.state.cranes.A;
    const b = this.state.cranes.B;
    const big = this.sharedBox(a, b)!;
    big.col += dir;
    a.col += dir;
    b.col += dir;
  }

  private doLift(id: CraneId): void {
    const crane = this.state.cranes[id];
    if (!crane.carrying) {
      const target = Object.values(this.state.boxes).find(
        (box) =>
          columnOverlapAt(box, crane.col) && hookInsideBox(crane.level, box),
      );
      if (target) {
        target.heldBy.push(crane.id);
        crane.carrying = target.id;
        // Hook presentation aligns with the box's top cell.
        crane.level = target.top;
        return;
      }
      crane.level += 1;
      return;
    }
    const box = this.state.boxes[crane.carrying]!;
    box.top += 1;
    for (const holderId of box.heldBy) {
      this.state.cranes[holderId].level = box.top;
    }
  }

  private doLower(id: CraneId): void {
    const crane = this.state.cranes[id];
    if (!crane.carrying) {
      crane.level -= 1;
      return;
    }
    const box = this.state.boxes[crane.carrying]!;
    const destTop = box.top - 1;
    const canDescend = destTop >= 0;

    if (canDescend) {
      const destination: BoxState = { ...box, top: destTop };
      const lands = destTop === 0 || this.hasSupportBeneath(destination);
      if (lands && this.supportReport(destination).fullySupported) {
        // Lands on a complete support surface: settle and release.
        box.top = destTop;
        this.releaseBox(box);
        return;
      }
      // Still airborne after the step: keep holding and descend.
      box.top = destTop;
      for (const holderId of box.heldBy) {
        this.state.cranes[holderId].level = box.top;
      }
      return;
    }

    // Already at the lowest level. Release only when the box is fully
    // supported; checkLower guarantees this branch is not reached otherwise.
    if (this.supportReport(box).fullySupported) {
      this.releaseBox(box);
    }
  }

  /** True if any bottom cell of the probe box meets another box's top face. */
  private hasSupportBeneath(probe: BoxState): boolean {
    return boxColumns(probe).some((col) =>
      Object.values(this.state.boxes).some(
        (other) =>
          other.id !== probe.id &&
          columnOverlapAt(other, col) &&
          other.top + other.size === probe.top &&
          other.heldBy.length === 0,
      ),
    );
  }

  private releaseBox(box: BoxState): void {
    // The box has just settled at its current top; every holder's hook
    // detaches at that level so subsequent bare-hook moves are consistent.
    for (const holderId of box.heldBy) {
      const holder = this.state.cranes[holderId];
      holder.carrying = null;
      holder.level = box.top;
    }
    box.heldBy = [];
  }

  private doHandover(fromId: CraneId, toId: CraneId): void {
    const from = this.state.cranes[fromId];
    const to = this.state.cranes[toId];
    const box = this.state.boxes[from.carrying!]!;
    box.heldBy = box.heldBy.filter((holder) => holder !== fromId);
    box.heldBy.push(toId);
    from.carrying = null;
    to.carrying = box.id;
    // The receiver's hook was validated at box.top; keep that real level
    // instead of overwriting it, so subsequent lowers act on the box.
  }

  // -------------------------------------------------------------- support

  /**
   * Support analysis for a (possibly moved) box. A placed box is legal only
   * when every bottom cell is supported at exactly the same level:
   * - by the ground (level 0) on a non-pit column, or
   * - by the top face of another fully landed box directly underneath.
   * Pit columns provide no support, so a box half over a pit is rejected;
   * mixed-height supports are rejected as an uneven/adjacency failure.
   */
  supportReport(box: BoxState): {
    fullySupported: boolean;
    reason?: RejectReason;
    detail?: string;
  } {
    const bottom = box.top;
    const supportHeights: number[] = [];
    for (const col of boxColumns(box)) {
      if (this.level.pits.includes(col)) {
        if (bottom === 0) {
          return {
            fullySupported: false,
            reason: 'HALF_OVER_PIT',
            detail: `第 ${col} 列是坑位，半个箱子会漂在坑上，不能放下`,
          };
        }
      } else if (bottom === 0) {
        supportHeights.push(0);
        continue;
      }

      const under = Object.values(this.state.boxes).find(
        (other) =>
          other.id !== box.id &&
          columnOverlapAt(other, col) &&
          other.top + other.size === bottom &&
          other.heldBy.length === 0,
      );
      if (!under) {
        return {
          fullySupported: false,
          reason: 'NO_BELOW_SUPPORT',
          detail: `第 ${col} 列下方第 ${bottom - 1} 层没有承托物或地面`,
        };
      }
      supportHeights.push(under.top + under.size);
    }
    const first = supportHeights[0];
    if (supportHeights.some((height) => height !== first)) {
      return {
        fullySupported: false,
        reason: 'UNEVEN_SUPPORT',
        detail: '邻接承托面高度不一致，箱子会倾斜，不能放下',
      };
    }
    return { fullySupported: true };
  }

  // ---------------------------------------------------------------- goals

  isSolved(state: GameState = this.state): boolean {
    for (const goal of this.level.goals) {
      const box = state.boxes[goal.boxId];
      if (!box) return false;
      if (box.heldBy.length > 0) return false;
      if (box.col !== goal.col) return false;
      if (box.top !== 0) return false;
    }
    return true;
  }

  private sharedBox(a: CraneState, b: CraneState): BoxState | null {
    if (!a.carrying || a.carrying !== b.carrying) return null;
    return this.state.boxes[a.carrying] ?? null;
  }
}

function columnOverlapAt(
  box: Pick<BoxState, 'col' | 'size'>,
  col: number,
): boolean {
  return col >= box.col && col < box.col + box.size;
}
