// 临电抢修 —— 纯规则引擎（不依赖 DOM，可在 Node 与浏览器中运行）。
//
// 回合模型（每个成功指令 = 一个回合）：
//   1. 校验指令；非法指令直接返回错误，状态不变、回合数不增。
//   2. 应用改动（移动 / 敷设或拆除一段电缆 / 手动刀闸 / 非必要负载分合）。
//   3. resolveTurn 按固定管线结算：
//        a. 网络求解：从通电电源出发做可达性 BFS；接触器按确定性波次响应
//           （线圈所在格可达即闭合触点，闭合后立刻扩展网络，迭代至稳定）。
//        b. 检查点供电确认：通电则进度 +1（封顶 need），断电则进度清零。
//        c. 胜负判定：所有必保检查点达到 need => won（优先于电池耗尽判定）。
//        d. 电池结算：每回合固定待机损耗 + 所有通电负载/接触器线圈需求，扣减电量；
//           未获胜且电量归零 => lost(reason='battery-depleted')。
//
// 关键不变量：
//   - 只有与通电电源连通的导线/设备才带电；成环只是冗余，不会产生电源。
//   - 结算顺序与设备响应顺序完全确定，同状态同指令永远得到同结果。

import {
  DIRS,
  TERRAIN,
  cellKey,
  edgeKey,
  inBounds,
  isAdjacent,
  terrainKeyAt,
} from './terrain.js';

export const ENGINE_VERSION = 1;

export function ok() {
  return { ok: true };
}

export function fail(code, message, details = {}) {
  return { ok: false, code, message, details };
}

export function createGame(level) {
  const devices = {};
  for (const def of level.devices) {
    devices[def.id] = {
      id: def.id,
      kind: def.kind,
      // 手动刀闸的初始分合由关卡定义；接触器每回合重新求解，这里只记录最近结果。
      closed: def.kind === 'switch' ? Boolean(def.closed) : false,
      enabled: def.kind === 'load' ? (def.enabled ?? true) : true,
      powered: false,
      progress: 0,
    };
  }
  return {
    levelId: level.id,
    turn: 0,
    status: 'playing', // playing | won | lost
    reason: null, // 'battery-depleted' | null
    battery: {
      energy: level.battery.capacity,
      capacity: level.battery.capacity,
      idleDraw: level.battery.idleDraw ?? 1,
    },
    teams: level.teams.map((team) => ({
      id: team.id,
      name: team.name,
      color: team.color,
      x: team.x,
      y: team.y,
    })),
    cables: new Set((level.cables ?? []).map(([a, b]) => edgeKey(a, b))),
    devices,
    log: [],
    lastReport: null,
  };
}

// 把状态归一化为可深比较的纯数据（Set -> 排序数组），供测试与回放校验使用。
export function snapshotState(state) {
  return {
    levelId: state.levelId,
    turn: state.turn,
    status: state.status,
    reason: state.reason,
    battery: { ...state.battery },
    teams: state.teams.map((t) => ({ ...t })),
    cables: [...state.cables].sort(),
    devices: Object.fromEntries(
      Object.entries(state.devices)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([id, rt]) => [id, { ...rt }]),
    ),
    logLength: state.log.length,
  };
}

function findTeam(state, teamId) {
  return state.teams.find((t) => t.id === teamId) ?? null;
}

function findDeviceDef(level, id) {
  return level.devices.find((d) => d.id === id) ?? null;
}

