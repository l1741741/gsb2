// 蜂巢搬运引擎：纯函数/状态机，无 DOM、无随机数、无时间依赖。
// 同一关卡 + 同一动作序列必然得到同一结果（回放的基础）。

import {
  DIR_COUNT,
  DIRECTIONS,
  add,
  beamEnds,
  dirVector,
  key,
  lineCells,
  normalizeDir,
  rotateCellAround,
  rotateDir,
  same,
  sub,
  sweepRotate,
} from './hex.js';

export const CARRIERS = Object.freeze(['A', 'B']);
export const ENDPOINTS = Object.freeze(['anchor', 'tail']);

// 结果码（稳定字符串，测试与 UI 文案共用）。
export const Result = Object.freeze({
  OK: 'ok',
  OUT_OF_BOUNDS: 'out-of-bounds',
  OBSTACLE: 'obstacle',
  OCCUPIED: 'occupied',
  CONVEYOR_AGAINST: 'conveyor-against',
  CONVEYOR_BLOCKED: 'conveyor-blocked',
  NOT_YOUR_TURN: 'not-your-turn',
  NOT_HOLDING: 'not-holding',
  ALREADY_HOLDING: 'already-holding',
  NOT_AT_ENDPOINT: 'not-at-endpoint',
  ENDPOINT_HELD: 'endpoint-held',
  NOT_THE_PIVOT_HOLDER: 'not-the-pivot-holder',
  MISSING_SUPPORT: 'missing-support',
  SWEEP_OBSTACLE: 'sweep-obstacle',
  SWEEP_OCCUPIED: 'sweep-occupied',
  BAD_ACTION: 'bad-action',
  ALREADY_WON: 'already-won',
});

export class EngineError extends Error {
  constructor(code, message) {
    super(message ?? code);
    this.name = 'EngineError';
    this.code = code;
  }
}

// ---------- 关卡校验与状态构造 ----------

export function createGame(level) {
  validateLevel(level);
  const board = {
    floor: new Map(level.floor.map((cell) => [key(cell.q, cell.r), { ...cell }])),
    obstacles: new Set(level.obstacles.map((cell) => key(cell.q, cell.r))),
    conveyors: new Map(level.conveyors.map((c) => [key(c.q, c.r), normalizeDir(c.dir)])),
  };
  const beam = {
    anchor: { ...level.beam.anchor },
    dir: normalizeDir(level.beam.dir),
    length: level.beam.length,
  };
  const carriers = level.carriers.map((c) => ({
    id: c.id,
    cell: { ...c.cell },
    grip: c.grip ?? null,
  }));
  const game = {
    levelId: level.id,
    board,
    beam,
    carriers,
    target: { anchor: { ...level.target.anchor }, dir: normalizeDir(level.target.dir) },
    turn: level.turn ?? 'A',
    won: false,
    log: [],
    history: [],
    lastMessage: null,
  };
  checkStaticConsistency(game);
  return game;
}

function validateLevel(level) {
  const fail = (msg) => { throw new EngineError(Result.BAD_ACTION, `关卡数据无效：${msg}`); };
  if (!level || typeof level !== 'object') fail('缺少关卡对象');
  if (!Array.isArray(level.floor) || level.floor.length === 0) fail('floor 必须是非空数组');
  if (!Array.isArray(level.obstacles)) fail('obstacles 必须是数组');
  if (!Array.isArray(level.conveyors)) fail('conveyors 必须是数组');
  if (!level.beam || !Number.isInteger(level.beam.length) || level.beam.length < 2) fail('长件长度必须是 >=2 的整数');
  if (level.beam.anchor === undefined || !Number.isInteger(level.beam.dir)) fail('长件锚点与朝向必填');
  if (!level.target || level.target.anchor === undefined || !Number.isInteger(level.target.dir)) fail('定位底座必填');
  if (!Array.isArray(level.carriers) || level.carriers.length !== 2) fail('必须有两名搬运者');
  const ids = level.carriers.map((c) => c.id).sort().join(',');
  if (ids !== 'A,B') fail('搬运者 id 必须为 A 与 B');
  for (const c of level.carriers) {
    if (c.grip !== undefined && c.grip !== null && !ENDPOINTS.includes(c.grip)) fail('grip 只能是 anchor/tail/null');
  }
}

