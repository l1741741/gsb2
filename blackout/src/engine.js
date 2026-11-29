// 停电检修练习：游戏引擎。
//
// 回合结算管线（每个已提交动作结束后执行一次，顺序固定）：
//   1. 依据动作后的线网拓扑求连通分量；
//   2. 含"存活电源"（发电机，或电量 > 0 的电池）的分量标记为通电；
//      成环但不含电源的分量不通电——电不会凭空产生；
//   3. 设备通电状态同时确定；中继类设备再按依赖链（同一次结算内）判定是否工作；
//   4. 仅"工作中"的设备计入负载；发电机分量不耗电池，否则分量内电池按电量比例分摊，
//      负载超过总电量时全部电池耗尽（本回合设备仍工作，下回合起断电）；
//   5. 工作中的水泵排干目标积水（地形改变，后续回合可通行/布线）；
//   6. 所有检查点工作 => 胜利；否则不存在任何存活电源 => 失败。
// 非法动作在任何状态变更前抛出 IllegalActionError，因此不消耗回合。

import {
  DEVICE,
  ILLEGAL_REASON,
  IllegalActionError,
  SOURCE,
  TILE,
  cableAllowed,
  edgeKey,
  isOrthogonal,
  key,
  parseEdge,
  passable,
  tileAt,
  validateLevel,
} from './model.js';

export function createGame(level) {
  validateLevel(level);
  const state = {
    level,
    turn: 0,
    tiles: level.tiles.map((row) => [...row]),
    wires: new Set(level.wires ?? []),
    fixedWires: new Set(level.fixedWires ?? []),
    squads: level.squads.map((squad) => ({ ...squad })),
    charges: new Map(
      level.sources
        .filter((source) => source.kind === SOURCE.BATTERY)
        .map((source) => [source.id, source.charge]),
    ),
    history: [],
    actionLog: [],
    report: null,
    status: 'running',
  };
  state.report = settle(state, { initial: true });
  return state;
}

function deviceAt(level, cellKey) {
  return level.devices.find((device) => key(device.x, device.y) === cellKey) ?? null;
}

function sourceAt(level, cellKey) {
  return level.sources.find((source) => key(source.x, source.y) === cellKey) ?? null;
}

function buildComponents(state) {
  const adjacency = new Map();
  const ensure = (cellKey) => {
    if (!adjacency.has(cellKey)) adjacency.set(cellKey, []);
    return adjacency.get(cellKey);
  };
  for (const edge of [...state.wires, ...state.fixedWires]) {
    const { a, b } = parseEdge(edge);
    const ka = key(a.x, a.y);
    const kb = key(b.x, b.y);
    ensure(ka).push(kb);
    ensure(kb).push(ka);
  }
  for (const source of state.level.sources) ensure(key(source.x, source.y));
  for (const device of state.level.devices) ensure(key(device.x, device.y));

  const seen = new Set();
  const components = [];
  for (const start of adjacency.keys()) {
    if (seen.has(start)) continue;
    const cells = [];
    const queue = [start];
    seen.add(start);
    while (queue.length > 0) {
      const cellKey = queue.shift();
      cells.push(cellKey);
      for (const neighbour of adjacency.get(cellKey)) {
        if (!seen.has(neighbour)) {
          seen.add(neighbour);
          queue.push(neighbour);
        }
      }
    }
    components.push(cells);
  }
  return components;
}

