// Hive Haul — cooperative hexagonal carrying puzzle rules.
//
// Model
// -----
// * Pointy-top hex grid. Cells outside `radius` (or outside an explicit cell
//   list) are off-board; `blocked` cells are obstacles.
// * The beam is a straight line of hex cells. Its nose (head) cell makes it
//   oriented, so a 180-degree relocation is not the same state.
// * There are two bearers and they take turns. Only the active bearer may walk,
//   grip or release. A handoff is started by the active bearer.
// * Each bearer holds one end from that end's handle cell: the free cell one
//   step beyond the end along the beam axis. A grip is rigid: whenever the
//   beam moves, its holders move to the new handle cells.
// * Carrying (`translate`) and turning (`rotate`) need both ends held. A single
//   bearer cannot lift the beam.
// * Rotating is a 60° (or 120°) turn around a chosen end. Every cell the beam
//   sweeps through is checked continuously, not only the final pose; blocking
//   a cell the shaft only grazes still stops the turn. Each bearer must also
//   have a free final support cell at the rotated handle. If anything fails,
//   the state does not change and the action reports why.
// * A handoff passes a gripped end to the other bearer. The receiver must stand
//   next to the end and its handle (they are cells of the same fan); the two
//   bearers trade cells.
// * One-way conveyor cells push the beam one extra cell in their arrow
//   direction after a carrying step. The push is part of the same
//   all-or-nothing action: if the pushed beam or a holder cannot land, the
//   original carrying step is rejected and explained.
// * Victory needs the footprint and the nose orientation to match the base.

import {
  DIRECTION_LABELS,
  DIRECTIONS,
  add,
  equals,
  fromPixel,
  hexDistance,
  key,
  normalizeDir,
  parseCell,
  scale,
  sub,
  toPixel,
} from './hex.js';

export const ACTION_TYPES = Object.freeze(['move', 'grip', 'release', 'handoff', 'translate', 'rotate']);
export const ENDS = Object.freeze(['tail', 'head']);

const SWEEP_ANGLE_STEP = 1.5;
const SWEEP_LENGTH_STEP = 0.05;
const SWEEP_HALF_WIDTH = 0.34;
const SWEEP_WIDTHS = Object.freeze([-SWEEP_HALF_WIDTH, 0, SWEEP_HALF_WIDTH]);
const SWEEP_CACHE = new WeakMap();

export const ERROR_CODES = Object.freeze({
  BAD_ACTION: 'BAD_ACTION',
  BAD_DIRECTION: 'BAD_DIRECTION',
  BAD_END: 'BAD_END',
  BAD_TURNS: 'BAD_TURNS',
  BAD_WORKER: 'BAD_WORKER',
  NO_SUCH_WORKER: 'NO_SUCH_WORKER',
  NOT_YOUR_TURN: 'NOT_YOUR_TURN',
  WORKER_HOLDING: 'WORKER_HOLDING',
  WORKER_FREE: 'WORKER_FREE',
  NOT_ON_HANDLE: 'NOT_ON_HANDLE',
  END_OCCUPIED: 'END_OCCUPIED',
  SUPPORT_REQUIRED: 'SUPPORT_REQUIRED',
  NOT_ADJACENT: 'NOT_ADJACENT',
  HANDOFF_LIMIT: 'HANDOFF_LIMIT',
  BLOCKED: 'BLOCKED',
  OUT_OF_BOUNDS: 'OUT_OF_BOUNDS',
  CELL_OCCUPIED: 'CELL_OCCUPIED',
  SWEPT_BLOCKED: 'SWEPT_BLOCKED',
  SWEPT_OUT_OF_BOUNDS: 'SWEPT_OUT_OF_BOUNDS',
  SWEPT_WORKER: 'SWEPT_WORKER',
  CONVEYOR_JAMMED: 'CONVEYOR_JAMMED',
  COMPLETED: 'COMPLETED',
});

