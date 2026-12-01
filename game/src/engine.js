/**
 * 磁力推拉谜题核心引擎（纯逻辑，无 DOM 依赖）。
 *
 * 设计要点：每一回合所有零件的移动是一次性同时结算的，
 * 结果只取决于回合开始时的局面，与零件的遍历顺序无关。
 *
 * 结算分两步：
 *   1. computeIntents —— 根据当前局面为每个零件算出“拟移动格”（或受阻原因）。
 *   2. resolveIntents —— 在静态意图图上做确定性冲突消解（争抢、互拉、串联、墙角）。
 *
 * resolveIntents 是一个纯函数：同样的 (parts, intents, isSolid) 永远给出同样的
 * 结果，因此洗牌零件顺序不会改变局面（有测试保证）。
 */

export const DIRS = Object.freeze({
  up: Object.freeze({ x: 0, y: -1 }),
  down: Object.freeze({ x: 0, y: 1 }),
  left: Object.freeze({ x: -1, y: 0 }),
  right: Object.freeze({ x: 1, y: 0 }),
});

export const POLARITY = Object.freeze({ attract: 'attract', repel: 'repel' });

/** 受阻原因码 -> 给玩家看的中文说明。 */
export const BLOCK_REASONS = Object.freeze({
  wall: '被墙挡住',
  cart: '被推车挡住',
  pole: '被磁桩挡住',
  jammed: '被不动的零件顶住',
  chain: '连锁前方受阻',
  contest: '争抢同一格，双方停住',
  mutual: '互相拉扯换位，双方停住',
  torn: '被多个磁源拉扯，僵持不动',
  loop: '循环依赖，全部停住',
});

const key = (x, y) => `${x},${y}`;

/* ------------------------------------------------------------------ */
/* 关卡解析                                                            */
/* ------------------------------------------------------------------ */

/**
 * 关卡字符表：
 *   '#' 墙        '.' 地板
 *   'C' 推车      'A'-'Z' 零件（字母即编号）
 *   'a'-'z' 目标格（小写字母对应同字母零件）
 *   '+' 永久吸极磁桩   '-' 永久斥极磁桩
 */
export function parseLevel(def) {
  const rows = def.map.trim().split('\n').map((line) => line.trimEnd());
  const height = rows.length;
  const width = Math.max(...rows.map((r) => r.length));
  const walls = new Set();
  const poles = [];
  const parts = [];
  const targets = new Map();
  let cart = null;

  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < rows[y].length; x += 1) {
      const ch = rows[y][x];
      if (ch === '#') walls.add(key(x, y));
      else if (ch === 'C') cart = { x, y };
      else if (ch === '+') poles.push({ x, y, polarity: POLARITY.attract });
      else if (ch === '-') poles.push({ x, y, polarity: POLARITY.repel });
      else if (ch >= 'A' && ch <= 'Z') parts.push({ id: ch, x, y });
      else if (ch >= 'a' && ch <= 'z') targets.set(ch.toUpperCase(), { x, y });
    }
  }
  if (!cart) throw new Error('关卡缺少推车 C');
  for (const part of parts) {
    if (!targets.has(part.id)) throw new Error(`零件 ${part.id} 缺少对应目标格`);
  }
  return {
    name: def.name ?? '未命名关卡',
    width,
    height,
    walls,
    poles,
    parts,
    targets,
    cart,
    polarity: def.polarity ?? POLARITY.attract,
  };
}

export function createGame(level) {
  return {
    level,
    cart: { ...level.cart },
    polarity: level.polarity,
    parts: level.parts.map((p) => ({ ...p })),
    turn: 0,
    won: false,
  };
}

export function isWall(level, x, y) {
  return x < 0 || y < 0 || x >= level.width || y >= level.height || level.walls.has(key(x, y));
}

function poleAt(level, x, y) {
  return level.poles.find((p) => p.x === x && p.y === y) ?? null;
}