function checkStaticConsistency(game) {
  const { board, beam, carriers } = game;
  const footprint = lineCells(beam.anchor, beam.dir, beam.length);
  for (const cell of footprint) {
    assertFloor(board, cell, Result.OUT_OF_BOUNDS, '长件初始位置超出地板');
    assertNotObstacle(board, cell);
  }
  const ends = beamEnds(beam.anchor, beam.dir, beam.length);
  const gripCount = carriers.filter((c) => c.grip).length;
  if (gripCount === 2) {
    const byGrip = Object.fromEntries(carriers.map((c) => [c.grip, c]));
    if (!same(byGrip.anchor.cell, ends.anchor) || !same(byGrip.tail.cell, ends.tail)) {
      throw new EngineError(Result.BAD_ACTION, '关卡数据无效：持件位置必须与长件两端一致');
    }
  } else if (gripCount === 1) {
    const holder = carriers.find((c) => c.grip);
    const expected = holder.grip === 'anchor' ? ends.anchor : ends.tail;
    if (!same(holder.cell, expected)) {
      throw new EngineError(Result.BAD_ACTION, '关卡数据无效：持件位置必须与所握端点一致');
    }
  }
  const seen = new Set();
  for (const c of carriers) {
    const k = key(c.cell.q, c.cell.r);
    if (seen.has(k)) throw new EngineError(Result.BAD_ACTION, '关卡数据无效：搬运者初始位置重叠');
    seen.add(k);
    assertFloor(board, c.cell, Result.OUT_OF_BOUNDS, `搬运者 ${c.id} 初始位置超出地板`);
    assertNotObstacle(board, c.cell);
  }
  for (const c of carriers) {
    if (!c.grip && footprint.some((cell) => same(cell, c.cell))) {
      throw new EngineError(Result.BAD_ACTION, '关卡数据无效：空手搬运者不能站在长件格上');
    }
  }
}

const assertFloor = (board, cell, code, message) => {
  if (!board.floor.has(key(cell.q, cell.r))) throw new EngineError(code, message);
};
const assertNotObstacle = (board, cell) => {
  if (board.obstacles.has(key(cell.q, cell.r))) {
    throw new EngineError(Result.OBSTACLE, `格 (${cell.q},${cell.r}) 是障碍`);
  }
};

// ---------- 只读查询 ----------

export function beamFootprint(game) {
  return lineCells(game.beam.anchor, game.beam.dir, game.beam.length);
}

export function beamEndCells(game) {
  return beamEnds(game.beam.anchor, game.beam.dir, game.beam.length);
}

export function carrierById(game, id) {
  return game.carriers.find((c) => c.id === id) ?? null;
}

export function holderOf(game, endpoint) {
  return game.carriers.find((c) => c.grip === endpoint) ?? null;
}

export function isVictory(game) {
  return same(game.beam.anchor, game.target.anchor) && normalizeDir(game.beam.dir) === normalizeDir(game.target.dir);
}

// ---------- 动作入口 ----------

export function applyAction(game, action) {
  if (game.won) return fail(game, Result.ALREADY_WON, '已经完成本关，重开或回放可继续');
  if (!action || typeof action.type !== 'string') {
    return fail(game, Result.BAD_ACTION, '动作格式不正确');
  }
  const actor = carrierById(game, action.actor);
  if (!actor) return fail(game, Result.BAD_ACTION, `未知搬运者：${action.actor}`);
  if (action.type !== 'handoff' && game.turn !== actor.id) {
    return fail(game, Result.NOT_YOUR_TURN, `还没轮到 ${actor.id}（当前是 ${game.turn}）`);
  }

  const before = snapshot(game);
  let outcome;
  try {
    switch (action.type) {
      case 'walk': outcome = doWalk(game, actor, action); break;
      case 'grab': outcome = doGrab(game, actor, action); break;
      case 'release': outcome = doRelease(game, actor, action); break;
      case 'translate': outcome = doTranslate(game, actor, action); break;
      case 'rotate': outcome = doRotate(game, actor, action); break;
      case 'handoff': outcome = doHandoff(game, actor, action); break;
      default: return fail(game, Result.BAD_ACTION, `未知动作：${action.type}`);
    }
  } catch (error) {
    if (error instanceof EngineError) return fail(game, error.code, error.message);
    throw error;
  }
  if (outcome.ok) commit(game, action, outcome, before);
  return outcome;
}