const MESSAGES = Object.freeze({
  BAD_ACTION: '动作格式不正确',
  BAD_DIRECTION: '方向必须是 0–5 的六方向之一',
  BAD_END: '端点必须是 head 或 tail',
  BAD_TURNS: '旋转只能是 ±1 或 ±2 个 60° 步',
  BAD_WORKER: '搬运者编号不正确',
  NO_SUCH_WORKER: '没有这位搬运者',
  NOT_YOUR_TURN: '还没轮到这位搬运者',
  WORKER_HOLDING: '这位搬运者正扶着长件，得先松手',
  WORKER_FREE: '这位搬运者没有扶着这一端',
  NOT_ON_HANDLE: '必须站在这一端的把手格上',
  END_OCCUPIED: '这一端已经有人扶着',
  SUPPORT_REQUIRED: '搬运和转动需要两位搬运者分别扶住两端',
  NOT_ADJACENT: '交接的接收者必须紧挨着这一端和它的把手格',
  HANDOFF_LIMIT: '本关的交接次数已用完',
  BLOCKED: '目标格是障碍',
  OUT_OF_BOUNDS: '目标格在棋盘之外',
  CELL_OCCUPIED: '目标格已被占用',
  SWEPT_BLOCKED: '转动时扫过了障碍',
  SWEPT_OUT_OF_BOUNDS: '转动时扫出了棋盘',
  SWEPT_WORKER: '转动时扫到了没扶着长件的搬运者',
  CONVEYOR_JAMMED: '传送带推不动整根长件，整步已撤销',
  COMPLETED: '本关已经完成，撤销或重开后再继续',
});

function fail(code, detail, extra = {}) {
  return {
    ok: false,
    code,
    message: MESSAGES[code] ?? String(code),
    detail: detail ?? '',
    ...extra,
  };
}

function succeed(state, events, detail) {
  return { ok: true, state, events, detail: detail ?? '' };
}

const parseCellInput = (value) => parseCell(value);
const describeCell = (entry) => `(${entry.q},${entry.r})`;
const endLabel = (end) => (end === 'head' ? '前' : '后');

// ---------------------------------------------------------------------------
// Beam geometry
// ---------------------------------------------------------------------------

export function beamCells(beam) {
  const direction = DIRECTIONS[normalizeDir(beam.dir)];
  const cells = [];
  for (let i = 0; i < beam.length; i += 1) {
    cells.push(add(beam.head, scale(direction, -i)));
  }
  return cells;
}

export function beamEnds(beam) {
  const direction = DIRECTIONS[normalizeDir(beam.dir)];
  return {
    head: { ...beam.head },
    tail: add(beam.head, scale(direction, -(beam.length - 1))),
  };
}

export function endCell(beam, end) {
  return end === 'head' ? { ...beam.head } : beamEnds(beam).tail;
}

// The free cell just beyond each end, on the beam's axis.
export function handleCells(beam) {
  const direction = DIRECTIONS[normalizeDir(beam.dir)];
  const ends = beamEnds(beam);
  return {
    head: add(ends.head, direction),
    tail: add(ends.tail, scale(direction, -1)),
  };
}

export function rotatedBeam(beam, pivotEnd, turns) {
  if (!ENDS.includes(pivotEnd)) throw new TypeError('pivotEnd must be head or tail');
  const pivot = endCell(beam, pivotEnd);
  const dir = normalizeDir(beam.dir + turns);
  const direction = DIRECTIONS[dir];
  const head = pivotEnd === 'head'
    ? { ...pivot }
    : add(pivot, scale(direction, beam.length - 1));
  return { head, dir, length: beam.length };
}