/** 零件不可进入的格子：墙、界外、推车、磁桩。 */
export function isSolidForPart(state, x, y) {
  return isWall(state.level, x, y)
    || (state.cart.x === x && state.cart.y === y)
    || poleAt(state.level, x, y) !== null;
}

/* ------------------------------------------------------------------ */
/* 第 1 步：受力分析（每个零件的拟移动方向）                            */
/* ------------------------------------------------------------------ */

/** 从 from 沿 (sx, sy) 到目标之间没有墙（不含起点，含终点格本身允许是磁源）。 */
function lineOfSightClear(level, from, sx, sy, distance) {
  for (let i = 1; i < distance; i += 1) {
    if (isWall(level, from.x + sx * i, from.y + sy * i)) return false;
  }
  return true;
}

/** 当前局面下所有磁源（推车 + 永久磁桩）。 */
export function fieldSources(state) {
  return [
    { x: state.cart.x, y: state.cart.y, polarity: state.polarity, kind: 'cart' },
    ...state.level.poles.map((p) => ({ ...p, kind: 'pole' })),
  ];
}

/**
 * 为每个零件计算受力：
 *  - 与磁源同行或同列、且中间无墙时受到 1 格推力/拉力；
 *  - 多个磁源方向一致则叠加为同一方向；
 *  - 方向不一致（含相反、垂直）则为“拉扯”，零件僵持不动。
 *
 * 返回 Map<partId, { intent: {x,y}|null, forces: [{dx,dy,kind}], torn: boolean }>
 */
export function analyzeField(state) {
  const sources = fieldSources(state);
  const result = new Map();
  for (const part of state.parts) {
    const forces = [];
    for (const src of sources) {
      const dx = src.x - part.x;
      const dy = src.y - part.y;
      if (dx !== 0 && dy !== 0) continue; // 不在同一行/列
      if (dx === 0 && dy === 0) continue;
      const sx = Math.sign(dx);
      const sy = Math.sign(dy);
      const distance = Math.abs(dx) + Math.abs(dy);
      if (!lineOfSightClear(state.level, part, sx, sy, distance)) continue;
      const sign = src.polarity === POLARITY.attract ? 1 : -1;
      forces.push({ dx: sx * sign, dy: sy * sign, kind: src.kind });
    }
    const distinct = new Set(forces.map((f) => key(f.dx, f.dy)));
    if (distinct.size > 1) {
      result.set(part.id, { intent: null, forces, torn: true });
    } else if (distinct.size === 1) {
      const f = forces[0];
      result.set(part.id, { intent: { x: part.x + f.dx, y: part.y + f.dy }, forces, torn: false });
    } else {
      result.set(part.id, { intent: null, forces, torn: false });
    }
  }
  return result;
}

/* ------------------------------------------------------------------ */
/* 第 2 步：同时结算（顺序无关的冲突消解）                              */
/* ------------------------------------------------------------------ */

/**
 * 纯函数：给定零件位置与每个零件的拟移动格，同时结算。
 *
 * 规则（全部只读回合开始时的局面，因此与遍历顺序无关）：
 *  - 拟移动格是墙/界外/推车/磁桩 -> 不动（wall/cart/pole）；
 *  - 两个以上零件想要同一格 -> 全部不动（contest）；
 *  - A 想去 B 的格子而 B 想去 A 的格子 -> 双方不动（mutual）；
 *  - A 想去 B 的格子而 B 本回合不动 -> A 不动（jammed）；
 *  - A 想去 B 的格子而 B 也想移动 -> 串联：B 能动 A 才能动，B 受阻则 A 受阻（chain）；
 *  - 意图成环 -> 环上全部不动（loop）。
 *
 * @param {Array<{id:string,x:number,y:number}>} parts
 * @param {Map<string,{x:number,y:number}|null>} intents
 * @param {(x:number,y:number)=>boolean} isSolid 零件不可进入的格子
 * @returns {{moves:Array<{id:string,from:{x:number,y:number},to:{x:number,y:number}}>,
 *            blocks:Array<{id:string,reason:string,detail?:any}>}}
 */
