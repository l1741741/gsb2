// Shared-signal maintenance drill.
//
// Two robots work a grid service bay. Each robot carries a spool that feeds off
// ONE shared signal line, so the two deployed cables together may never exceed
// the level's cable budget. A cable is laid along the route its robot walks:
// it turns only at grid corners, never cuts diagonally, and never passes
// through a wall or a pillar. Walking back over a corner reels that length
// back in, so retreating recovers cable budget.
//
// A wall is a signal barrier, not a physical one: it only stops a robot that is
// dragging its coupled cable. With the spool released a robot walks on foot and
// may step across the wall line, but it still cannot couple again off a pad.
// Pillars are physical and block robots and cable alike.
//
// A robot can uncouple its spool only while standing on a release pad, and a
// robot can couple a spool only while standing on a release pad. Coupling
// anchors the cable at that pad with zero length.
//
// The drill is won only when both terminals are held AND both cables are
// coupled and continuous. Holding the two terminal cells with detached cables
// is not a win.
//
// The module is pure and deterministic: no DOM, no clock, no randomness. Every
// rejected command returns the exact same state object; every accepted command
// advances the turn counter and hands the turn to the other robot.

export const ROBOTS = Object.freeze(['A', 'B']);

export const DIRECTIONS = Object.freeze({
  up: Object.freeze({ dx: 0, dy: -1 }),
  down: Object.freeze({ dx: 0, dy: 1 }),
  left: Object.freeze({ dx: -1, dy: 0 }),
  right: Object.freeze({ dx: 1, dy: 0 }),
});

export const ACTIONS = Object.freeze(['move', 'release', 'link']);

export const REASONS = Object.freeze({
  unknownCommand: 'unknown-command',
  unknownRobot: 'unknown-robot',
  wrongTurn: 'wrong-turn',
  unknownAction: 'unknown-action',
  invalidDirection: 'invalid-direction',
  finished: 'finished',
  outOfBounds: 'out-of-bounds',
  blocked: 'blocked',
  occupied: 'occupied',
  wall: 'wall',
  cableTooLong: 'cable-too-long',
  notLinked: 'not-linked',
  alreadyLinked: 'already-linked',
  notAtReleasePoint: 'not-at-release-point',
});

// ---------------------------------------------------------------------------
// Geometry
// ---------------------------------------------------------------------------

export function pointKey(point) {
  return `${point.x},${point.y}`;
}

export function samePoint(a, b) {
  return a.x === b.x && a.y === b.y;
}

function freezePoint(x, y) {
  return Object.freeze({ x, y });
}

function freezeTrail(trail) {
  return Object.freeze(trail.map((point) => freezePoint(point.x, point.y)));
}

function add(from, direction) {
  const { dx, dy } = DIRECTIONS[direction];
  return freezePoint(from.x + dx, from.y + dy);
}

/**
 * Walls are line segments on cell boundaries and are named by their own
 * orientation:
 * - `{ axis: 'h', x, y }` is a horizontal wall between (x, y) and (x, y + 1);
 *   it blocks north/south steps.
 * - `{ axis: 'v', x, y }` is a vertical wall between (x, y) and (x + 1, y);
 *   it blocks east/west steps.
 */
export function wallBetween(level, from, direction) {
  const { dx, dy } = DIRECTIONS[direction];
  for (const wall of level.walls ?? []) {
    if (wall.axis === 'h') {
      if (dy !== 0 && from.x === wall.x && ((from.y === wall.y && dy === 1) || (from.y === wall.y + 1 && dy === -1))) {
        return true;
      }
    } else if (dx !== 0 && from.y === wall.y && ((from.x === wall.x && dx === 1) || (from.x === wall.x + 1 && dx === -1))) {
      return true;
    }
  }
  return false;
}

function isBlocked(level, point) {
  return (level.blocked ?? []).some((cell) => cell.x === point.x && cell.y === point.y);
}