// Continuous sweep of a rigid shaft around one end. The shaft is sampled on
// both sides of its axis so a turn that only grazes a cell still registers.
export function sweptBeamCells(level, beam, pivotEnd, turns) {
  let cache = SWEEP_CACHE.get(level);
  if (!cache) {
    cache = new Map();
    SWEEP_CACHE.set(level, cache);
  }
  const cacheKey = `beam|${key(endCell(beam, pivotEnd))}|${beam.dir}|${beam.length}|${pivotEnd}|${turns}`;
  const cached = cache.get(cacheKey);
  if (cached) return cached;

  const pivot = endCell(beam, pivotEnd);
  const pivotPixel = toPixel(pivot);
  const direction = DIRECTIONS[normalizeDir(beam.dir)];
  // Unit vector in pixel space for one hex step along the beam axis.
  const stepPixel = toPixel(direction);
  const stepLength = Math.hypot(stepPixel.x, stepPixel.y);
  const unit = { x: stepPixel.x / stepLength, y: stepPixel.y / stepLength };
  // The shaft points from the pivot toward the far end.
  const shaft = pivotEnd === 'head' ? { x: -unit.x, y: -unit.y } : unit;
  const perpendicular = { x: -shaft.y, y: shaft.x };
  const shaftLength = (beam.length - 1) * stepLength;
  const cells = new Map();
  const sign = Math.sign(turns);
  const total = Math.abs(turns) * 60;

  for (let degrees = 0; degrees <= total; degrees += SWEEP_ANGLE_STEP) {
    const radians = (sign * degrees * Math.PI) / 180;
    const cos = Math.cos(radians);
    const sin = Math.sin(radians);
    for (let along = 0; along <= shaftLength + 1e-9; along += SWEEP_LENGTH_STEP) {
      for (const width of SWEEP_WIDTHS) {
        const px = pivotPixel.x + shaft.x * along + perpendicular.x * width;
        const py = pivotPixel.y + shaft.y * along + perpendicular.y * width;
        const dx = px - pivotPixel.x;
        const dy = py - pivotPixel.y;
        const cell = fromPixel(
          pivotPixel.x + dx * cos - dy * sin,
          pivotPixel.y + dx * sin + dy * cos,
        );
        cells.set(key(cell), cell);
      }
    }
  }
  const result = [...cells.values()];
  cache.set(cacheKey, result);
  return result;
}

// ---------------------------------------------------------------------------
// Level normalization
// ---------------------------------------------------------------------------

function lineFromCells(rawCells, rawNose, label) {
  if (!Array.isArray(rawCells) || rawCells.length < 2) {
    throw new TypeError(`${label} needs at least two cells`);
  }
  const cells = rawCells.map(parseCellInput);
  const unique = new Map();
  for (const entry of cells) {
    const cellKey = key(entry);
    if (unique.has(cellKey)) throw new TypeError(`${label} lists ${cellKey} twice`);
    unique.set(cellKey, entry);
  }
  const nose = parseCellInput(rawNose);
  if (!unique.has(key(nose))) throw new TypeError(`${label} nose must be one of its cells`);

  const neighbour = [...unique.values()].find((entry) => !equals(entry, nose) && hexDistance(entry, nose) === 1);
  if (!neighbour) throw new TypeError(`${label} cells must form one straight line`);
  const axis = sub(nose, neighbour);
  const dir = DIRECTIONS.findIndex((direction) => equals(direction, axis));
  if (dir === -1) throw new TypeError(`${label} cells must be axis-aligned`);

  const length = unique.size;
  const expected = [];
  for (let i = 0; i < length; i += 1) {
    const entry = add(nose, scale(DIRECTIONS[dir], -i));
    if (!unique.has(key(entry))) {
      throw new TypeError(`${label} cells must form one unbroken straight line`);
    }
    expected.push(entry);
  }
  return { head: { ...nose }, dir, length, cells: expected };
}