export function resolveIntents(parts, intents, isSolid) {
  const byId = new Map(parts.map((p) => [p.id, p]));
  const occupied = new Map(parts.map((p) => [key(p.x, p.y), p.id]));
  const blocks = new Map(); // id -> {reason, detail}

  // 静态障碍
  for (const part of parts) {
    const t = intents.get(part.id);
    if (!t) continue;
    if (isSolid(t.x, t.y)) blocks.set(part.id, { reason: 'solid', at: { ...t } });
  }

  // 争抢同格
  const claimants = new Map();
  for (const part of parts) {
    const t = intents.get(part.id);
    if (!t || blocks.has(part.id)) continue;
    const k = key(t.x, t.y);
    if (!claimants.has(k)) claimants.set(k, []);
    claimants.get(k).push(part.id);
  }
  for (const ids of claimants.values()) {
    if (ids.length > 1) {
      for (const id of ids) blocks.set(id, { reason: 'contest', detail: [...ids].sort() });
    }
  }

  // 串联 / 互拉 / 循环：在意图图上做带记忆的可达性判定。
  // canMove(p) 只依赖静态意图图，因此结果唯一、与求值顺序无关。
  const memo = new Map();
  const canMove = (id, stack) => {
    if (blocks.has(id)) return false;
    if (memo.has(id)) return memo.get(id);
    if (stack.has(id)) {
      for (const cid of stack) {
        if (!blocks.has(cid)) blocks.set(cid, { reason: 'loop' });
      }
      return false;
    }
    const t = intents.get(id);
    const blockerId = occupied.get(key(t.x, t.y));
    if (blockerId === undefined || blockerId === id) {
      memo.set(id, true);
      return true;
    }
    const blockerIntent = intents.get(blockerId);
    const me = byId.get(id);
    if (!blockerIntent) {
      blocks.set(id, { reason: 'jammed', detail: blockerId });
      memo.set(id, false);
      return false;
    }
    if (blockerIntent.x === me.x && blockerIntent.y === me.y) {
      blocks.set(id, { reason: 'mutual', detail: blockerId });
      if (!blocks.has(blockerId)) blocks.set(blockerId, { reason: 'mutual', detail: id });
      memo.set(id, false);
      memo.set(blockerId, false);
      return false;
    }
    stack.add(id);
    const ok = canMove(blockerId, stack);
    stack.delete(id);
    if (!ok) {
      if (!blocks.has(id)) blocks.set(id, { reason: 'chain', detail: blockerId });
      memo.set(id, false);
      return false;
    }
    memo.set(id, true);
    return true;
  };

  for (const part of parts) {
    if (intents.get(part.id)) canMove(part.id, new Set());
  }

  const moves = [];
  const blockList = [];
  for (const part of parts) {
    const t = intents.get(part.id);
    if (!t) continue;
    if (blocks.has(part.id)) {
      blockList.push({ id: part.id, ...blocks.get(part.id) });
    } else {
      moves.push({ id: part.id, from: { x: part.x, y: part.y }, to: { ...t } });
    }
  }
  return { moves, blocks: blockList };
}

/** 'solid' 细分为墙/推车/磁桩，便于向玩家解释。 */
function classifySolid(state, x, y) {
  if (isWall(state.level, x, y)) return 'wall';
  if (state.cart.x === x && state.cart.y === y) return 'cart';
  return 'pole';
}

/**
 * 对当前局面做一次完整的磁力结算（不修改 state）。
 * 返回 { moves, blocks, analysis }，blocks 中 reason 均为 BLOCK_REASONS 的键。
 */