function isReleasePoint(level, point) {
  return level.releasePoints.some((cell) => cell.x === point.x && cell.y === point.y);
}

/** True when every step of a trail is orthogonal and legal, and it ends on the robot. */
export function isContinuousTrail(level, trail, position) {
  if (!Array.isArray(trail) || trail.length === 0) return false;
  if (!samePoint(trail[trail.length - 1], position)) return false;
  for (const point of trail) {
    if (point.x < 0 || point.y < 0 || point.x >= level.width || point.y >= level.height) return false;
    if (isBlocked(level, point)) return false;
  }
  for (let index = 1; index < trail.length; index += 1) {
    const step = trail[index];
    const previous = trail[index - 1];
    const dx = step.x - previous.x;
    const dy = step.y - previous.y;
    if (Math.abs(dx) + Math.abs(dy) !== 1) return false;
    const direction = dx === 1 ? 'right' : dx === -1 ? 'left' : dy === 1 ? 'down' : 'up';
    if (wallBetween(level, previous, direction)) return false;
  }
  return true;
}

export function trailLength(trail) {
  return Math.max(0, trail.length - 1);
}

// ---------------------------------------------------------------------------
// Level validation
// ---------------------------------------------------------------------------

export function validateLevel(level) {
  if (!level || typeof level !== 'object') throw new TypeError('level must be an object');
  const { width, height } = level;
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 3 || height < 3) {
    throw new RangeError('level width and height must be integers >= 3');
  }
  if (width * height > 400) throw new RangeError('level is too large');

  const checkPoint = (point, label) => {
    if (!point || !Number.isInteger(point.x) || !Number.isInteger(point.y)) {
      throw new TypeError(`${label} must be an integer point`);
    }
    if (point.x < 0 || point.y < 0 || point.x >= width || point.y >= height) {
      throw new RangeError(`${label} lies outside the level`);
    }
  };

  // A release pad may sit on a start cell or on a terminal (that is how a
  // cable begins life, and how a terminal can also be a reconnection point).
  const occupied = new Map();
  const claim = (point, label, { allowPadOverlap = false } = {}) => {
    checkPoint(point, label);
    const key = pointKey(point);
    const owner = occupied.get(key);
    if (owner && allowPadOverlap && (owner.startsWith('start') || owner.startsWith('terminals'))) return;
    if (owner) throw new RangeError(`${label} overlaps ${owner}`);
    occupied.set(key, label);
  };

  claim(level.startA, 'startA');
  claim(level.startB, 'startB');
  if (!Array.isArray(level.terminals) || level.terminals.length !== 2) {
    throw new RangeError('a level needs exactly two terminals');
  }
  level.terminals.forEach((terminal, index) => claim(terminal, `terminals[${index}]`));
  if (!Array.isArray(level.releasePoints) || level.releasePoints.length < 1) {
    throw new RangeError('a level needs at least one release point');
  }
  level.releasePoints.forEach((point, index) => claim(point, `releasePoints[${index}]`, { allowPadOverlap: true }));
  for (const [index, cell] of (level.blocked ?? []).entries()) {
    claim(cell, `blocked[${index}]`);
  }
  for (const [index, wall] of (level.walls ?? []).entries()) {
    if (wall.axis === 'h') {
      if (!Number.isInteger(wall.x) || wall.x < 0 || wall.x >= width) throw new RangeError(`walls[${index}].x is outside the level`);
      if (!Number.isInteger(wall.y) || wall.y < 0 || wall.y >= height - 1) throw new RangeError(`walls[${index}].y must have a south neighbour`);
    } else if (wall.axis === 'v') {
      if (!Number.isInteger(wall.y) || wall.y < 0 || wall.y >= height) throw new RangeError(`walls[${index}].y is outside the level`);
      if (!Number.isInteger(wall.x) || wall.x < 0 || wall.x >= width - 1) throw new RangeError(`walls[${index}].x must have an east neighbour`);
    } else {
      throw new TypeError(`walls[${index}].axis must be "h" or "v"`);
    }
  }
  if (!Number.isInteger(level.maxCableLength) || level.maxCableLength < 1) {
    throw new RangeError('maxCableLength must be an integer >= 1');
  }
  if (!isReleasePoint(level, level.startA)) throw new RangeError('startA must be a release point');
  if (!isReleasePoint(level, level.startB)) throw new RangeError('startB must be a release point');
  return level;
}

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

