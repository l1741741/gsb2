/**
 * core.ts —— 确定性固定步长战斗模拟（纯函数层）。
 *
 * 回滚网络层（rollback.ts）和离线运行（offline.ts）都只调用 step()，
 * 因此只要输入序列相同，任何到达顺序、任何重跑次数都产生相同状态。
 *
 * 每个固定步长的处理次序（同一步内严格按此顺序，确定性来源）：
 *   1. 闪避触发：满足条件的 DODGE 扣除体力、置无敌、记录闪避方向。
 *   2. 位移：闪避中的角色按闪避方向推进，否则按移动方向推进，夹到场地内。
 *   3. 蓄力：非闪避且本步未移动且体力为正时蓄力增加（只增不清，清理由碰撞负责）。
 *   4. 体力回复（仍在碰撞结算之前）。
 *   5. 碰撞结算（仅一次）：两人距离 ≤ 碰撞半径时 ——
 *        闪避判定优先于碰撞判定：本步开始时处于无敌的角色免伤。
 *        - 两人都无敌：互相穿过，无任何效果。
 *        - 恰好一人无敌：只有非无敌方扣体力、清空蓄力、被沿连线推开。
 *        - 两人都非无敌：双方各扣体力、清空蓄力、互相推开。
 *   6. 收尾：闪避剩余时间 -1（本步触发的无敌至少覆盖这一整步）。
 *
 * 注意第 5 步就是题目要求的“同一步发生碰撞和闪避的先后次序”的落地：
 * 先在第 1 步触发闪避得到无敌，再在第 5 步做碰撞判定，所以同一步的闪避
 * 一定能豁免同一步的碰撞。
 */

// ---- 可调常量（全部按“每步”计量，时间步长固定为 1/60 秒） ----
export const TICK_SECONDS = 1 / 60;
export const ARENA = { minX: 0, maxX: 100, minY: 0, maxY: 60 } as const;
export const PLAYER_RADIUS = 3;
export const COLLISION_DISTANCE = 2 * PLAYER_RADIUS; // 圆心距 ≤ 6 即碰撞

export const MOVE_SPEED = 4; // 普通移动每步距离
export const DODGE_SPEED = 9; // 闪避推进每步距离
export const DODGE_DURATION = 6; // 闪避持续步数（含触发当步）
export const DODGE_COST = 25; // 闪避体力消耗

export const STAMINA_MAX = 100;
export const STAMINA_REGEN = 3; // 每步回复
export const COLLISION_STAMINA_LOSS = 20; // 碰撞中每一方的扣减
export const CHARGE_PER_STEP = 2; // 蓄力每步增量
export const CHARGE_MAX = 100;
export const KNOCKBACK = 6; // 碰撞推开距离

export type PlayerId = 0 | 1;
export type MoveDir = 'left' | 'right' | 'up' | 'down' | 'none';
export type Action = 'none' | 'move' | 'charge' | 'dodge';

/** 单步输入。move 时 dir 为移动方向；dodge 时 dir 为闪避方向（none 则沿朝向）。 */
export interface PlayerInput {
  action: Action;
  dir: MoveDir;
}

export interface PlayerState {
  id: PlayerId;
  x: number;
  y: number;
  stamina: number;
  charge: number;
  /** 闪避剩余步数；0 表示未在闪避。>0 即处于无敌。 */
  dodgeRemaining: number;
  facing: Exclude<MoveDir, 'none'>;
}

export interface GameState {
  step: number;
  players: [PlayerState, PlayerState];
  /** 累计碰撞事件数（每次碰撞结算 +1，用于验证重跑不重复记账）。 */
  collisionCount: number;
  /** 累计成功触发的闪避次数。 */
  dodgeCount: number;
}

export interface CollisionEvent {
  kind: 'collision';
  step: number;
  /** 本步免伤的玩家（无敌方）。 */
  invulnerable: PlayerId[];
  /** 本步实际受到碰撞惩罚的玩家。 */
  hit: PlayerId[];
}