export function normalizeLevel(raw) {
  if (!raw || typeof raw !== 'object') throw new TypeError('level must be an object');
  const radius = raw.radius ?? 3;
  if (!Number.isInteger(radius) || radius < 1) throw new RangeError('level radius must be a positive integer');

  const blocked = (raw.blocked ?? []).map(parseCellInput);
  const blockedKeys = new Set(blocked.map(key));
  const conveyor = raw.conveyor
    ? {
        cells: Object.freeze(raw.conveyor.cells.map(parseCellInput)),
        dir: normalizeDir(raw.conveyor.dir),
        push: raw.conveyor.push ?? 1,
      }
    : null;
  if (conveyor && (!Number.isInteger(conveyor.push) || conveyor.push < 1)) {
    throw new RangeError('conveyor push must be a positive integer');
  }
  const conveyorKeys = new Set((conveyor?.cells ?? []).map(key));
  const explicitCells = raw.cells ? raw.cells.map(parseCellInput) : null;

  const inBounds = (target) => {
    if (explicitCells) return explicitCells.some((entry) => equals(entry, target));
    const dq = target.q;
    const dr = target.r;
    return Math.max(Math.abs(dq), Math.abs(dr), Math.abs(dq + dr)) <= radius;
  };
  const isBlocked = (target) => blockedKeys.has(key(target)) || !inBounds(target);

  const beam = lineFromCells(raw.beam.cells, raw.beam.nose, 'beam');
  const target = lineFromCells(raw.target.cells, raw.target.nose, 'target');
  if (beam.length !== target.length) {
    throw new TypeError('beam and target must have the same number of cells');
  }
  for (const entry of target.cells) {
    if (!inBounds(entry) || isBlocked(entry)) {
      throw new TypeError(`target cell ${key(entry)} must sit on open floor`);
    }
  }

  const workers = (raw.workers ?? []).map((entry, index) => ({
    name: entry.name ?? `搬运者 ${index + 1}`,
    cell: parseCellInput(entry.cell),
    grip: entry.grip ?? null,
  }));
  if (workers.length !== 2) throw new TypeError('a level needs exactly two bearers');
  const beamKeys = new Set(beam.cells.map(key));
  for (const worker of workers) {
    if (worker.grip !== null && !ENDS.includes(worker.grip)) {
      throw new TypeError(`bearer ${worker.name} has an unknown grip: ${worker.grip}`);
    }
    if (!inBounds(worker.cell) || isBlocked(worker.cell)) {
      throw new TypeError(`bearer ${worker.name} must start on open floor`);
    }
    if (beamKeys.has(key(worker.cell))) {
      throw new TypeError(`bearer ${worker.name} cannot start on the beam`);
    }
  }
  if (equals(workers[0].cell, workers[1].cell)) {
    throw new TypeError('bearers cannot start on the same cell');
  }

  const handles = handleCells(beam);
  const gripped = { head: null, tail: null };
  for (const worker of workers) {
    if (worker.grip) {
      if (gripped[worker.grip] !== null) {
        throw new TypeError(`both bearers cannot start holding the ${worker.grip} end`);
      }
      if (!equals(worker.cell, handles[worker.grip])) {
        throw new TypeError(`bearer ${worker.name} must start on the ${worker.grip} handle ${key(handles[worker.grip])}`);
      }
      gripped[worker.grip] = worker.name;
    }
  }
  for (const end of ENDS) {
    const handle = handles[end];
    if (!inBounds(handle) || isBlocked(handle)) {
      throw new TypeError(`${end} handle must start on open floor`);
    }
    if (beamKeys.has(key(handle))) {
      throw new TypeError(`${end} handle cannot overlap the beam`);
    }
  }
  if (conveyor) {
    for (const entry of conveyor.cells) {
      if (!inBounds(entry) || blockedKeys.has(key(entry))) {
        throw new TypeError(`conveyor cell ${key(entry)} must sit on open floor`);
      }
    }
  }

  return Object.freeze({
    id: raw.id ?? 'level',
    name: raw.name ?? '未命名关卡',
    subtitle: raw.subtitle ?? '',
    hint: raw.hint ?? '',
    radius,
    cells: explicitCells ? Object.freeze(explicitCells) : null,
    blocked: Object.freeze(blocked),
    blockedKeys,
    conveyor: conveyor ? Object.freeze({ ...conveyor, keys: conveyorKeys }) : null,
    workers: Object.freeze(workers.map((entry) => Object.freeze(entry))),
    beam: Object.freeze(beam),
    target: Object.freeze(target),
    handoffLimit: raw.handoffLimit ?? null,
    startActive: raw.startActive ?? 0,
    solution: raw.solution ? Object.freeze(raw.solution.map((action) => Object.freeze({ ...action }))) : null,
    inBounds,
    isBlocked,
  });
}

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

export function createState(level) {
  return {
    beam: { head: { ...level.beam.head }, dir: level.beam.dir, length: level.beam.length },
    workers: level.workers.map((worker, index) => ({
      id: index,
      name: worker.name,
      cell: { ...worker.cell },
      grip: worker.grip ?? null,
    })),
    handoffs: 0,
    active: level.startActive ?? 0,
    won: false,
  };
}

export function cloneState(state) {
  return {
    beam: { ...state.beam, head: { ...state.beam.head } },
    workers: state.workers.map((worker) => ({ ...worker, cell: { ...worker.cell } })),
    handoffs: state.handoffs,
    active: state.active,
    won: state.won,
  };
}