// 纯校验：不修改 state。所有拒绝都必须是“明确原因 + 不消费回合”。
export function validateCommand(state, level, cmd) {
  if (!cmd || typeof cmd !== 'object') {
    return fail('BAD_COMMAND', '指令格式无效');
  }
  const team = findTeam(state, cmd.team);
  if (!team) {
    return fail('UNKNOWN_TEAM', `没有这支小队：${String(cmd.team)}`);
  }
  if (state.status !== 'playing') {
    return fail(
      'GAME_OVER',
      state.status === 'won' ? '本关已经完成，可撤销或重新开始' : '电池已经耗尽，本关结束',
    );
  }

  switch (cmd.t) {
    case 'move': {
      const dir = DIRS[cmd.dir];
      if (!dir) return fail('BAD_DIRECTION', `移动方向无效：${String(cmd.dir)}`);
      const nx = team.x + dir.dx;
      const ny = team.y + dir.dy;
      if (!inBounds(level, nx, ny)) {
        return fail('OUT_OF_BOUNDS', `${team.name} 前方超出地图范围`);
      }
      const terrain = TERRAIN[terrainKeyAt(level, nx, ny)];
      if (!terrain.walkable) {
        return fail(
          'TERRAIN_BLOCKED_MOVE',
          `${team.name} 不能进入「${terrain.name}」格（${nx},${ny}）：${terrain.note}`,
          { x: nx, y: ny, terrain: terrain.key },
        );
      }
      return ok();
    }

    case 'cable': {
      const { a, b, op } = cmd;
      if (!a || !b || !Number.isInteger(a.x) || !Number.isInteger(a.y)
        || !Number.isInteger(b.x) || !Number.isInteger(b.y)) {
        return fail('BAD_EDGE', '电缆端点坐标无效');
      }
      if (!inBounds(level, a.x, a.y) || !inBounds(level, b.x, b.y)) {
        return fail('OUT_OF_BOUNDS', '电缆端点超出地图范围');
      }
      if (!isAdjacent(a, b)) {
        return fail('NOT_ADJACENT', '一段电缆只能连接上下左右相邻的两个格子');
      }
      const key = edgeKey(a, b);
      const hasCable = state.cables.has(key);
      if (op === 'lay') {
        if (hasCable) return fail('CABLE_ALREADY_LAID', '这两个格子之间已经有一段电缆');
        for (const cell of [a, b]) {
          const terrain = TERRAIN[terrainKeyAt(level, cell.x, cell.y)];
          if (!terrain.cableable) {
            return fail(
              'CABLE_TERRAIN_BLOCKED',
              `电缆不能经过「${terrain.name}」格（${cell.x},${cell.y}）：${terrain.note}`,
              { x: cell.x, y: cell.y, terrain: terrain.key },
            );
          }
        }
      } else if (op === 'cut') {
        if (!hasCable) return fail('CABLE_NOT_LAID', '这两个格子之间没有电缆可拆除');
      } else {
        return fail('BAD_OP', `电缆操作类型无效：${String(op)}`);
      }
      const atEndpoint = (team.x === a.x && team.y === a.y)
        || (team.x === b.x && team.y === b.y);
      if (!atEndpoint) {
        return fail(
          'OUT_OF_RANGE',
          `${team.name} 必须站在该电缆的任一端点格（当前位于 ${team.x},${team.y}）才能${op === 'lay' ? '敷设' : '拆除'}`,
          { team: { x: team.x, y: team.y } },
        );
      }
      return ok();
    }

    case 'switch':
    case 'load': {
      const def = findDeviceDef(level, cmd.id);
      if (!def) return fail('DEVICE_NOT_FOUND', `找不到设备：${String(cmd.id)}`);
      if (cmd.t === 'switch' && def.kind !== 'switch') {
        return fail('DEVICE_NOT_OPERABLE', `「${def.name}」不是可手动操作的刀闸`);
      }
      if (cmd.t === 'load') {
        if (def.kind !== 'load') {
          return fail('DEVICE_NOT_OPERABLE', `「${def.name}」不是可分合的负载`);
        }
        if (def.essential) {
          return fail('ESSENTIAL_LOAD', `「${def.name}」是必保检查点，供电确认期间不能断开`);
        }
      }
      const teamHere = team.x === def.x && team.y === def.y;
      if (!teamHere) {
        return fail(
          'OUT_OF_RANGE',
          `${team.name} 需要先移动到「${def.name}」所在格（${def.x},${def.y}）才能操作（当前 ${team.x},${team.y}）`,
        );
      }
      return ok();
    }

    default:
      return fail('UNKNOWN_COMMAND', `未知指令类型：${String(cmd.t)}`);
  }
}