function makeState(raw) {
  return Object.freeze({
    turn: raw.turn,
    active: raw.active,
    positions: Object.freeze({ A: freezePoint(raw.positions.A.x, raw.positions.A.y), B: freezePoint(raw.positions.B.x, raw.positions.B.y) }),
    linked: Object.freeze({ A: raw.linked.A, B: raw.linked.B }),
    anchors: Object.freeze({
      A: raw.anchors.A ? freezePoint(raw.anchors.A.x, raw.anchors.A.y) : null,
      B: raw.anchors.B ? freezePoint(raw.anchors.B.x, raw.anchors.B.y) : null,
    }),
    trails: Object.freeze({ A: freezeTrail(raw.trails.A), B: freezeTrail(raw.trails.B) }),
    won: raw.won,
  });
}

function cloneRaw(state) {
  return {
    turn: state.turn,
    active: state.active,
    positions: { A: { ...state.positions.A }, B: { ...state.positions.B } },
    linked: { ...state.linked },
    anchors: {
      A: state.anchors.A ? { ...state.anchors.A } : null,
      B: state.anchors.B ? { ...state.anchors.B } : null,
    },
    trails: { A: state.trails.A.map((point) => ({ ...point })), B: state.trails.B.map((point) => ({ ...point })) },
    won: state.won,
  };
}

export function cableUse(state) {
  return {
    A: trailLength(state.trails.A),
    B: trailLength(state.trails.B),
    total: trailLength(state.trails.A) + trailLength(state.trails.B),
  };
}

function error(reason, robot) {
  return Object.freeze({ ok: false, reason, robot: robot ?? null });
}

/** Non-mutating description used by the renderer and HUD. */
export function describeState(level, state) {
  const use = cableUse(state);
  const continuous = ROBOTS.every((robot) => (
    state.linked[robot]
    && state.anchors[robot] !== null
    && isContinuousTrail(level, state.trails[robot], state.positions[robot])
  ));
  const parked = Object.freeze({
    A: samePoint(state.positions.A, level.terminals[0]),
    B: samePoint(state.positions.B, level.terminals[1]),
  });
  return Object.freeze({
    turn: state.turn,
    active: state.active,
    won: state.won,
    connected: continuous,
    parked,
    positions: state.positions,
    linked: state.linked,
    anchors: state.anchors,
    trails: state.trails,
    cableUse: Object.freeze(use),
    maxCableLength: level.maxCableLength,
    terminals: level.terminals,
  });
}

// ---------------------------------------------------------------------------
// Game
// ---------------------------------------------------------------------------

