// Simultaneous magnetic resolution.
//
// The whole point of this module is that the outcome of a turn never depends
// on the order in which parts are visited. Resolution happens in two stages:
//
//   1. Intent stage — every part computes its one-step intent from the SAME
//      pre-turn snapshot (cart position/pole and all part positions). No
//      intent looks at another part's result.
//
//   2. Conflict stage — intents form a functional directed graph (each part
//      has out-degree 0 when staying, otherwise 1). A monotone blocking
//      fixed-point plus cycle detection decides who actually moves. All
//      rules below are set-based, so iterating parts in any order converges
//      to the identical result (covered by shuffle tests).
//
// Blocking rules, applied until no new part becomes blocked:
//
//   - wall:      intent enters a wall or leaves the board.
//   - cart:      intent enters the cart's cell.
//   - stayer:    intent enters the cell of a part that feels no force and
//                stays put.
//   - cycle:     a directed cycle of moving parts (on a grid with cardinal
//                moves this is only an adjacent two-part swap) cannot
//                resolve; every part on the cycle stops.
//   - chain:     a blocked part occupies the cell its moving neighbour
//                intends to enter, so the neighbour stops too; the block
//                propagates backward along the whole push chain.
//
// No "two movers contest one empty cell" rule is needed. A single cart's
// field only acts along its own row and column: two parts on the same axis
// receive parallel intents and never converge, while parts on perpendicular
// axes target distinct cells. The only shared target two intents can have
// is the cart cell itself, which the cart rule already covers.

import { DIRS, DIR_LIST, hasLineOfSight, isWall, key, oppositePole } from './model.js';

export const REASONS = Object.freeze({
  wall: 'wall',
  cart: 'cart',
  stayer: 'stayer',
  cycle: 'cycle',
  chain: 'chain',
});

export const REASON_TEXT_ZH = Object.freeze({
  wall: '前方是墙（窄通道尽头）',
  cart: '手推车占据该格，零件无法进入',
  stayer: '前方零件本回合静止，串联推挤被顶住',
  cycle: '相邻零件试图互换位置，互换锁定，双方停住',
  chain: '被前方受阻的零件串联顶住',
  'cart-part': '零件占据该格，手推车无法直接推挤',
});

const REASON_RANK = Object.freeze({
  wall: 0,
  cart: 1,
  stayer: 2,
  cycle: 3,
  chain: 4,
});

function rankBetter(existing, candidate) {
  if (existing === undefined) return true;
  return REASON_RANK[candidate] < REASON_RANK[existing];
}

// Stage 1: per-part magnetic intent computed from the shared snapshot.
// A part is influenced only when it shares a row or column with the cart
// and no wall lies between them. The cart's magnetic field is symmetric:
// opposite poles attract (step toward the cart), equal poles repel (step
// away from it).
export function magneticIntents(level, state) {
  const { cart, parts } = state;
  const intents = new Map();

  for (const part of parts) {
    const aligned = part.x === cart.x || part.y === cart.y;
    if (!aligned || !hasLineOfSight(level, part.x, part.y, cart.x, cart.y)) {
      intents.set(part.id, { partId: part.id, dir: null, tx: part.x, ty: part.y, force: null });
      continue;
    }

    const attract = part.pole !== cart.pole;
    let dx;
    let dy;
    if (part.x === cart.x) {
      dx = 0;
      dy = attract ? Math.sign(cart.y - part.y) : -Math.sign(cart.y - part.y);
    } else {
      dx = attract ? Math.sign(cart.x - part.x) : -Math.sign(cart.x - part.x);
      dy = 0;
    }
    // Same cell cannot occur (cart and parts never share a cell), so the
    // sign expression above is always a real cardinal direction.
    const dir = DIR_LIST.find((d) => d.x === dx && d.y === dy);
    intents.set(part.id, {
      partId: part.id,
      dir,
      tx: part.x + dx,
      ty: part.y + dy,
      force: attract ? 'attract' : 'repel',
    });
  }

  return { intents };
}