// 网络求解。
// 返回 { reach:Set<cellKey>, poweredIds:Set<deviceId>, closures:Map<id,bool>, responses:[...] }
//
// 确定性依赖响应规则（同一回合内）：
//   1. 手动刀闸的分合是玩家给定状态；接触器每回合开始视为断开。
//   2. 以所有通电电源格为种子做 BFS。普通格/电源/已闭合桥接设备允许电流继续穿过；
//      负载格是终端，不向后桥接；断开的刀闸/接触器同样阻断。
//   3. 每轮 BFS 后，按设备 id 字典序检查所有接触器：若其所在格已可达（线圈得电），
//      则在该响应波次闭合触点。只要有新闭合就重新 BFS，直到一轮内没有新闭合。
//   4. 闭合是单调的，因此最终网络与波次顺序无关；但日志按“波次 + id 序”记录，
//      使“同一回合内有先后依赖的设备如何响应”可复现、可测试。
export function solveNetwork(state, level) {
  const devByCell = new Map();
  for (const def of level.devices) devByCell.set(cellKey(def.x, def.y), def);

  const bridgeClosed = new Map();
  for (const def of level.devices) {
    if (def.kind === 'switch') bridgeClosed.set(def.id, Boolean(state.devices[def.id]?.closed));
    if (def.kind === 'contactor') bridgeClosed.set(def.id, false);
  }

  const responses = [];
  let reach = new Set();
  let wave = 0;

  const incidentCableNeighbors = (x, y) => {
    const neighbors = [];
    for (const dir of Object.values(DIRS)) {
      const nx = x + dir.dx;
      const ny = y + dir.dy;
      if (!inBounds(level, nx, ny)) continue;
      if (state.cables.has(edgeKey({ x, y }, { x: nx, y: ny }))) {
        neighbors.push({ x: nx, y: ny });
      }
    }
    return neighbors;
  };

  const bfs = () => {
    const seen = new Set();
    const queue = [];
    for (const def of level.devices) {
      if (def.kind === 'source') {
        const key = cellKey(def.x, def.y);
        if (!seen.has(key)) {
          seen.add(key);
          queue.push({ x: def.x, y: def.y });
        }
      }
    }
    while (queue.length > 0) {
      const cell = queue.shift();
      const def = devByCell.get(cellKey(cell.x, cell.y));
      let passThrough = true;
      if (def) {
        if (def.kind === 'load') passThrough = false;
        else if (def.kind === 'switch' || def.kind === 'contactor') {
          passThrough = bridgeClosed.get(def.id) === true;
        }
      }
      if (!passThrough) continue;
      for (const next of incidentCableNeighbors(cell.x, cell.y)) {
        const key = cellKey(next.x, next.y);
        if (!seen.has(key)) {
          seen.add(key);
          queue.push(next);
        }
      }
    }
    return seen;
  };

  // 安全上限：关卡设备数很少，波次不可能超过接触器数量 + 1。
  const maxWaves = level.devices.filter((d) => d.kind === 'contactor').length + 2;
  for (;;) {
    wave += 1;
    reach = bfs();
    const contactors = level.devices
      .filter((d) => d.kind === 'contactor')
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    let closedAny = false;
    for (const contactor of contactors) {
      const already = bridgeClosed.get(contactor.id);
      if (!already && reach.has(cellKey(contactor.x, contactor.y))) {
        bridgeClosed.set(contactor.id, true);
        closedAny = true;
        responses.push({ id: contactor.id, name: contactor.name, wave });
      }
    }
    if (!closedAny) break;
    if (wave > maxWaves) {
      throw new Error('contactor response did not converge');
    }
  }

  const poweredIds = new Set();
  for (const def of level.devices) {
    if (reach.has(cellKey(def.x, def.y))) poweredIds.add(def.id);
  }

  return { reach, poweredIds, closures: bridgeClosed, responses };
}

function commandSummary(cmd, level) {
  const team = level.teams.find((t) => t.id === cmd.team);
  const teamName = team?.name ?? cmd.team;
  switch (cmd.t) {
    case 'move':
      return `${teamName} 向${DIRS[cmd.dir]?.label ?? cmd.dir}移动一格`;
    case 'cable': {
      const verb = cmd.op === 'lay' ? '敷设' : '拆除';
      return `${teamName} ${verb}电缆（${cmd.a.x},${cmd.a.y}）—（${cmd.b.x},${cmd.b.y}）`;
    }
    case 'switch': {
      const def = findDeviceDef(level, cmd.id);
      return `${teamName} 操作刀闸「${def?.name ?? cmd.id}」`;
    }
    case 'load': {
      const def = findDeviceDef(level, cmd.id);
      return `${teamName} 操作负载「${def?.name ?? cmd.id}」`;
    }
    default:
      return String(cmd.t);
  }
}