export function serializeState(state) {
  return JSON.stringify({
    beam: { head: [state.beam.head.q, state.beam.head.r], dir: state.beam.dir, length: state.beam.length },
    workers: state.workers.map((worker) => ({ cell: [worker.cell.q, worker.cell.r], grip: worker.grip })),
    handoffs: state.handoffs,
    active: state.active,
    won: state.won,
  });
}

export function gripsOf(state) {
  const grips = { tail: null, head: null };
  for (const worker of state.workers) {
    if (worker.grip) grips[worker.grip] = worker.id;
  }
  return grips;
}

export function holderOf(state, end) {
  return state.workers.find((worker) => worker.grip === end) ?? null;
}

function workerAt(state, target) {
  return state.workers.find((worker) => equals(worker.cell, target)) ?? null;
}

export function isVictory(state, level) {
  if (state.beam.length !== level.target.length) return false;
  if (normalizeDir(state.beam.dir) !== level.target.dir) return false;
  if (!equals(state.beam.head, level.target.head)) return false;
  const occupied = new Set(beamCells(state.beam).map(key));
  if (occupied.size !== level.target.cells.length) return false;
  return level.target.cells.every((entry) => occupied.has(key(entry)));
}

// ---------------------------------------------------------------------------
// Validation helpers
// ---------------------------------------------------------------------------

function shapeError(state, action) {
  if (!action || typeof action !== 'object' || !ACTION_TYPES.includes(action.type)) {
    return fail(ERROR_CODES.BAD_ACTION, '未知动作');
  }
  if (state.won) return fail(ERROR_CODES.COMPLETED);
  if (action.type === 'move' || action.type === 'translate') {
    if (!Number.isInteger(action.dir) || action.dir < 0 || action.dir > 5) {
      return fail(ERROR_CODES.BAD_DIRECTION, String(action.dir));
    }
  }
  if (action.type === 'grip' || action.type === 'release' || action.type === 'handoff' || action.type === 'rotate') {
    if (!ENDS.includes(action.end)) return fail(ERROR_CODES.BAD_END, String(action.end));
  }
  if (action.type === 'rotate') {
    const turns = action.turns ?? 1;
    if (!Number.isInteger(turns) || turns === 0 || Math.abs(turns) > 2) {
      return fail(ERROR_CODES.BAD_TURNS, String(turns));
    }
  }
  const workerIds = {
    move: [action.worker],
    grip: [action.worker],
    release: [action.worker],
    handoff: [action.from, action.to],
  };
  if (workerIds[action.type]) {
    for (const id of workerIds[action.type]) {
      if (!Number.isInteger(id) || !state.workers[id]) {
        return fail(ERROR_CODES.BAD_WORKER, String(id));
      }
    }
  }
  return null;
}

function checkFloor(level, state, cells, ignoreWorkerIds) {
  for (const entry of cells) {
    if (!level.inBounds(entry)) return fail(ERROR_CODES.OUT_OF_BOUNDS, describeCell(entry));
    if (level.isBlocked(entry)) return fail(ERROR_CODES.BLOCKED, describeCell(entry));
    const occupant = workerAt(state, entry);
    if (occupant && !ignoreWorkerIds.has(occupant.id)) {
      return fail(ERROR_CODES.CELL_OCCUPIED, `${occupant.name} 站在 ${describeCell(entry)}`);
    }
  }
  return null;
}

function checkBeamPlacement(level, state, beam, ignoreWorkerIds) {
  const cells = beamCells(beam);
  const beamError = checkFloor(level, state, cells, ignoreWorkerIds);
  if (beamError) return beamError;
  const handles = handleCells(beam);
  for (const end of ENDS) {
    if (cells.some((entry) => equals(entry, handles[end]))) {
      return fail(ERROR_CODES.CELL_OCCUPIED, `新的${endLabel(end)}把手格与长件重叠`);
    }
    const handleError = checkFloor(level, state, [handles[end]], ignoreWorkerIds);
    if (handleError) return handleError;
  }
  return null;
}