export function createGame(level) {
  validateLevel(level);
  const other = (robot) => (robot === 'A' ? 'B' : 'A');

  function initialState() {
    return makeState({
      turn: 0,
      active: 'A',
      positions: { A: level.startA, B: level.startB },
      linked: { A: true, B: true },
      anchors: { A: level.startA, B: level.startB },
      trails: { A: [level.startA], B: [level.startB] },
      won: false,
    });
  }

  let state = initialState();
  let history = [state];

  function winAt(raw) {
    if (raw.won) return true;
    const parks = level.terminals.every((terminal, index) => {
      const robot = ROBOTS[index];
      return samePoint(raw.positions[robot], terminal);
    });
    if (!parks) return false;
    if (!raw.linked.A || !raw.linked.B) return false;
    if (trailLength(raw.trails.A) + trailLength(raw.trails.B) > level.maxCableLength) return false;
    return ROBOTS.every((robot) => (
      raw.anchors[robot] !== null
      && isReleasePoint(level, raw.anchors[robot])
      && isContinuousTrail(level, raw.trails[robot], raw.positions[robot])
    ));
  }

  function commit(mutate) {
    const raw = cloneRaw(state);
    const result = mutate(raw);
    if (result) return result;
    raw.turn += 1;
    raw.active = other(state.active);
    raw.won = winAt(raw);
    state = makeState(raw);
    history.push(state);
    return Object.freeze({ ok: true, turn: state.turn, active: state.active, won: state.won });
  }

  function applyMove(robot, direction) {
    if (!Object.hasOwn(DIRECTIONS, direction)) return error(REASONS.invalidDirection, robot);
    const from = state.positions[robot];
    const to = add(from, direction);
    if (to.x < 0 || to.y < 0 || to.x >= level.width || to.y >= level.height) return error(REASONS.outOfBounds, robot);
    if (isBlocked(level, to)) return error(REASONS.blocked, robot);
    if (samePoint(to, state.positions[other(robot)])) return error(REASONS.occupied, robot);
    // Dragging a coupled cable across a wall edge is the one forbidden step:
    // a released robot may cross, because it is not pulling the line.
    if (state.linked[robot] && wallBetween(level, from, direction)) return error(REASONS.wall, robot);

    return commit((raw) => {
      raw.positions[robot] = { x: to.x, y: to.y };
      if (!state.linked[robot]) return null;
      const trail = raw.trails[robot];
      const before = trail.length >= 2 ? trail[trail.length - 2] : null;
      if (before && samePoint(before, to)) {
        trail.pop();
        return null;
      }
      const use = cableUse(state);
      if (use.total + 1 > level.maxCableLength) return error(REASONS.cableTooLong, robot);
      trail.push({ x: to.x, y: to.y });
      return null;
    });
  }

  function applyRelease(robot) {
    if (!state.linked[robot]) return error(REASONS.notLinked, robot);
    if (!isReleasePoint(level, state.positions[robot])) return error(REASONS.notAtReleasePoint, robot);
    return commit((raw) => {
      raw.linked[robot] = false;
      raw.anchors[robot] = null;
      raw.trails[robot] = [];
      return null;
    });
  }

  function applyLink(robot) {
    if (state.linked[robot]) return error(REASONS.alreadyLinked, robot);
    if (!isReleasePoint(level, state.positions[robot])) return error(REASONS.notAtReleasePoint, robot);
    return commit((raw) => {
      raw.linked[robot] = true;
      raw.anchors[robot] = { ...state.positions[robot] };
      raw.trails[robot] = [{ ...state.positions[robot] }];
      return null;
    });
  }

  function act(command) {
    if (!command || typeof command !== 'object' || typeof command.robot !== 'string') {
      return error(REASONS.unknownCommand);
    }
    if (!ROBOTS.includes(command.robot)) return error(REASONS.unknownRobot, command.robot);
    if (state.won) return error(REASONS.finished, command.robot);
    if (command.robot !== state.active) return error(REASONS.wrongTurn, command.robot);
    if (!ACTIONS.includes(command.action)) return error(REASONS.unknownAction, command.robot);
    switch (command.action) {
      case 'move':
        return applyMove(command.robot, command.direction);
      case 'release':
        return applyRelease(command.robot);
      case 'link':
        return applyLink(command.robot);
      default:
        return error(REASONS.unknownAction, command.robot);
    }
  }

  return Object.freeze({
    level,
    getState: () => state,
    getHistory: () => Object.freeze([...history]),
    canUndo: () => history.length > 1,
    act,
    undo() {
      if (history.length <= 1) return false;
      history.pop();
      state = history[history.length - 1];
      return true;
    },
    restart() {
      state = initialState();
      history = [state];
      return state;
    },
    describe: () => describeState(level, state),
  });
}
