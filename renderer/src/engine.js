// 纯函数游戏引擎：不依赖 DOM，可在 Node 与浏览器中运行。
// 一切状态转移都是确定性的：同一串合法操作重放必然得到同一状态。
// 非法动作返回“同一个状态对象引用”，地图、线路与回合号均不变。
//
// cable 是从 A 端格点到 B 端格点的完整格点枚举（每两个相邻顶点相距一格边），
// 因此 cable.length - 1 就是实际已用线长；折弯点即方向发生变化的内部顶点。
import { LEVELS, keyOf, normalizeLevel } from './levels.js';

export const DIRECTIONS = Object.freeze({
  up: { dx: 0, dy: -1 },
  down: { dx: 0, dy: 1 },
  left: { dx: -1, dy: 0 },
  right: { dx: 1, dy: 0 },
});

const ROBOTS = ['A', 'B'];
const OTHER = { A: 'B', B: 'A' };

export function loadLevel(index) {
  if (!Number.isInteger(index) || index < 0 || index >= LEVELS.length) {
    throw new RangeError(`unknown level index: ${index}`);
  }
  return normalizeLevel(LEVELS[index]);
}

// 逐格枚举两个同行/同列格点之间的全部格点（含两端）。
function straightCells(from, to) {
  const cells = [];
  const stepX = Math.sign(to.x - from.x);
  const stepY = Math.sign(to.y - from.y);
  let x = from.x;
  let y = from.y;
  cells.push({ x, y });
  while (x !== to.x || y !== to.y) {
    x += stepX;
    y += stepY;
    cells.push({ x, y });
  }
  return cells;
}

export function createInitialState(levelIndex = 0) {
  const level = loadLevel(levelIndex);
  const a = { x: level.starts.A[0], y: level.starts.A[1] };
  const b = { x: level.starts.B[0], y: level.starts.B[1] };
  const cable = straightCells(a, b);
  validateCable(level, cable);
  return freeze({
    levelIndex,
    positions: { A: { ...a }, B: { ...b } },
    linked: { A: true, B: true },
    // 两端都连接时 cable 从 A 端延伸到 B 端；
    // 一端脱接时 cable 仍完整保留，freeEnd 记录悬空接线点与所属机器人。
    cable: cable.map((cell) => ({ ...cell })),
    freeEnd: null,
    turn: 0,
    active: 'A',
    won: false,
  });
}

function freeze(state) {
  Object.freeze(state);
  Object.freeze(state.positions);
  Object.freeze(state.positions.A);
  Object.freeze(state.positions.B);
  Object.freeze(state.linked);
  Object.freeze(state.cable);
  for (const cell of state.cable) Object.freeze(cell);
  if (state.freeEnd) {
    Object.freeze(state.freeEnd);
    Object.freeze(state.freeEnd.cell);
  }
  return state;
}

export function cableLength(cable) {
  return cable.length - 1;
}

// 线路合法性：正交步进、顶点非墙、无重复顶点、折弯只在转角柱、长度不超限。
export function validateCable(level, cable) {
  if (cable.length < 2) return '线路至少需要两个端点';
  const seen = new Set();
  for (let i = 0; i < cable.length; i += 1) {
    const cell = cable[i];
    const key = keyOf([cell.x, cell.y]);
    if (seen.has(key)) return '线路不能重复经过同一格点';
    seen.add(key);
    if (level.wallSet.has(key)) return '线路不能穿过障碍格';
    if (i === 0) continue;
    const prev = cable[i - 1];
    const manhattan = Math.abs(cell.x - prev.x) + Math.abs(cell.y - prev.y);
    if (manhattan !== 1) return '线路只能沿水平或垂直格边延伸';
    if (i >= 2) {
      const before = cable[i - 2];
      const aligned = (before.x === prev.x && prev.x === cell.x)
        || (before.y === prev.y && prev.y === cell.y);
      // 反方向共线折返只是直线延续，不算折弯。
      const reverses = (before.x - prev.x) * (cell.x - prev.x) < 0
        || (before.y - prev.y) * (cell.y - prev.y) < 0;
      const bendKey = keyOf([prev.x, prev.y]);
      if (!aligned && !reverses && !level.postSet.has(bendKey)) {
        return '信号线只能在转角柱处折弯';
      }
    }
  }
  if (cableLength(cable) > level.maxLength) {
    return `信号线长度超过上限 ${level.maxLength}`;
  }
  return null;
}