export function settle(state, { initial = false } = {}) {
  const { level } = state;
  const components = buildComponents(state);
  const events = [];
  const deviceStates = new Map();
  const componentReports = [];

  // 步骤 1-2：连通分量与通电判定。
  for (const cells of components) {
    const cellSet = new Set(cells);
    const sourcesHere = level.sources.filter((source) => cellSet.has(key(source.x, source.y)));
    const isLive = (source) => source.kind === SOURCE.GENERATOR
      || (state.charges.get(source.id) ?? 0) > 0;
    const energized = sourcesHere.some(isLive);
    const hasGenerator = sourcesHere.some((source) => source.kind === SOURCE.GENERATOR);

    for (const cellKey of cells) {
      const device = deviceAt(level, cellKey);
      if (device) deviceStates.set(device.id, { energized, working: false });
    }
    componentReports.push({ cells, energized, hasGenerator, sources: sourcesHere, load: 0, drains: [] });
  }

  // 步骤 3：依赖链在同一次结算内求解。前置设备本回合工作，中继本回合即工作。
  const workingMemo = new Map();
  const resolveWorking = (deviceId, stack = new Set()) => {
    if (workingMemo.has(deviceId)) return workingMemo.get(deviceId);
    if (stack.has(deviceId)) {
      throw new Error(`dependency cycle involving device ${deviceId}`);
    }
    const device = level.devices.find((entry) => entry.id === deviceId);
    const base = deviceStates.get(deviceId)?.energized === true;
    let working = base;
    if (base && device.requires) {
      stack.add(deviceId);
      working = resolveWorking(device.requires, stack);
      stack.delete(deviceId);
    }
    workingMemo.set(deviceId, working);
    const entry = deviceStates.get(deviceId);
    if (entry) entry.working = working;
    return working;
  };
  for (const device of level.devices) resolveWorking(device.id);

  // 步骤 4：负载与电池消耗。仅工作中的设备耗电。
  for (const report of componentReports) {
    const workingDevices = level.devices.filter(
      (device) => report.cells.includes(key(device.x, device.y))
        && workingMemo.get(device.id) === true,
    );
    report.load = workingDevices.reduce((sum, device) => sum + device.load, 0);

    if (initial || !report.energized || report.load === 0) continue;
    if (report.hasGenerator) {
      events.push({ type: 'generator_supply', cells: report.cells, load: report.load });
      continue;
    }
    const batteries = report.sources.filter((source) => source.kind === SOURCE.BATTERY);
    const totalCharge = batteries.reduce((sum, source) => sum + state.charges.get(source.id), 0);
    if (totalCharge <= 0) continue;
    for (const battery of batteries) {
      const charge = state.charges.get(battery.id);
      const drain = report.load >= totalCharge ? charge : (report.load * charge) / totalCharge;
      state.charges.set(battery.id, charge - drain);
      report.drains.push({ batteryId: battery.id, drain });
      events.push({ type: 'battery_drain', batteryId: battery.id, drain });
    }
    if (report.load > totalCharge) {
      events.push({ type: 'brownout', cells: report.cells, load: report.load, capacity: totalCharge });
    }
  }

  // 步骤 5：水泵排干相邻积水。
  const drainedCells = [];
  if (!initial) {
    for (const device of level.devices) {
      if (device.kind !== DEVICE.PUMP || workingMemo.get(device.id) !== true) continue;
      const { x, y } = device.drains;
      if (tileAt(state, x, y) === TILE.WATER) {
        state.tiles[y][x] = TILE.FLOOR;
        drainedCells.push({ x, y });
        events.push({ type: 'pump_drain', x, y, pumpId: device.id });
      }
    }
  }

  // 步骤 6：胜负判定（胜利优先于失败）。
  const checkpoints = level.devices.filter((device) => device.kind === DEVICE.CHECKPOINT);
  const litCheckpoints = checkpoints.filter((device) => workingMemo.get(device.id) === true);
  let status = state.status;
  if (!initial) {
    if (litCheckpoints.length === checkpoints.length) {
      status = 'won';
      events.push({ type: 'win' });
    } else {
      const hasGenerator = level.sources.some((source) => source.kind === SOURCE.GENERATOR);
      const liveBattery = level.sources.some(
        (source) => source.kind === SOURCE.BATTERY && (state.charges.get(source.id) ?? 0) > 0,
      );
      if (!hasGenerator && !liveBattery) {
        status = 'lost';
        events.push({ type: 'exhausted' });
      }
    }
  }
  state.status = status;

  const lines = [];
  for (const report of componentReports) {
    if (!report.energized) {
      lines.push(`孤立/未通电分量（${report.cells.length} 格）不供电`);
      continue;
    }
    if (report.load === 0) {
      lines.push('通电分量本回合无工作负载');
    } else if (report.hasGenerator) {
      lines.push(`发电机承担负载 ${report.load}`);
    } else {
      const drained = report.drains.reduce((sum, entry) => sum + entry.drain, 0);
      lines.push(`电池网供电负载 ${report.load}，消耗电量 ${round1(drained)}`);
    }
  }
  for (const cell of drainedCells) lines.push(`水泵排干积水 (${cell.x}, ${cell.y})`);

  return {
    turn: state.turn,
    components: componentReports.map((report) => ({
      energized: report.energized,
      hasGenerator: report.hasGenerator,
      load: report.load,
      cells: [...report.cells],
      drains: report.drains.map((entry) => ({ ...entry })),
    })),
    devices: level.devices.map((device) => ({
      id: device.id,
      energized: deviceStates.get(device.id)?.energized === true,
      working: workingMemo.get(device.id) === true,
    })),
    checkpoints: { total: checkpoints.length, lit: litCheckpoints.length },
    drainedCells: drainedCells.map((cell) => ({ ...cell })),
    events,
    log: lines,
    status,
  };
}