// Stage 2: order-independent conflict resolution over the intent graph.
//
// Treat every part as a node. A part with no magnetic intent is a static
// node; a part with an intent is a directed edge from its current cell to
// its target cell. Resolution marks nodes blocked with a monotone fixed
// point, then detects cycles. Every step is set-based, so part iteration
// order cannot affect the outcome.
export function resolveMagnetism(level, state) {
  const { intents } = magneticIntents(level, state);
  const movingIds = [...intents.values()].filter((i) => i.dir).map((i) => i.partId);
  const blocked = new Map(); // partId -> primary reason code
  const mark = (id, reason) => {
    if (rankBetter(blocked.get(id), reason)) blocked.set(id, reason);
  };

  const byId = new Map(state.parts.map((part) => [part.id, part]));
  const occupantOf = (x, y) =>
    state.parts.find((part) => part.x === x && part.y === y) ?? null;

  // Rule 1 — fixed obstacles derived solely from the snapshot.
  for (const id of movingIds) {
    const intent = intents.get(id);
    if (isWall(level, intent.tx, intent.ty)) {
      mark(id, REASONS.wall);
    } else if (intent.tx === state.cart.x && intent.ty === state.cart.y) {
      mark(id, REASONS.cart);
    }
  }

  // Rule 2 — monotone blocking fixed point. Each pass may only ADD blocks
  // and reads the snapshot plus the current blocked set, so the least fixed
  // point is unique and independent of iteration order.
  let changed = true;
  while (changed) {
    changed = false;
    for (const id of movingIds) {
      if (blocked.has(id)) continue;
      const intent = intents.get(id);
      const occupant = occupantOf(intent.tx, intent.ty);
      if (!occupant) continue;
      const occupantIntent = intents.get(occupant.id);

      // 2a. The occupant will still be in that cell: static (no force) or
      // already blocked. Static obstacle -> stayer, blocked mover -> chain.
      const occupantStays = !occupantIntent.dir || blocked.has(occupant.id);
      if (occupantStays) {
        mark(id, occupantIntent.dir ? REASONS.chain : REASONS.stayer);
        changed = true;
        continue;
      }

      // 2b. Both move and exchange cells: each one's target is the other's
      // snapshot cell AND the other's target is this one's snapshot cell.
      // That mutual condition is precisely a two-body swap; same-direction
      // follow motion (the occupant vacates into a different cell) is not
      // locked here — if the follower later cannot enter because the leader
      // became blocked, rule 2a catches it on the next fixed-point pass.
      const part = byId.get(id);
      const mutualSwap =
        occupantIntent.tx === part.x &&
        occupantIntent.ty === part.y &&
        intent.tx === occupant.x &&
        intent.ty === occupant.y;
      if (mutualSwap) {
        mark(id, REASONS.cycle);
        mark(occupant.id, REASONS.cycle);
        changed = true;
      }
    }
  }

  // Defensive graph check: Kahn leaf pruning over the surviving movers
  // guarantees no longer directed cycle can ever move. Cardinal one-step
  // intents cannot form one (2b already catches the two-node swap), so this
  // normally prunes every survivor; it exists to make the guarantee explicit.
  const survivors = movingIds.filter((id) => !blocked.has(id));
  const survivorSet = new Set(survivors);
  const originalCellOf = new Map(
    survivors.map((id) => [key(byId.get(id).x, byId.get(id).y), id]),
  );
  const nextOf = new Map();
  const indegree = new Map(survivors.map((id) => [id, 0]));
  for (const id of survivors) {
    const intent = intents.get(id);
    const targetId = originalCellOf.get(key(intent.tx, intent.ty)) ?? null;
    nextOf.set(id, targetId);
    if (targetId && survivorSet.has(targetId)) {
      indegree.set(targetId, indegree.get(targetId) + 1);
    }
  }
  const leaves = survivors.filter((id) => indegree.get(id) === 0);
  const removed = new Set();
  while (leaves.length) {
    const id = leaves.pop();
    removed.add(id);
    const targetId = nextOf.get(id);
    if (targetId && survivorSet.has(targetId) && !removed.has(targetId)) {
      indegree.set(targetId, indegree.get(targetId) - 1);
      if (indegree.get(targetId) === 0) leaves.push(targetId);
    }
  }
  for (const id of survivors) {
    if (!removed.has(id)) mark(id, REASONS.cycle);
  }

  // Materialise the result in a canonical (part-id) order; positions of
  // blocked parts stay exactly where they were in the snapshot.
  const results = state.parts.map((part) => {
    const intent = intents.get(part.id);
    const reason = blocked.get(part.id) ?? null;
    const moves = Boolean(intent.dir) && !reason;
    return {
      partId: part.id,
      from: { x: part.x, y: part.y },
      to: moves ? { x: intent.tx, y: intent.ty } : { x: part.x, y: part.y },
      force: intent.force, // 'attract' | 'repel' | null
      moves,
      reason,
    };
  });

  return {
    intents,
    results,
    moved: results.filter((r) => r.moves),
    blocked: results.filter((r) => r.reason),
  };
}

// Direction the cart would try to walk in (for previews and validation).
export function cartTarget(state, dir) {
  return { x: state.cart.x + dir.x, y: state.cart.y + dir.y };
}

export function partAt(state, x, y) {
  return state.parts.find((part) => part.x === x && part.y === y) ?? null;
}

// Why a cart step is rejected, or null when it is legal. Rejected actions
// do not consume a turn.
export function cartBlockReason(level, state, dir) {
  const target = cartTarget(state, dir);
  if (isWall(level, target.x, target.y)) return REASONS.wall;
  if (partAt(state, target.x, target.y)) return 'cart-part';
  return null;
}

export { DIRS, oppositePole };