export interface DodgeStartEvent {
  kind: 'dodgeStart';
  step: number;
  player: PlayerId;
  dir: Exclude<MoveDir, 'none'>;
}

export type SimEvent = CollisionEvent | DodgeStartEvent;

export const NEUTRAL_INPUT: PlayerInput = { action: 'none', dir: 'none' };

export function createInitialState(): GameState {
  return {
    step: 0,
    players: [
      { id: 0, x: 20, y: 30, stamina: STAMINA_MAX, charge: 0, dodgeRemaining: 0, facing: 'right' },
      { id: 1, x: 80, y: 30, stamina: STAMINA_MAX, charge: 0, dodgeRemaining: 0, facing: 'left' },
    ],
    collisionCount: 0,
    dodgeCount: 0,
  };
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

function dirVector(dir: MoveDir): { dx: number; dy: number } {
  switch (dir) {
    case 'left':
      return { dx: -1, dy: 0 };
    case 'right':
      return { dx: 1, dy: 0 };
    case 'up':
      return { dx: 0, dy: -1 };
    case 'down':
      return { dx: 0, dy: 1 };
    case 'none':
      return { dx: 0, dy: 0 };
  }
}

function sameInput(a: PlayerInput, b: PlayerInput): boolean {
  return a.action === b.action && a.dir === b.dir;
}

/** 深拷贝状态，供回滚快照使用。状态只含可结构化克隆的数据。 */
export function cloneState(s: GameState): GameState {
  return {
    step: s.step,
    collisionCount: s.collisionCount,
    dodgeCount: s.dodgeCount,
    players: [
      { ...s.players[0] },
      { ...s.players[1] },
    ],
  };
}

/**
 * 推进一个固定步长。纯函数：相同 (state, inputs) 永远得到相同结果。
 * inputs[i] 是“本步对玩家 i 生效”的输入（回滚层负责预测/修正的选择）。
 */
export function step(
  state: GameState,
  inputs: [PlayerInput, PlayerInput],
): { state: GameState; events: SimEvent[] } {
  const next = cloneState(state);
  next.step = state.step + 1;
  const events: SimEvent[] = [];
  const [p0, p1] = next.players;

  // —— 1. 闪避触发（先于一切位移与碰撞）——
  for (let i = 0; i < 2; i++) {
    const pid = i as PlayerId;
    const p = next.players[pid];
    const input = inputs[pid];
    if (
      input.action === 'dodge' &&
      p.dodgeRemaining === 0 &&
      p.stamina >= DODGE_COST
    ) {
      p.stamina -= DODGE_COST;
      p.dodgeRemaining = DODGE_DURATION;
      p.facing = input.dir === 'none' ? p.facing : (input.dir as Exclude<MoveDir, 'none'>);
      events.push({
        kind: 'dodgeStart',
        step: next.step,
        player: pid,
        dir: p.facing,
      });
      next.dodgeCount++;
    }
  }

  // —— 2. 位移 ——
  for (let i = 0; i < 2; i++) {
    const pid = i as PlayerId;
    const p = next.players[pid];
    const input = inputs[pid];
    const dodging = p.dodgeRemaining > 0;
    if (dodging) {
      const v = dirVector(p.facing);
      p.x = clamp(p.x + v.dx * DODGE_SPEED, ARENA.minX + PLAYER_RADIUS, ARENA.maxX - PLAYER_RADIUS);
      p.y = clamp(p.y + v.dy * DODGE_SPEED, ARENA.minY + PLAYER_RADIUS, ARENA.maxY - PLAYER_RADIUS);
    } else if (input.action === 'move' && input.dir !== 'none') {
      const v = dirVector(input.dir);
      p.facing = input.dir as Exclude<MoveDir, 'none'>;
      p.x = clamp(p.x + v.dx * MOVE_SPEED, ARENA.minX + PLAYER_RADIUS, ARENA.maxX - PLAYER_RADIUS);
      p.y = clamp(p.y + v.dy * MOVE_SPEED, ARENA.minY + PLAYER_RADIUS, ARENA.maxY - PLAYER_RADIUS);
    }
  }

  // —— 3. 蓄力（非闪避、本步未移动、体力为正）——
  for (let i = 0; i < 2; i++) {
    const pid = i as PlayerId;
    const p = next.players[pid];
    const input = inputs[pid];
    const moved = input.action === 'move' && input.dir !== 'none';
    if (p.dodgeRemaining === 0 && !moved && p.stamina > 0) {
      p.charge = Math.min(CHARGE_MAX, p.charge + CHARGE_PER_STEP);
    }
  }

  // —— 4. 体力回复 ——
  for (const p of next.players) {
    p.stamina = Math.min(STAMINA_MAX, p.stamina + STAMINA_REGEN);
  }

  // —— 5. 碰撞结算（每步至多一次；闪避无敌判定优先）——
  const dx = p1.x - p0.x;
  const dy = p1.y - p0.y;
  const dist = Math.hypot(dx, dy);
  if (dist <= COLLISION_DISTANCE) {
    const invuln: PlayerId[] = [];
    const hit: PlayerId[] = [];
    for (const p of next.players) {
      if (p.dodgeRemaining > 0) invuln.push(p.id);
      else hit.push(p.id);
    }
    for (const id of hit) {
      const p = next.players[id];
      p.stamina = Math.max(0, p.stamina - COLLISION_STAMINA_LOSS);
      p.charge = 0;
    }
    // 推开：沿两人连线方向，非无敌方被推；两人都非无敌则互相推开。
    const nx = dist === 0 ? 1 : dx / dist;
    const ny = dist === 0 ? 0 : dy / dist;
    const push = (p: PlayerState, sign: number) => {
      p.x = clamp(p.x + nx * KNOCKBACK * sign, ARENA.minX + PLAYER_RADIUS, ARENA.maxX - PLAYER_RADIUS);
      p.y = clamp(p.y + ny * KNOCKBACK * sign, ARENA.minY + PLAYER_RADIUS, ARENA.maxY - PLAYER_RADIUS);
    };
    if (hit.includes(0) && hit.includes(1)) {
      push(p0, -1);
      push(p1, 1);
    } else if (hit.includes(0)) {
      push(p0, -1);
    } else if (hit.includes(1)) {
      push(p1, 1);
    }
    next.collisionCount++;
    events.push({ kind: 'collision', step: next.step, invulnerable: invuln, hit });
  }

  // —— 6. 收尾：闪避计时 -1 ——
  for (const p of next.players) {
    if (p.dodgeRemaining > 0) p.dodgeRemaining -= 1;
  }

  return { state: next, events };
}

/** 规范化数字，避免浮点尾差影响哈希与跨运行对比。 */
function roundNum(v: number): number {
  return Math.round(v * 1e6) / 1e6;
}

/** 状态的确定性序列化（键序固定）。 */
export function serializeState(s: GameState): string {
  const ps = s.players.map((p) => ({
    id: p.id,
    x: roundNum(p.x),
    y: roundNum(p.y),
    stamina: roundNum(p.stamina),
    charge: roundNum(p.charge),
    dodgeRemaining: p.dodgeRemaining,
    facing: p.facing,
  }));
  return JSON.stringify({
    step: s.step,
    collisionCount: s.collisionCount,
    dodgeCount: s.dodgeCount,
    players: ps,
  });
}

/** 状态哈希：用于离线/回滚两条路径逐帧比对。 */
export function hashState(s: GameState): string {
  const text = serializeState(s);
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}

export function inputsEqual(a: PlayerInput, b: PlayerInput): boolean {
  return sameInput(a, b);
}