function fail(game, code, message) {
  game.lastMessage = { ok: false, code, message };
  return game.lastMessage;
}

function commit(game, action, outcome, before) {
  // before 是动作应用前的独立深拷贝；撤销直接恢复它即可。
  game.history.push(before);
  game.log.push({ ...action });
  game.lastMessage = { ok: true, code: Result.OK, message: outcome.message };
  if (action.type !== 'handoff') game.turn = game.turn === 'A' ? 'B' : 'A';
  if (isVictory(game)) {
    game.won = true;
    game.lastMessage.message = '定位成功：位置与朝向同时符合底座要求！';
  }
}

function snapshot(game) {
  return structuredClone({
    beam: game.beam,
    carriers: game.carriers,
    turn: game.turn,
    won: game.won,
  });
}

// ---------- 步行（单人，含传送段链式滑动） ----------

function doWalk(game, actor, action) {
  if (!Number.isInteger(action.dir)) return fail(game, Result.BAD_ACTION, 'walk 动作缺少 dir');
  const dir = normalizeDir(action.dir);
  if (actor.grip) return fail(game, Result.NOT_HOLDING, `${actor.id} 正持着长件，不能单独行走（请先交接或松件）`);
  const plan = planConveyorMove(game, [actor.cell], dir, 1);
  if (!plan.ok) return fail(game, plan.code, plan.message);
  actor.cell = plan.finalCells[0];
  return { ok: true, message: describeSlide(`${actor.id} 步行`, dir, plan.slideSteps) };
}

// ---------- 抓 / 放 ----------

function doGrab(game, actor) {
  if (actor.grip) return fail(game, Result.ALREADY_HOLDING, `${actor.id} 已经持着长件`);
  const ends = beamEndCells(game);
  const endpoint = same(actor.cell, ends.anchor)
    ? 'anchor'
    : same(actor.cell, ends.tail) ? 'tail' : null;
  if (!endpoint) return fail(game, Result.NOT_AT_ENDPOINT, '只有站在长件端点格上才能抓件');
  if (holderOf(game, endpoint)) return fail(game, Result.ENDPOINT_HELD, `该端点已被另一名搬运者持住`);
  actor.grip = endpoint;
  return { ok: true, message: `${actor.id} 抓住长件${endpoint === 'anchor' ? '锚点' : '尾'}端` };
}

function doRelease(game, actor) {
  if (!actor.grip) return fail(game, Result.NOT_HOLDING, `${actor.id} 没有持件`);
  if (holderOf(game, actor.grip === 'anchor' ? 'tail' : 'anchor')) {
    return fail(game, Result.MISSING_SUPPORT, '另一端仍有人持件时不能单独松手（长件需要双人支撑）');
  }
  actor.grip = null;
  return { ok: true, message: `${actor.id} 放下长件` };
}

// ---------- 六方向平移（双人共持，传送段按完整动作链式处理） ----------

function doTranslate(game, actor, action) {
  if (!Number.isInteger(action.dir)) return fail(game, Result.BAD_ACTION, 'translate 动作缺少 dir');
  const dir = normalizeDir(action.dir);
  if (!actor.grip) return fail(game, Result.NOT_HOLDING, `${actor.id} 没有持件，无法发起搬运`);
  const support = requireBothHolders(game);
  if (!support.ok) return fail(game, support.code, support.message);

  const footprint = beamFootprint(game);
  const plan = planConveyorMove(game, footprint, dir, 1);
  if (!plan.ok) return fail(game, plan.code, plan.message);

  applyRigidMove(game, plan.finalCells);
  return { ok: true, message: describeSlide('两人合力平移长件', dir, plan.slideSteps) };
}