function supportError(state) {
  const grips = gripsOf(state);
  for (const end of ENDS) {
    if (grips[end] === null) {
      return fail(ERROR_CODES.SUPPORT_REQUIRED, `${endLabel(end)}端空着`);
    }
  }
  return null;
}

function requireTurn(state, workerId) {
  if (workerId !== state.active) {
    return fail(ERROR_CODES.NOT_YOUR_TURN, `轮到 ${state.workers[state.active].name}`);
  }
  return null;
}

function advanceTurn(state) {
  state.active = (state.active + 1) % state.workers.length;
  return state;
}

function moveHolders(state, beam) {
  const next = cloneState(state);
  const handles = handleCells(beam);
  for (const end of ENDS) {
    const holder = holderOf(state, end);
    if (!holder) continue;
    const index = next.workers.findIndex((worker) => worker.id === holder.id);
    next.workers[index].cell = { ...handles[end] };
  }
  next.beam = { ...beam, head: { ...beam.head } };
  return next;
}

// ---------------------------------------------------------------------------
// Actions
// ---------------------------------------------------------------------------

export function applyAction(level, state, action) {
  if (!level || typeof level !== 'object' || !state || typeof state !== 'object') {
    throw new TypeError('level and state are required');
  }
  const shape = shapeError(state, action);
  if (shape) return shape;
  switch (action.type) {
    case 'move':
      return applyMove(level, state, action);
    case 'grip':
      return applyGrip(level, state, action);
    case 'release':
      return applyRelease(level, state, action);
    case 'handoff':
      return applyHandoff(level, state, action);
    case 'translate':
      return applyTranslate(level, state, action);
    case 'rotate':
      return applyRotate(level, state, action);
    default:
      return fail(ERROR_CODES.BAD_ACTION, action.type);
  }
}

function applyMove(level, state, action) {
  const turnError = requireTurn(state, action.worker);
  if (turnError) return turnError;
  const worker = state.workers[action.worker];
  if (worker.grip) return fail(ERROR_CODES.WORKER_HOLDING, worker.name);
  const destination = add(worker.cell, DIRECTIONS[action.dir]);
  const floorError = checkFloor(level, state, [destination], new Set([worker.id]));
  if (floorError) return floorError;
  if (beamCells(state.beam).some((entry) => equals(entry, destination))) {
    return fail(ERROR_CODES.CELL_OCCUPIED, `长件占着 ${describeCell(destination)}`);
  }
  const next = cloneState(state);
  next.workers[worker.id].cell = destination;
  advanceTurn(next);
  return succeed(next, [{
    type: 'walk',
    worker: worker.id,
    from: { ...worker.cell },
    to: { ...destination },
  }], `${worker.name} 走到 ${describeCell(destination)}`);
}

function applyGrip(level, state, action) {
  const turnError = requireTurn(state, action.worker);
  if (turnError) return turnError;
  const worker = state.workers[action.worker];
  if (worker.grip) return fail(ERROR_CODES.WORKER_HOLDING, worker.name);
  const grips = gripsOf(state);
  if (grips[action.end] !== null) {
    return fail(ERROR_CODES.END_OCCUPIED, `被 ${state.workers[grips[action.end]].name} 扶着`);
  }
  const handle = handleCells(state.beam)[action.end];
  if (!equals(worker.cell, handle)) {
    return fail(ERROR_CODES.NOT_ON_HANDLE, `${worker.name} 需要站到 ${describeCell(handle)}`);
  }
  const next = cloneState(state);
  next.workers[worker.id].grip = action.end;
  advanceTurn(next);
  return succeed(next, [{
    type: 'grip',
    worker: worker.id,
    end: action.end,
  }], `${worker.name} 扶住${endLabel(action.end)}端`);
}

function applyRelease(level, state, action) {
  const turnError = requireTurn(state, action.worker);
  if (turnError) return turnError;
  const worker = state.workers[action.worker];
  if (worker.grip !== action.end) return fail(ERROR_CODES.WORKER_FREE, worker.name);
  const next = cloneState(state);
  next.workers[worker.id].grip = null;
  advanceTurn(next);
  return succeed(next, [{
    type: 'release',
    worker: worker.id,
    end: action.end,
  }], `${worker.name} 松开${endLabel(action.end)}端`);
}