function inside(level, cell) {
  return cell.x >= 0 && cell.y >= 0 && cell.x < level.width && cell.y < level.height;
}

function sameCell(a, b) {
  return a.x === b.x && a.y === b.y;
}

function nextTurn(state) {
  return {
    turn: state.turn + 1,
    active: state.active === 'A' ? 'B' : 'A',
  };
}

function checkWin(level, draft) {
  if (!draft.linked.A || !draft.linked.B) return false;
  const onA = draft.positions.A.x === level.terminals.A[0]
    && draft.positions.A.y === level.terminals.A[1];
  const onB = draft.positions.B.x === level.terminals.B[0]
    && draft.positions.B.y === level.terminals.B[1];
  if (!onA || !onB) return false;
  // 胜利不只看角色位置：两端都在端子上且线路仍连续合法才算接通。
  return validateCable(level, draft.cable) === null
    && sameCell(draft.cable[0], draft.positions.A)
    && sameCell(draft.cable[draft.cable.length - 1], draft.positions.B);
}

function commit(state, draft) {
  const level = loadLevel(state.levelIndex);
  const turnInfo = nextTurn(state);
  const finalized = {
    ...draft,
    levelIndex: state.levelIndex,
    turn: turnInfo.turn,
    active: turnInfo.active,
    won: checkWin(level, draft),
  };
  return freeze(finalized);
}

function cloneState(state) {
  return {
    positions: {
      A: { ...state.positions.A },
      B: { ...state.positions.B },
    },
    linked: { ...state.linked },
    cable: state.cable.map((cell) => ({ ...cell })),
    freeEnd: state.freeEnd
      ? { robot: state.freeEnd.robot, cell: { ...state.freeEnd.cell } }
      : null,
  };
}

// action: { type: 'move', robot: 'A'|'B', dir: 'up'|'down'|'left'|'right' }
function applyMove(level, state, action) {
  const vector = DIRECTIONS[action.dir];
  if (!vector) return state;
  const robot = action.robot;
  const other = OTHER[robot];
  const from = state.positions[robot];
  const to = { x: from.x + vector.dx, y: from.y + vector.dy };

  if (!inside(level, to)) return state;
  if (sameCell(to, state.positions[other])) return state;
  if (level.wallSet.has(keyOf([to.x, to.y]))) return state;

  const draft = cloneState(state);
  draft.positions[robot] = to;

  if (!state.linked[robot]) {
    // 脱接机器人自由行走，不触碰线路；freeEnd 保留在原接线点。
    return commit(state, draft);
  }

  const atHead = robot === 'A';
  const endpointIndex = atHead ? 0 : draft.cable.length - 1;
  const backtrackIndex = atHead ? 1 : draft.cable.length - 2;
  const endpoint = draft.cable[endpointIndex];
  if (!sameCell(endpoint, from)) return state; // 内部一致性保护

  if (sameCell(draft.cable[backtrackIndex], to)) {
    // 原路退回：收回线长，移除末端顶点（可能正是之前留下的转角）。
    // 另一端悬空时也至少保留一条格边，线路不能缩成单点。
    if (draft.cable.length < 3 && draft.freeEnd) return state;
    if (atHead) draft.cable.shift();
    else draft.cable.pop();
  } else {
    // 延伸新线：不能穿墙（目标是墙已在前面拦截），折弯必须落在转角柱，
    // 长度不能超限；任何一项不满足都整步拒绝。
    if (atHead) {
      // 头部插入会让原端点成为新的内部折弯点，单独校验它。
      const oldHead = draft.cable[0];
      const incoming = { ...to };
      const outgoing = draft.cable[1];
      const bends = !(incoming.x === oldHead.x && oldHead.x === outgoing.x)
        && !(incoming.y === oldHead.y && oldHead.y === outgoing.y);
      const reverses = (incoming.x - oldHead.x) * (outgoing.x - oldHead.x) < 0
        || (incoming.y - oldHead.y) * (outgoing.y - oldHead.y) < 0;
      if (bends && !reverses && !level.postSet.has(keyOf([oldHead.x, oldHead.y]))) return state;
      draft.cable.unshift({ ...to });
    } else {
      draft.cable.push({ ...to });
    }
    if (validateCable(level, draft.cable) !== null) return state;
  }
  return commit(state, draft);
}