function round1(value) {
  return Math.round(value * 10) / 10;
}

function requireRunning(state) {
  if (state.status !== 'running') {
    throw new IllegalActionError(ILLEGAL_REASON.GAME_OVER, `对局已结束（${state.status}），请重开或撤销`);
  }
}

function findSquad(state, squadId) {
  const squad = state.squads.find((entry) => entry.id === squadId);
  if (!squad) {
    throw new IllegalActionError(ILLEGAL_REASON.BAD_SQUAD, `未知小队：${squadId}`);
  }
  return squad;
}

function integerCell(cell) {
  return cell && Number.isInteger(cell.x) && Number.isInteger(cell.y);
}

export function applyMove(state, squadId, target) {
  requireRunning(state);
  const squad = findSquad(state, squadId);
  if (!integerCell(target)) {
    throw new IllegalActionError(ILLEGAL_REASON.BAD_TARGET, '目标坐标必须是整数格');
  }
  if (tileAt(state.level, target.x, target.y) === TILE.WALL) {
    throw new IllegalActionError(ILLEGAL_REASON.BLOCKED, '目标格在地图外或为墙体');
  }
  if (!isOrthogonal(squad, target)) {
    throw new IllegalActionError(ILLEGAL_REASON.TOO_FAR, '每回合只能移动到相邻一格');
  }
  if (!passable(state.level, state.tiles, target.x, target.y)) {
    throw new IllegalActionError(ILLEGAL_REASON.WATER, '积水未排干，小队无法进入');
  }
  if (state.squads.some((other) => other.id !== squad.id && other.x === target.x && other.y === target.y)) {
    throw new IllegalActionError(ILLEGAL_REASON.BLOCKED, '目标格被另一支小队占用');
  }
  state.history.push(makeSnapshot(state));
  squad.x = target.x;
  squad.y = target.y;
  state.turn += 1;
  state.actionLog.push({ type: 'move', squad: squadId, x: target.x, y: target.y });
  state.report = settle(state);
  return state.report;
}

export function applyRewire(state, squadId, a, b) {
  requireRunning(state);
  const squad = findSquad(state, squadId);
  if (!integerCell(a) || !integerCell(b)) {
    throw new IllegalActionError(ILLEGAL_REASON.BAD_TARGET, '边的两端必须是整数格');
  }
  if (!isOrthogonal(a, b)) {
    throw new IllegalActionError(ILLEGAL_REASON.TOO_FAR, '只能改接相邻两格之间的线段');
  }
  const edge = edgeKey(a, b);
  if (state.fixedWires.has(edge)) {
    throw new IllegalActionError(ILLEGAL_REASON.EDGE_FIXED, '该线段为固定线缆，不能拆除');
  }
  const squadKey = key(squad.x, squad.y);
  if (squadKey !== key(a.x, a.y) && squadKey !== key(b.x, b.y)) {
    throw new IllegalActionError(ILLEGAL_REASON.TOO_FAR, '只能改接与当前所在格相邻的线段');
  }
  for (const cell of [a, b]) {
    const tile = tileAt(state.level, cell.x, cell.y);
    if (tile === TILE.WALL) {
      throw new IllegalActionError(ILLEGAL_REASON.EDGE_WALL, '线缆不能经过墙体');
    }
    if (!cableAllowed(state.level, state.tiles, cell.x, cell.y)) {
      throw new IllegalActionError(ILLEGAL_REASON.EDGE_WATER, '积水未排干，线缆不能经过该格');
    }
  }
  state.history.push(makeSnapshot(state));
  if (state.wires.has(edge)) {
    state.wires.delete(edge);
  } else {
    state.wires.add(edge);
  }
  state.turn += 1;
  state.actionLog.push({ type: 'rewire', squad: squadId, edge });
  state.report = settle(state);
  return state.report;
}