// ---------- 绕指定端点旋转 ----------

function doRotate(game, actor, action) {
  const steps = action.steps === 1 || action.steps === -1 ? action.steps : null;
  if (steps === null) return fail(game, Result.BAD_ACTION, '每次只能绕端点转 60°（steps 为 +1 或 -1）');
  const pivot = action.pivot;
  if (!ENDPOINTS.includes(pivot)) return fail(game, Result.BAD_ACTION, '转轴必须指定为 anchor 或 tail');
  if (!actor.grip) return fail(game, Result.NOT_HOLDING, `${actor.id} 没有持件，无法发起旋转`);
  if (actor.grip !== pivot) {
    return fail(game, Result.NOT_THE_PIVOT_HOLDER, `绕${pivot === 'anchor' ? '锚点' : '尾'}端旋转必须由该端的搬运者 ${holderOf(game, pivot)?.id ?? '—'} 发起，先交接`);
  }
  const support = requireBothHolders(game);
  if (!support.ok) return fail(game, support.code, support.message);

  const ends = beamEndCells(game);
  const pivotCell = ends[pivot];
  const swept = sweepRotate(pivotCell, game.beam.anchor, game.beam.dir, game.beam.length, steps);

  for (const cell of swept) {
    assertFloor(game.board, cell, Result.OUT_OF_BOUNDS, `旋转扫到 (${cell.q},${cell.r})，已超出地板，原地停`);
    if (game.board.obstacles.has(key(cell.q, cell.r))) {
      return fail(game, Result.SWEEP_OBSTACLE, `旋转中途扫过障碍格 (${cell.q},${cell.r})，不能只看终点，原地停`);
    }
  }
  // 非转轴搬运者会随长件移动：其落定格不得被空手搬运者占据（转轴格本人合法）。
  const movingHolder = holderOf(game, pivot === 'anchor' ? 'tail' : 'anchor');
  const holderDestination = rotateCellAround(pivotCell, movingHolder.cell, steps);
  {
    const blocker = game.carriers.find((c) => c.grip === null && same(c.cell, holderDestination));
    if (blocker) {
      return fail(game, Result.SWEEP_OCCUPIED, `旋转后搬运者要落在 (${holderDestination.q},${holderDestination.r})，但被空手的 ${blocker.id} 占住，原地停`);
    }
  }

  const newDir = rotateDir(game.beam.dir, steps);
  const rotatedAnchor = pivot === 'anchor'
    ? { ...pivotCell }
    : rotateCellAround(pivotCell, game.beam.anchor, steps);
  const rotatedFootprint = lineCells(rotatedAnchor, newDir, game.beam.length);

  // 传送段在旋转落定后同样按完整动作处理（任一端被卡则整体回滚）。
  const slide = planConveyorFromCells(game, rotatedFootprint);
  if (!slide.ok) return fail(game, slide.code, slide.message);

  game.beam.anchor = add(rotatedAnchor, slide.delta);
  game.beam.dir = newDir;
  syncHolders(game);
  return {
    ok: true,
    message: `绕${pivot === 'anchor' ? '锚点' : '尾'}端${steps > 0 ? '逆时针' : '顺时针'}转 60°`
      + (slide.slideSteps > 0 ? `，随后被传送段连带推出 ${slide.slideSteps} 格` : ''),
  };
}

// ---------- 交接（协作动作，不换手牌） ----------