function applyHandoff(level, state, action) {
  const turnError = requireTurn(state, action.from);
  if (turnError) return turnError;
  const fromWorker = state.workers[action.from];
  const toWorker = state.workers[action.to];
  if (fromWorker.id === toWorker.id) return fail(ERROR_CODES.BAD_ACTION, '交接需要两位不同的搬运者');
  if (fromWorker.grip !== action.end) return fail(ERROR_CODES.WORKER_FREE, fromWorker.name);
  if (toWorker.grip) return fail(ERROR_CODES.WORKER_HOLDING, toWorker.name);
  if (level.handoffLimit !== null && state.handoffs >= level.handoffLimit) {
    return fail(ERROR_CODES.HANDOFF_LIMIT, `${state.handoffs}/${level.handoffLimit}`);
  }
  const handle = handleCells(state.beam)[action.end];
  const end = endCell(state.beam, action.end);
  if (!equals(fromWorker.cell, handle)) {
    return fail(ERROR_CODES.NOT_ON_HANDLE, `${fromWorker.name} 不在 ${describeCell(handle)}`);
  }
  // The receiver stands beside the end, on the same side as the handle, so
  // both bearers can trade cells without walking through the beam.
  if (hexDistance(toWorker.cell, end) !== 1 || hexDistance(toWorker.cell, handle) !== 1) {
    return fail(ERROR_CODES.NOT_ADJACENT, `${toWorker.name} 必须紧挨着${endLabel(action.end)}端和把手格 ${describeCell(handle)}`);
  }
  if (beamCells(state.beam).some((entry) => equals(entry, toWorker.cell))) {
    return fail(ERROR_CODES.CELL_OCCUPIED, `${toWorker.name} 站在长件上`);
  }
  const floorError = checkFloor(level, state, [handle, toWorker.cell], new Set([fromWorker.id, toWorker.id]));
  if (floorError) return floorError;

  const next = cloneState(state);
  next.workers[fromWorker.id].cell = { ...toWorker.cell };
  next.workers[fromWorker.id].grip = null;
  next.workers[toWorker.id].cell = { ...handle };
  next.workers[toWorker.id].grip = action.end;
  next.handoffs += 1;
  advanceTurn(next);
  return succeed(next, [{
    type: 'handoff',
    end: action.end,
    from: fromWorker.id,
    to: toWorker.id,
    fromCell: { ...handle },
    toCell: { ...toWorker.cell },
  }], `${fromWorker.name} 把${endLabel(action.end)}端交给 ${toWorker.name}`);
}

function conveyorFor(level, beam) {
  const belt = level.conveyor;
  if (!belt) return null;
  const touched = beamCells(beam).filter((entry) => belt.keys.has(key(entry)));
  return touched.length > 0 ? touched : null;
}

function applyConveyor(level, state, movedBeam, holderIds) {
  const belt = level.conveyor;
  if (!belt) return null;
  const touched = conveyorFor(level, movedBeam);
  if (!touched) return null;

  const pushed = {
    head: add(movedBeam.head, scale(DIRECTIONS[belt.dir], belt.push)),
    dir: movedBeam.dir,
    length: movedBeam.length,
  };
  const ignore = new Set(holderIds);
  const placementError = checkBeamPlacement(level, state, pushed, ignore);
  if (placementError) {
    return {
      ok: false,
      code: ERROR_CODES.CONVEYOR_JAMMED,
      message: MESSAGES[ERROR_CODES.CONVEYOR_JAMMED],
      detail: `推向 ${describeCell(pushed.head)} 时${placementError.message}${placementError.detail ? `：${placementError.detail}` : ''}`,
    };
  }
  const handles = handleCells(pushed);
  for (const end of ENDS) {
    const holder = holderOf(state, end);
    if (!holder) continue;
    if (!level.inBounds(handles[end]) || level.isBlocked(handles[end])) {
      return {
        ok: false,
        code: ERROR_CODES.CONVEYOR_JAMMED,
        message: MESSAGES[ERROR_CODES.CONVEYOR_JAMMED],
        detail: `${holder.name} 跟不上下一个把手格 ${describeCell(handles[end])}`,
      };
    }
    const other = workerAt(state, handles[end]);
    if (other && !ignore.has(other.id)) {
      return {
        ok: false,
        code: ERROR_CODES.CONVEYOR_JAMMED,
        message: MESSAGES[ERROR_CODES.CONVEYOR_JAMMED],
        detail: `${other.name} 挡住了传送后的把手格 ${describeCell(handles[end])}`,
      };
    }
  }
  const next = moveHolders(state, pushed);
  const event = {
    type: 'conveyor',
    dir: belt.dir,
    push: belt.push,
    fromHead: { ...movedBeam.head },
    toHead: { ...pushed.head },
    cells: touched.map((entry) => ({ ...entry })),
  };
  return { ok: true, state: next, event };
}