// 应用已通过校验的指令并结算一个回合。调用方负责先 validateCommand；
// 本函数内部再校验一次，保证直接调用也不会产生非法状态。
export function applyCommand(state, level, cmd) {
  const check = validateCommand(state, level, cmd);
  if (!check.ok) return { ok: false, error: check };

  const team = findTeam(state, cmd.team);
  const lines = [];

  switch (cmd.t) {
    case 'move': {
      const dir = DIRS[cmd.dir];
      team.x += dir.dx;
      team.y += dir.dy;
      lines.push(`${team.name} 向${dir.label}移动到（${team.x},${team.y}）。`);
      break;
    }
    case 'cable': {
      const key = edgeKey(cmd.a, cmd.b);
      if (cmd.op === 'lay') {
        state.cables.add(key);
        lines.push(`${team.name} 在（${cmd.a.x},${cmd.a.y}）—（${cmd.b.x},${cmd.b.y}）敷设了一段临时电缆。`);
      } else {
        state.cables.delete(key);
        lines.push(`${team.name} 拆除了（${cmd.a.x},${cmd.a.y}）—（${cmd.b.x},${cmd.b.y}）之间的电缆。`);
      }
      break;
    }
    case 'switch': {
      const rt = state.devices[cmd.id];
      const def = findDeviceDef(level, cmd.id);
      rt.closed = !rt.closed;
      lines.push(`${team.name} ${rt.closed ? '合上' : '拉开'}了手动刀闸「${def.name}」。`);
      break;
    }
    case 'load': {
      const rt = state.devices[cmd.id];
      const def = findDeviceDef(level, cmd.id);
      rt.enabled = !rt.enabled;
      lines.push(`${team.name} ${rt.enabled ? '重新投入' : '临时断开'}了非必要负载「${def.name}」。`);
      break;
    }
  }

  const report = resolveTurn(state, level, cmd, lines);
  return { ok: true, report };
}

// 回合结算管线（顺序见文件头注释）。
export function resolveTurn(state, level, cmd = null, actionLines = []) {
  state.turn += 1;
  const lines = [...actionLines];

  // a. 网络求解与依赖设备响应
  const net = solveNetwork(state, level);
  for (const def of level.devices) {
    const rt = state.devices[def.id];
    rt.powered = net.poweredIds.has(def.id);
    if (def.kind === 'contactor') rt.closed = net.closures.get(def.id) === true;
  }
  for (const response of net.responses) {
    lines.push(`第 ${response.wave} 响应波：接触器「${response.name}」线圈得电，主触点闭合。`);
  }

  const poweredNames = level.devices
    .filter((d) => net.poweredIds.has(d.id) && d.kind !== 'source')
    .map((d) => d.name);
  if (poweredNames.length > 0) {
    lines.push(`线网已与通电电源连通，带电设备：${poweredNames.join('、')}。`);
  } else {
    lines.push('当前线网没有任何设备与通电电源连通（孤立线路/环路不带电）。');
  }

  // b. 检查点供电确认（通电且未被断开才累计；断电立即清零，规则简单一致）
  const checkpoints = level.devices.filter(
    (d) => d.kind === 'load' && d.loadType === 'checkpoint',
  );
  const cpUpdates = [];
  for (const cp of checkpoints) {
    const rt = state.devices[cp.id];
    const need = cp.need ?? 1;
    if (rt.powered && rt.enabled !== false) {
      rt.progress = Math.min(need, rt.progress + 1);
    } else {
      rt.progress = 0;
    }
    cpUpdates.push({
      id: cp.id,
      name: cp.name,
      progress: rt.progress,
      need,
      powered: rt.powered,
    });
    if (rt.progress >= need) {
      lines.push(`检查点「${cp.name}」供电确认完成（${rt.progress}/${need}）。`);
    } else if (rt.powered) {
      lines.push(`检查点「${cp.name}」供电确认 ${rt.progress}/${need}。`);
    } else {
      lines.push(`检查点「${cp.name}」未通电，确认进度清零（0/${need}）。`);
    }
  }

  // c. 胜负判定（先于电池扣减：完成最后一个检查点的回合即胜利，
  //    即使同一回合的耗电恰好把电池用到 0，也视为抢修成功）
  const allComplete = checkpoints.length > 0
    && checkpoints.every((cp) => state.devices[cp.id].progress >= (cp.need ?? 1));
  if (allComplete && state.status === 'playing') {
    state.status = 'won';
    lines.push('全部检查点已获得稳定临时供电，演练成功！');
  }

  // d. 电池与负载按回合结算
  const energyBefore = state.battery.energy;
  const drawItems = [{ id: '__idle__', name: '电源车待机损耗', demand: state.battery.idleDraw }];
  let draw = state.battery.idleDraw;
  for (const def of level.devices) {
    const rt = state.devices[def.id];
    if (!rt.powered) continue;
    if (def.kind === 'load' && rt.enabled !== false) {
      const demand = def.demand ?? 1;
      draw += demand;
      drawItems.push({ id: def.id, name: def.name, demand });
    } else if (def.kind === 'contactor') {
      const demand = def.coilDemand ?? 1;
      draw += demand;
      drawItems.push({ id: def.id, name: `${def.name} 线圈`, demand });
    }
  }
  state.battery.energy = Math.max(0, energyBefore - draw);
  lines.push(
    `本回合耗电 ${draw}（${drawItems.map((i) => `${i.name} ${i.demand}`).join(' + ')}），`
    + `电池剩余 ${state.battery.energy}/${state.battery.capacity}。`,
  );

  if (state.status === 'playing' && state.battery.energy <= 0) {
    state.status = 'lost';
    state.reason = 'battery-depleted';
    lines.push('电池电量耗尽，临时供电中断，演练失败。可撤销上一步或重新开始。');
  }

  const report = {
    turn: state.turn,
    command: cmd ? commandSummary(cmd, level) : null,
    lines,
    responses: net.responses.map((r) => ({ ...r })),
    poweredIds: [...net.poweredIds].sort(),
    poweredCells: [...net.reach].sort(),
    draw,
    drawItems,
    energyBefore,
    energyAfter: state.battery.energy,
    checkpoints: cpUpdates,
    status: state.status,
    reason: state.reason,
  };
  state.lastReport = report;
  state.log.push({ turn: state.turn, lines, report });
  return report;
}