function doHandoff(game, actor) {
  const support = requireBothHolders(game);
  if (!support.ok) return fail(game, support.code, support.message);
  const ends = beamEndCells(game);
  const a = holderOf(game, 'anchor');
  const b = holderOf(game, 'tail');
  if (!same(a.cell, ends.anchor) || !same(b.cell, ends.tail)) {
    return fail(game, Result.MISSING_SUPPORT, '交接要求两人各自贴住长件两端');
  }
  // 协作换位：两人同时交换站位与所握端点，长件本身不动。
  // 交换瞬间互为对方的目标格，但因为是同时动作，不判互相阻挡。
  const cellOfA = { ...a.cell };
  a.cell = { ...b.cell };
  b.cell = cellOfA;
  a.grip = 'tail';
  b.grip = 'anchor';
  return { ok: true, message: `${actor.id} 发起交接：两人交换站位与所握端点（长件不动，不消耗轮次）` };
}

// ---------- 传送段：完整动作规划 ----------
//
// 触发规则（长件无需整体上带）：手动一步落定后，移动方向最前端的占用格
// 若踩在传送带上——同向则被牵引沿带链式滑动，异向则拒绝该动作。
// 滑动是“完整动作”的一部分：链条上任一格越界/撞障/被占，
// 整个动作（含手动那一步）全部回滚，长件与两人原地不动。

function planConveyorMove(game, footprint, dir) {
  const first = rigidShift(footprint, dir, 1);
  for (const cell of first) {
    assertFloor(game.board, cell, Result.OUT_OF_BOUNDS, `目标格 (${cell.q},${cell.r}) 超出地板，原地停`);
    if (game.board.obstacles.has(key(cell.q, cell.r))) {
      return { ok: false, code: Result.OBSTACLE, message: `目标格 (${cell.q},${cell.r}) 是障碍，原地停` };
    }
    const blocker = carrierBlocking(game, cell, footprint);
    if (blocker) return { ok: false, code: Result.OCCUPIED, message: `目标格 (${cell.q},${cell.r}) 被搬运者 ${blocker.id} 占住，原地停` };
  }
  const belt = beltAtFront(game, first, dir);
  if (belt !== null && belt !== dir) {
    return {
      ok: false,
      code: Result.CONVEYOR_AGAINST,
      message: `前端踩在朝 ${dirName(belt)} 的单向传送段上，不能朝 ${dirName(dir)} 推（完整动作取消）`,
    };
  }
  if (belt === null) return { ok: true, finalCells: first, slideSteps: 0 };
  return chainSlide(game, first, belt);
}

// 旋转落定后：若任一端点踩在带上，沿该带向继续链式滑动；返回相对落定位的位移。
function planConveyorFromCells(game, footprint) {
  const belt = beltAtAnyCell(game, footprint);
  if (belt === null) {
    return { ok: true, delta: { q: 0, r: 0 }, slideSteps: 0 };
  }
  const chain = chainSlide(game, footprint, belt);
  if (!chain.ok) return chain;
  return { ok: true, delta: sub(chain.finalCells[0], footprint[0]), slideSteps: chain.slideSteps };
}

function chainSlide(game, footprint, beltDir) {
  let current = footprint;
  let slideSteps = 0;
  for (;;) {
    const next = rigidShift(current, beltDir, 1);
    for (const cell of next) {
      if (!game.board.floor.has(key(cell.q, cell.r))) {
        return { ok: false, code: Result.CONVEYOR_BLOCKED, message: `传送链把长件推向地板外 (${cell.q},${cell.r})，物件过长另一端被卡，完整动作回滚` };
      }
      if (game.board.obstacles.has(key(cell.q, cell.r))) {
        return { ok: false, code: Result.CONVEYOR_BLOCKED, message: `传送链在 (${cell.q},${cell.r}) 撞上障碍，物件过长另一端被卡，完整动作回滚` };
      }
      const blocker = carrierBlocking(game, cell, current);
      if (blocker) {
        return { ok: false, code: Result.CONVEYOR_BLOCKED, message: `传送链被搬运者 ${blocker.id} 挡在 (${cell.q},${cell.r})，完整动作回滚` };
      }
    }
    current = next;
    slideSteps += 1;
    // 只要新前沿仍踩在同向上，链条继续；否则停在当前格。
    if (beltAtFront(game, current, beltDir) !== beltDir) break;
  }
  return { ok: true, finalCells: current, slideSteps };
}