export function resolveField(state) {
  const analysis = analyzeField(state);
  const intents = new Map();
  const blocks = [];
  for (const part of state.parts) {
    const info = analysis.get(part.id);
    if (info.torn) {
      blocks.push({ id: part.id, reason: 'torn', detail: info.forces.length });
      intents.set(part.id, null);
    } else {
      intents.set(part.id, info.intent);
    }
  }
  const { moves, blocks: moveBlocks } = resolveIntents(
    state.parts,
    intents,
    (x, y) => isSolidForPart(state, x, y),
  );
  for (const block of moveBlocks) {
    if (block.reason === 'solid') {
      blocks.push({ id: block.id, reason: classifySolid(state, block.at.x, block.at.y) });
    } else {
      blocks.push(block);
    }
  }
  return { moves, blocks, analysis };
}

/* ------------------------------------------------------------------ */
/* 回合推进                                                            */
/* ------------------------------------------------------------------ */

export function checkWin(state) {
  return state.parts.every((p) => {
    const t = state.level.targets.get(p.id);
    return t && t.x === p.x && t.y === p.y;
  });
}

function cloneState(state) {
  return {
    level: state.level,
    cart: { ...state.cart },
    polarity: state.polarity,
    parts: state.parts.map((p) => ({ ...p })),
    turn: state.turn,
    won: state.won,
  };
}

/**
 * 执行一个回合动作：{type:'move',dir} 或 {type:'toggle'}。
 * 成功返回 {ok:true, state, events}；非法动作返回 {ok:false, reason}，不消耗回合。
 * events = { action, moves, blocks }，供界面展示与回放。
 */
export function applyAction(state, action) {
  if (state.won) return { ok: false, reason: 'won' };
  const next = cloneState(state);

  if (action.type === 'toggle') {
    next.polarity = next.polarity === POLARITY.attract ? POLARITY.repel : POLARITY.attract;
  } else if (action.type === 'move') {
    const d = DIRS[action.dir];
    if (!d) return { ok: false, reason: 'bad-dir' };
    const nx = state.cart.x + d.x;
    const ny = state.cart.y + d.y;
    if (isWall(state.level, nx, ny)) return { ok: false, reason: 'wall' };
    if (poleAt(state.level, nx, ny)) return { ok: false, reason: 'pole' };
    if (state.parts.some((p) => p.x === nx && p.y === ny)) return { ok: false, reason: 'part' };
    next.cart = { x: nx, y: ny };
  } else {
    return { ok: false, reason: 'bad-action' };
  }

  const { moves, blocks } = resolveField(next);
  for (const move of moves) {
    const part = next.parts.find((p) => p.id === move.id);
    part.x = move.to.x;
    part.y = move.to.y;
  }
  next.turn += 1;
  next.won = checkWin(next);
  return { ok: true, state: next, events: { action, moves, blocks } };
}

/* ------------------------------------------------------------------ */
/* 会话：撤销 / 重开 / 回放                                             */
/* ------------------------------------------------------------------ */

export class Session {
  constructor(level) {
    this.level = level;
    this.initial = createGame(level);
    this.state = this.initial;
    /** @type {Array<{state:object, action:object, events:object}>} */
    this.history = [];
  }

  get actions() {
    return this.history.map((h) => h.action);
  }

  act(action) {
    const result = applyAction(this.state, action);
    if (!result.ok) return result;
    this.history.push({ state: this.state, action, events: result.events });
    this.state = result.state;
    return result;
  }

  undo() {
    const entry = this.history.pop();
    if (!entry) return null;
    this.state = entry.state;
    return entry;
  }

  restart() {
    this.state = this.initial;
    this.history = [];
  }

  /** 回放：从头逐步重放已记录的动作。step(i) 应用第 i 步，返回是否还有下一步。 */
  beginReplay() {
    const actions = this.actions;
    this.restart();
    let cursor = 0;
    return {
      total: actions.length,
      hasNext: () => cursor < actions.length,
      step: () => {
        if (cursor >= actions.length) return null;
        const result = this.act(actions[cursor]);
        cursor += 1;
        return result;
      },
    };
  }
}