// action: { type: 'release', robot }
function applyRelease(level, state, action) {
  const robot = action.robot;
  const other = OTHER[robot];
  if (!state.linked[robot] || !state.linked[other]) return state; // 不允许两端同时脱接
  const cell = state.positions[robot];
  if (!level.jackSet.has(keyOf([cell.x, cell.y]))) return state; // 只在接线点释放
  if (state.cable.length < 3) return state;

  const draft = cloneState(state);
  // 线留在接线点上：该格同时是线路端点与悬空锚点。
  draft.linked[robot] = false;
  draft.freeEnd = { robot, cell: { ...cell } };
  return commit(state, draft);
}

// action: { type: 'reconnect', robot }
function applyReconnect(level, state, action) {
  const robot = action.robot;
  if (state.linked[robot]) return state;
  if (!state.freeEnd || state.freeEnd.robot !== robot) return state;

  const cell = state.positions[robot];
  if (!level.jackSet.has(keyOf([cell.x, cell.y]))) return state; // 只在接线点重连

  const atHead = robot === 'A';
  const anchor = state.freeEnd.cell;
  if (anchor.x !== cell.x && anchor.y !== cell.y) return state; // 只允许直线拼接

  // 走回悬空接线点本身：无新线段，幂等地恢复两端连通。
  if (sameCell(anchor, cell)) {
    const draft = cloneState(state);
    draft.linked[robot] = true;
    draft.linked[OTHER[robot]] = true;
    draft.freeEnd = null;
    return commit(state, draft);
  }

  // 逐格铺线，任何一格是墙即拒绝（不能穿墙重连）。
  const segment = straightCells(anchor, cell);
  for (const step of segment.slice(1)) {
    if (level.wallSet.has(keyOf([step.x, step.y]))) return state;
  }

  const cable = state.cable.map((entry) => ({ ...entry }));
  // 重连 = 把悬空端点 anchor 沿直线移到 robot 所在的 cell。
  // 新线为 cell→anchor（头部重连）或 anchor→cell（尾部重连），
  // 再与保留线缆在 anchor 处相接。anchor 在两段各出现一次，只保留一份；
  // 其余格即使共线也不是重复格，必须完整保留。
  let merged;
  if (atHead) {
    // segment 为 anchor→...→cell，反转得 cell→...→anchor。
    // 去掉末尾重复的 anchor，再接首点即 anchor 的保留线缆。
    const newHead = segment.slice().reverse().slice(0, -1).map((entry) => ({ ...entry }));
    merged = [...newHead, ...cable];
  } else {
    // segment 为 anchor→...→cell，去掉首点重复的 anchor，
    // 接在尾点即 anchor 的保留线缆之后。
    const newTail = segment.slice(1).map((entry) => ({ ...entry }));
    merged = [...cable.slice(0, -1), ...newTail];
  }
  // 若新段与保留线缆真的包含同一个非锚点格（路径自交），校验会拒绝。
  if (validateCable(level, merged) !== null) return state;

  const draft = cloneState(state);
  draft.cable = merged;
  draft.linked[robot] = true;
  draft.linked[OTHER[robot]] = true;
  draft.freeEnd = null;
  return commit(state, draft);
}

// 唯一的状态入口。非法动作（含回合不属于该机器人、已过关后的动作）原样返回。
export function applyAction(state, action) {
  if (!state || !action || typeof action.type !== 'string') return state;
  if (state.won) return state;
  if (action.robot && !ROBOTS.includes(action.robot)) return state;
  if (action.robot && action.robot !== state.active) return state;
  const level = loadLevel(state.levelIndex);

  switch (action.type) {
    case 'move':
      return applyMove(level, state, action);
    case 'release':
      return applyRelease(level, state, action);
    case 'reconnect':
      return applyReconnect(level, state, action);
    default:
      return state;
  }
}

// 把一串操作依次重放；任何一步非法都会抛出，便于测试与重放校验。
export function replay(levelIndex, actions) {
  let state = createInitialState(levelIndex);
  actions.forEach((action, index) => {
    const next = applyAction(state, action);
    if (next === state) {
      throw new Error(`action #${index} was rejected: ${JSON.stringify(action)}`);
    }
    state = next;
  });
  return state;
}