export function canUndo(state) {
  return state.history.length > 0;
}

// 撤销快照只捕获“一个动作之前”的最小可变状态，不嵌套保存历史，避免随回合数平方级膨胀。
function makeSnapshot(state) {
  return {
    turn: state.turn,
    tiles: state.tiles.map((row) => [...row]),
    wires: new Set(state.wires),
    squads: state.squads.map((squad) => ({ ...squad })),
    charges: new Map(state.charges),
    actionLog: state.actionLog.map((entry) => ({ ...entry })),
    report: state.report,
    status: state.status,
  };
}

function restoreSnapshot(state, snapshot) {
  state.turn = snapshot.turn;
  state.tiles = snapshot.tiles.map((row) => [...row]);
  state.wires = new Set(snapshot.wires);
  state.squads = snapshot.squads.map((squad) => ({ ...squad }));
  state.charges = new Map(snapshot.charges);
  state.actionLog = snapshot.actionLog.map((entry) => ({ ...entry }));
  state.report = snapshot.report;
  state.status = snapshot.status;
}

export function undo(state) {
  if (!canUndo(state)) return state.report;
  const snapshot = state.history.pop();
  restoreSnapshot(state, snapshot);
  return state.report;
}

// ---- 序列化与回放 -----------------------------------------------------------

export function toPlain(state) {
  return {
    turn: state.turn,
    tiles: state.tiles.map((row) => [...row]),
    wires: [...state.wires],
    fixedWires: [...state.fixedWires],
    squads: state.squads.map((squad) => ({ ...squad })),
    charges: Object.fromEntries(state.charges),
    actionLog: state.actionLog.map((entry) => ({ ...entry })),
    report: state.report,
    status: state.status,
  };
}

export function fromPlain(level, plain) {
  return {
    level,
    turn: plain.turn,
    tiles: plain.tiles.map((row) => [...row]),
    wires: new Set(plain.wires),
    fixedWires: new Set(plain.fixedWires),
    squads: plain.squads.map((squad) => ({ ...squad })),
    charges: new Map(Object.entries(plain.charges)),
    history: [],
    actionLog: plain.actionLog.map((entry) => ({ ...entry })),
    report: plain.report,
    status: plain.status,
  };
}

export const REPLAY_FORMAT = 'blackout-replay';
export const REPLAY_VERSION = 1;

export function buildReplay(state, { title = '' } = {}) {
  return {
    format: REPLAY_FORMAT,
    version: REPLAY_VERSION,
    title,
    levelId: state.level.id,
    level: state.level,
    actions: structuredClone(state.actionLog),
  };
}

export function exportReplay(state, options) {
  return JSON.stringify(buildReplay(state, options), null, 2);
}

export function parseReplay(text) {
  let replay;
  try {
    replay = JSON.parse(text);
  } catch (error) {
    throw new Error(`回放不是合法 JSON：${error.message}`);
  }
  if (replay.format !== REPLAY_FORMAT || replay.version !== REPLAY_VERSION) {
    throw new Error('回放格式或版本不受支持');
  }
  if (!replay.level || !Array.isArray(replay.actions)) {
    throw new Error('回放缺少关卡或动作数据');
  }
  return replay;
}

// 按回放逐步重建对局；任何一步非法都会带动作序号抛出，回放本身不会被静默吞掉。
export function replayGame(replay) {
  const state = createGame(replay.level);
  replay.actions.forEach((action, index) => {
    try {
      if (action.type === 'move') {
        applyMove(state, action.squad, { x: action.x, y: action.y });
      } else if (action.type === 'rewire') {
        const { a, b } = parseEdge(action.edge);
        applyRewire(state, action.squad, a, b);
      } else {
        throw new Error(`未知动作类型 ${action.type}`);
      }
    } catch (error) {
      throw new Error(`回放第 ${index + 1} 步无法重放：${error.message}`);
    }
  });
  return state;
}

// 便捷重放：给定关卡与动作数组（如内置通关回放），逐步重建并返回最终状态。
export function replayActions(level, actions) {
  return replayGame({ format: REPLAY_FORMAT, version: REPLAY_VERSION, level, actions });
}