function applyTranslate(level, state, action) {
  const support = supportError(state);
  if (support) return support;
  const holderIds = new Set(state.workers.filter((worker) => worker.grip).map((worker) => worker.id));
  const moved = {
    head: add(state.beam.head, DIRECTIONS[action.dir]),
    dir: state.beam.dir,
    length: state.beam.length,
  };
  const placementError = checkBeamPlacement(level, state, moved, holderIds);
  if (placementError) return placementError;

  let next = moveHolders(state, moved);
  const events = [{
    type: 'translate',
    dir: action.dir,
    fromHead: { ...state.beam.head },
    toHead: { ...moved.head },
  }];

  const conveyed = applyConveyor(level, next, moved, holderIds);
  if (conveyed) {
    if (!conveyed.ok) return conveyed;
    next = conveyed.state;
    events.push(conveyed.event);
  }
  next.won = isVictory(next, level);
  advanceTurn(next);
  const belt = events.some((event) => event.type === 'conveyor') ? '，触发了单向传送' : '';
  return succeed(next, events, `向${DIRECTION_LABELS[action.dir]}搬运一格${belt}${next.won ? '，归位成功' : ''}`);
}

function applyRotate(level, state, action) {
  const support = supportError(state);
  if (support) return support;
  const holderIds = new Set(state.workers.filter((worker) => worker.grip).map((worker) => worker.id));
  const startBeamKeys = new Set(beamCells(state.beam).map(key));

  // 1. The shaft's continuous sweep. A non-holder standing in the swept area
  // blocks the turn: the piece cannot pass through a person.
  for (const entry of sweptBeamCells(level, state.beam, action.end, action.turns)) {
    if (startBeamKeys.has(key(entry))) continue;
    if (!level.inBounds(entry)) {
      return fail(ERROR_CODES.SWEPT_OUT_OF_BOUNDS, `杆身扫过 ${describeCell(entry)}`);
    }
    if (level.isBlocked(entry)) {
      return fail(ERROR_CODES.SWEPT_BLOCKED, `杆身扫过障碍 ${describeCell(entry)}`);
    }
    const occupant = workerAt(state, entry);
    if (occupant && !holderIds.has(occupant.id)) {
      return fail(ERROR_CODES.SWEPT_WORKER, `杆身扫到 ${occupant.name}（${describeCell(entry)}）`);
    }
  }

  // 2. Final pose, including both new support/handle cells. The shaft sweep
  // above covers the piece; the bearers only need a reachable final cell, which
  // is exactly the new handle for each held end.
  const nextBeam = rotatedBeam(state.beam, action.end, action.turns);
  const placementError = checkBeamPlacement(level, state, nextBeam, holderIds);
  if (placementError) return placementError;

  let next = moveHolders(state, nextBeam);
  next.beam = nextBeam;
  next.won = isVictory(next, level);
  advanceTurn(next);
  return succeed(next, [{
    type: 'rotate',
    end: action.end,
    turns: action.turns,
    pivot: endCell(state.beam, action.end),
    fromDir: state.beam.dir,
    toDir: nextBeam.dir,
    swept: sweptBeamCells(level, state.beam, action.end, action.turns).map((entry) => ({ ...entry })),
  }], `绕${endLabel(action.end)}端旋转 ${Math.abs(action.turns) * 60}°${next.won ? '，归位成功' : ''}`);
}

// ---------------------------------------------------------------------------
// Inspection helpers
// ---------------------------------------------------------------------------

export function describeFailure(result) {
  if (!result || result.ok) return '';
  return `${result.message}${result.detail ? `（${result.detail}）` : ''}`;
}