// 移动方向上的最前端占用格所踩的带。
function beltAtFront(game, cells, moveDir) {
  const vec = dirVector(moveDir);
  let front = cells[0];
  let best = front.q * vec.q + front.r * vec.r;
  for (const cell of cells) {
    const projection = cell.q * vec.q + cell.r * vec.r;
    if (projection > best) { best = projection; front = cell; }
  }
  return game.board.conveyors.get(key(front.q, front.r)) ?? null;
}

function beltAtAnyCell(game, cells) {
  for (const cell of cells) {
    const belt = game.board.conveyors.get(key(cell.q, cell.r));
    if (belt !== undefined) return belt;
  }
  return null;
}

function carrierBlocking(game, target, movingFrom) {
  const fromKeys = new Set(movingFrom.map((cell) => key(cell.q, cell.r)));
  return game.carriers.find((c) => same(c.cell, target) && !fromKeys.has(key(c.cell.q, c.cell.r))) ?? null;
}

function rigidShift(footprint, dir, steps) {
  const delta = dirVector(dir);
  return footprint.map((cell) => add(cell, { q: delta.q * steps, r: delta.r * steps }));
}

function applyRigidMove(game, finalFootprint) {
  // 平移不改变朝向，footprint 首格即新锚点；持件搬运者随各自端点同步移动。
  const delta = sub(finalFootprint[0], game.beam.anchor);
  game.beam.anchor = finalFootprint[0];
  for (const carrier of game.carriers) {
    if (carrier.grip) carrier.cell = add(carrier.cell, delta);
  }
}

function syncHolders(game) {
  const ends = beamEndCells(game);
  for (const carrier of game.carriers) {
    if (carrier.grip === 'anchor') carrier.cell = { ...ends.anchor };
    if (carrier.grip === 'tail') carrier.cell = { ...ends.tail };
  }
}

function requireBothHolders(game) {
  const a = holderOf(game, 'anchor');
  const b = holderOf(game, 'tail');
  if (!a || !b) {
    return { ok: false, code: Result.MISSING_SUPPORT, message: '长件必须两人各持一端才能搬运（支撑点不足，原地停）' };
  }
  const ends = beamEndCells(game);
  if (!same(a.cell, ends.anchor) || !same(b.cell, ends.tail)) {
    return { ok: false, code: Result.MISSING_SUPPORT, message: '两名搬运者没有同时贴住两端，支撑不满足，原地停' };
  }
  return { ok: true };
}

const DIR_NAMES = ['东', '东北', '西北', '西', '西南', '东南'];
export const dirName = (dir) => DIR_NAMES[normalizeDir(dir)];

function describeSlide(prefix, dir, slideSteps) {
  const base = `${prefix}（${dirName(dir)}）`;
  return slideSteps > 0 ? `${base}，并被单向传送段连带推送 ${slideSteps} 格` : base;
}

// ---------- 撤销 / 重开 / 回放 ----------

export function undo(game) {
  const previous = game.history.pop();
  if (!previous) return { ok: false, code: Result.BAD_ACTION, message: '没有可撤销的动作' };
  game.log.pop();
  // 再克隆一层，避免恢复后当前状态与历史残留共享引用。
  const restored = structuredClone(previous);
  game.beam = restored.beam;
  game.carriers = restored.carriers;
  game.turn = restored.turn;
  game.won = restored.won;
  game.lastMessage = { ok: true, code: Result.OK, message: '已撤销上一步' };
  return game.lastMessage;
}

export function restart(level) {
  return createGame(level);
}

// 从关卡初始态重放整段日志；任一动作失败即抛错并带上序号，保证回放与原局严格一致。
export function replay(level, actions) {
  const game = createGame(level);
  actions.forEach((action, index) => {
    const outcome = applyAction(game, action);
    if (!outcome.ok) {
      throw new EngineError(outcome.code, `回放失败于第 ${index + 1} 步：${outcome.message}`);
    }
  });
  return game;
}

export { DIR_COUNT, DIRECTIONS, sweepRotate, lineCells };