// 关卡定义自检：地图、坐标、设备、小队出生点是否合法。
export function validateLevelDefinition(level) {
  const problems = [];
  if (!level || typeof level !== 'object') return ['关卡定义为空'];
  if (!level.id) problems.push('缺少 id');
  if (!Number.isInteger(level.cols) || !Number.isInteger(level.rows)) {
    problems.push('cols/rows 必须是整数');
    return problems;
  }
  if (!Array.isArray(level.map) || level.map.length !== level.rows) {
    problems.push(`map 行数应为 ${level.rows}`);
  }
  const validChars = new Set(['.', 'R', 'S', 'W', '#', 'B']);
  level.map?.forEach((row, y) => {
    if (typeof row !== 'string' || row.length !== level.cols) {
      problems.push(`第 ${y} 行长度应为 ${level.cols}`);
      return;
    }
    for (let x = 0; x < row.length; x += 1) {
      if (!validChars.has(row[x])) problems.push(`地图 (${x},${y}) 含未知字符「${row[x]}」`);
    }
  });
  const seenCells = new Set();
  for (const d of level.devices ?? []) {
    if (!d.id || !d.kind) problems.push(`设备缺少 id/kind：${JSON.stringify(d)}`);
    if (!inBounds(level, d.x, d.y)) problems.push(`设备 ${d.id} 坐标越界 (${d.x},${d.y})`);
    const key = cellKey(d.x, d.y);
    if (seenCells.has(key)) problems.push(`多个设备占用同一格 (${d.x},${d.y})`);
    seenCells.add(key);
    const terrain = terrainKeyAt(level, d.x, d.y);
    if (terrain && !TERRAIN[terrain].cableable) {
      problems.push(`设备 ${d.id} 放在电缆不可通行的「${TERRAIN[terrain].name}」格`);
    }
  }
  for (const team of level.teams ?? []) {
    if (!team.id || !team.name) problems.push('小队缺少 id/name');
    if (!inBounds(level, team.x, team.y)) problems.push(`小队 ${team.id} 出生点越界`);
    const terrain = terrainKeyAt(level, team.x, team.y);
    if (terrain && !TERRAIN[terrain].walkable) {
      problems.push(`小队 ${team.id} 出生在不可通行的「${TERRAIN[terrain].name}」格`);
    }
  }
  for (const [a, b] of level.cables ?? []) {
    if (!inBounds(level, a.x, a.y) || !inBounds(level, b.x, b.y)) {
      problems.push(`初始电缆端点越界：${JSON.stringify([a, b])}`);
    } else if (!isAdjacent(a, b)) {
      problems.push(`初始电缆不相邻：${JSON.stringify([a, b])}`);
    }
  }
  if (!level.battery || !Number.isInteger(level.battery.capacity) || level.battery.capacity <= 0) {
    problems.push('battery.capacity 必须是正整数');
  }
  const cpCount = (level.devices ?? []).filter(
    (d) => d.kind === 'load' && d.loadType === 'checkpoint',
  ).length;
  if (cpCount === 0) problems.push('关卡至少需要一个检查点');
  return problems;
}
