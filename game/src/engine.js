// 纯逻辑回合引擎：不依赖 DOM、Canvas 或定时器。
// 所有判定都在同一回合内一次性计算，输出结构化结果，供 UI、回放与测试共用。

import { activeForward, buildGraph, findSignal, signalGoverns } from './graph.js';

export function createInitialState(level) {
  const graph = buildGraph(level);
  const switchPositions = new Map();
  for (const sw of graph.switches.values()) switchPositions.set(sw.id, sw.position);
  const signalStates = new Map();
  for (const signal of graph.signals.values()) signalStates.set(signal.id, signal.state);

  const stationNodes = new Map();
  for (const node of graph.nodes.values()) {
    if (node.station) stationNodes.set(node.station, node.id);
  }

  const vehicles = [];
  const occupied = new Map();
  for (const vehicleDef of level.vehicles ?? []) {
    if (!vehicleDef || typeof vehicleDef.id !== 'string') throw new Error('关卡数据无效: 车辆必须有字符串 id');
    const cells = [...vehicleDef.cells];
    if (cells.length === 0) throw new Error(`关卡数据无效: 车辆 ${vehicleDef.id} 至少占用一个格子`);
    if (new Set(cells).size !== cells.length) throw new Error(`关卡数据无效: 车辆 ${vehicleDef.id} 的占用格重复`);
    for (let i = 0; i < cells.length; i += 1) {
      if (!graph.nodes.has(cells[i])) throw new Error(`关卡数据无效: 车辆 ${vehicleDef.id} 引用了不存在的节点 ${cells[i]}`);
      if (i > 0 && !graph.adjacency.get(cells[i - 1]).includes(cells[i])) {
        throw new Error(`关卡数据无效: 车辆 ${vehicleDef.id} 的占用格 ${cells[i - 1]} -> ${cells[i]} 之间没有轨条`);
      }
      if (occupied.has(cells[i])) throw new Error(`关卡数据无效: 节点 ${cells[i]} 被多台车同时占用`);
      occupied.set(cells[i], vehicleDef.id);
    }
    let from = vehicleDef.from ?? null;
    if (from !== null && !graph.nodes.has(from)) throw new Error(`关卡数据无效: 车辆 ${vehicleDef.id} 的 from 节点不存在`);
    if (cells.length === 1 && from === null && graph.adjacency.get(cells[0]).length > 1) {
      throw new Error(`关卡数据无效: 单格车辆 ${vehicleDef.id} 必须用 from 声明车尾方向`);
    }
    const stations = [...(vehicleDef.stations ?? [])];
    if (stations.length === 0) throw new Error(`关卡数据无效: 车辆 ${vehicleDef.id} 至少需要一个巡检站点`);
    for (const station of stations) {
      if (!stationNodes.has(station)) throw new Error(`关卡数据无效: 车辆 ${vehicleDef.id} 的站点 ${station} 不在轨道图中`);
    }
    vehicles.push({
      id: vehicleDef.id,
      color: vehicleDef.color ?? '#e8a33d',
      cells,
      from,
      stations,
      nextIndex: 0,
      finished: false,
    });
  }
  if (vehicles.length === 0) throw new Error('关卡数据无效: 至少需要一台检测车');

  return { graph, turn: 0, switchPositions, signalStates, vehicles };
}

export function cloneState(state) {
  return structuredClone(state);
}

function vehicleBehind(vehicle) {
  return vehicle.cells.length > 1 ? vehicle.cells[1] : vehicle.from;
}

function occupancyOf(vehicles) {
  const occupancy = new Map();
  for (const vehicle of vehicles) {
    for (const nodeId of vehicle.cells) occupancy.set(nodeId, vehicle.id);
  }
  return occupancy;
}

// 第一阶段：只看轨道与信号的几何意图，完全不考虑其他车辆。
function geometricIntents(state) {
  const { graph, switchPositions, signalStates, vehicles } = state;
  return vehicles.map((vehicle) => {
    const head = vehicle.cells[0];
    if (vehicle.finished) {
      return { vehicleId: vehicle.id, target: null, wait: { reason: 'finished' } };
    }
    const next = activeForward(graph, head, vehicleBehind(vehicle), switchPositions);
    if (next === null) {
      return { vehicleId: vehicle.id, target: null, wait: { reason: 'dead-end', detail: '前方没有接通的轨条' } };
    }
    const signal = findSignal(graph, head, next);
    if (signal && signalGoverns(signal, head, next) && signalStates.get(signal.id) === 'red') {
      return {
        vehicleId: vehicle.id,
        target: null,
        wait: { reason: 'signal', detail: `信号机 ${signal.id} 红灯`, signalId: signal.id },
      };
    }
    return { vehicleId: vehicle.id, target: next, wait: null };
  });
}

function postMoveCells(vehicle, target) {
  if (target === null) return vehicle.cells;
  // 单格车移动后原格完全腾空；多节车保留车头之后的车身（车尾仍占路）。
  if (vehicle.cells.length === 1) return [target];
  return [target, ...vehicle.cells.slice(0, -1)];
}

// 第二阶段：所有车辆联立求解。只做"剔除"直到稳定，保证结果与遍历顺序无关、确定可复现。
// 覆盖：撞静止车辆、钻入移动后仍被车尾占据的格子、抢同一格、对向换格。
export function planTurn(state) {
  const intents = geometricIntents(state);
  const byId = new Map(state.vehicles.map((vehicle) => [vehicle.id, vehicle]));
  const intentById = new Map(intents.map((intent) => [intent.vehicleId, intent]));
  const movers = new Set(intents.filter((intent) => intent.target !== null).map((intent) => intent.vehicleId));
  const blocks = new Map();

  const mark = (vehicleId, reason, detail, extra = {}) => {
    if (!blocks.has(vehicleId)) blocks.set(vehicleId, { reason, detail, ...extra });
  };

  // 定点迭代分两层，每层各自收缩到稳定，层间互不串扰，保证同轮判定视角一致。

  // 第一层：联立占用。静止车辆全身、移动车辆移动后的车尾都是障碍；
  // 对方本回合会腾空的车头格不算（对向换格交给第二层）。
  let changed = true;
  while (changed) {
    changed = false;
    for (const id of [...movers]) {
      const target = intentById.get(id).target;
      for (const other of state.vehicles) {
        if (other.id === id) continue;
        const otherMoves = movers.has(other.id);
        const otherBody = otherMoves
          ? postMoveCells(other, intentById.get(other.id).target)
          : other.cells;
        if (!otherBody.includes(target)) continue;
        // 对方移动后腾空的格子不算障碍：单格车全身腾空；多节车仅车头格腾空
        //（对向换格属于这一类），其车尾仍占路，照常拦截。
        if (otherMoves && (other.cells.length === 1 || other.cells[0] === target)) continue;
        const reason = otherMoves ? 'tail-occupied' : 'occupied';
        mark(id, reason, `节点 ${target} 被 ${other.id}${reason === 'tail-occupied' ? ' 的车尾' : ''}占用`, { blocker: other.id, node: target });
        movers.delete(id);
        changed = true;
        break;
      }
    }
  }

  // 第二层：纯冲突（抢同一格、对向换格）。
  // 必须在剔除前的完整移动集合快照上一次性裁定，所有冲突成员整体拦下，
  // 否则先剔除一方会让另一方"看不见"冲突而被错误放行。
  const conflictIds = new Set();
  const targetOwners = new Map();
  for (const id of movers) {
    const target = intentById.get(id).target;
    const list = targetOwners.get(target) ?? [];
    list.push(id);
    targetOwners.set(target, list);
  }
  for (const id of [...movers]) {
    const intent = intentById.get(id);
    const crowd = targetOwners.get(intent.target);
    if (crowd.length > 1) {
      mark(id, 'same-target', `与 ${crowd.filter((other) => other !== id).join('、')} 争抢节点 ${intent.target}`, { node: intent.target, conflicts: [...crowd] });
      for (const member of crowd) conflictIds.add(member);
    }
    const oncoming = [...movers].find((other) => other !== id
      && intentById.get(other).target === byId.get(id).cells[0]
      && intent.target === byId.get(other).cells[0]);
    if (oncoming) {
      mark(id, 'head-on', `与 ${oncoming} 对向换格`, { conflicts: [id, oncoming] });
      conflictIds.add(id);
      conflictIds.add(oncoming);
    }
  }
  for (const id of conflictIds) movers.delete(id);

  const moves = [];
  const waits = [];
  for (const intent of intents) {
    const block = blocks.get(intent.vehicleId);
    if (intent.target !== null && !block) {
      moves.push({ vehicleId: intent.vehicleId, from: byId.get(intent.vehicleId).cells[0], to: intent.target });
    } else if (block) {
      waits.push({ vehicleId: intent.vehicleId, ...block });
    } else if (intent.wait && intent.wait.reason !== 'finished') {
      waits.push({ vehicleId: intent.vehicleId, ...intent.wait });
    }
  }

  return {
    turn: state.turn,
    moves,
    waits,
    preview: new Map(moves.map((move) => [move.vehicleId, [move.to, ...byId.get(move.vehicleId).cells.slice(0, -1)]])),
  };
}

// 按已批准的计划同时推进所有车辆，并在移动后结算顺序站点。
export function commitTurn(state, plan) {
  if (plan.turn !== state.turn) throw new Error('计划与当前回合不一致，不能提交');
  const next = cloneState(state);
  const approvedById = new Map(plan.moves.map((move) => [move.vehicleId, move]));
  const events = [];
  for (const vehicle of next.vehicles) {
    const move = approvedById.get(vehicle.id);
    if (!move) continue;
    const oldHead = vehicle.cells[0];
    if (vehicle.cells.length === 1) vehicle.from = oldHead;
    vehicle.cells = [move.to, ...vehicle.cells.slice(0, -1)];
    events.push({ type: 'move', vehicleId: vehicle.id, from: oldHead, to: move.to });
  }
  for (const wait of plan.waits) events.push({ type: 'wait', vehicleId: wait.vehicleId, reason: wait.reason, detail: wait.detail });
  for (const vehicle of next.vehicles) {
    if (vehicle.finished || vehicle.nextIndex >= vehicle.stations.length) continue;
    const node = next.graph.nodes.get(vehicle.cells[0]);
    const wanted = vehicle.stations[vehicle.nextIndex];
    if (node.station === wanted) {
      vehicle.nextIndex += 1;
      events.push({ type: 'inspection', vehicleId: vehicle.id, station: wanted });
      if (vehicle.nextIndex >= vehicle.stations.length) {
        vehicle.finished = true;
        events.push({ type: 'finished', vehicleId: vehicle.id });
      }
    }
  }
  next.turn += 1;
  return { state: next, events };
}

export function isWon(state) {
  return state.vehicles.every((vehicle) => vehicle.finished);
}

// 沿当前岔道位做有向可达搜索：从车头出发、只沿前进方向、只走接通的轨条。
// 信号机不在此层拦截——红灯是玩家可解除的控制态，阻断会在等待分类里单独体现。
function reachableAhead(graph, vehicle, switchPositions) {
  const start = vehicle.cells[0];
  const seen = new Set([start]);
  const queue = [[start, vehicleBehind(vehicle)]];
  while (queue.length) {
    const [node, from] = queue.shift();
    const forward = activeForward(graph, node, from, switchPositions);
    if (forward !== null && !seen.has(forward)) {
      seen.add(forward);
      queue.push([forward, node]);
    }
  }
  return seen;
}

// 区分“可继续等待”（玩家改信号/扳岔道即可解）与“堵死”（等任何时长都不会好转）。
// 可选传入 planTurn 的结果，把对向换格、抢同格这类联锁冲突也纳入等待图。
export function analyze(state, plan = null) {
  const { graph, switchPositions, signalStates, vehicles } = state;
  const occupancy = occupancyOf(vehicles);
  const result = new Map();

  for (const vehicle of vehicles) {
    if (vehicle.finished) {
      result.set(vehicle.id, { vehicleId: vehicle.id, kind: 'ready', reason: 'finished', detail: '清单已完成' });
      continue;
    }
    const targetNode = (() => {
      const wanted = vehicle.stations[vehicle.nextIndex];
      for (const node of graph.nodes.values()) if (node.station === wanted) return node.id;
      return null;
    })();
    const head = vehicle.cells[0];
    const next = activeForward(graph, head, vehicleBehind(vehicle), switchPositions);

    // 红灯是玩家可立即解除的控制态，优先归类为可继续等待，不落到不可达/堵死。
    const entry = { vehicleId: vehicle.id, kind: 'waiting', reason: null, detail: null, blockers: [], controlEscape: null };
    if (next !== null) {
      const signal = findSignal(graph, head, next);
      if (signal && signalGoverns(signal, head, next) && signalStates.get(signal.id) === 'red') {
        entry.reason = 'signal';
        entry.detail = `等待信号机 ${signal.id} 开放`;
        entry.controlEscape = { type: 'signal', id: signal.id };
        result.set(vehicle.id, entry);
        continue;
      }
    }

    const reachable = reachableAhead(graph, vehicle, switchPositions);
    if (!reachable.has(targetNode)) {
      result.set(vehicle.id, { vehicleId: vehicle.id, kind: 'deadlocked', reason: 'unreachable', detail: `当前岔道位无法到达下一站点 ${vehicle.stations[vehicle.nextIndex]}` });
      continue;
    }

    if (next === null) {
      entry.kind = 'deadlocked';
      entry.reason = 'dead-end';
      entry.detail = '前方没有接通的轨条，且可达范围不含目标站';
    } else if (occupancy.has(next)) {
      const blocker = occupancy.get(next);
      entry.reason = 'occupied';
      entry.detail = `等待前车 ${blocker} 离开节点 ${next}`;
      entry.blockers.push(blocker);
    } else {
      entry.kind = 'ready';
      entry.reason = 'clear';
      entry.detail = '下一回合可前进';
    }
    result.set(vehicle.id, entry);
  }

  // 计划中的跨车冲突形成额外的等待边。
  if (plan) {
    for (const wait of plan.waits) {
      const entry = result.get(wait.vehicleId);
      if (!entry || entry.kind === 'deadlocked') continue;
      if (wait.reason === 'head-on' || wait.reason === 'same-target') {
        entry.kind = 'waiting';
        entry.reason = wait.reason;
        entry.detail = wait.detail;
        for (const other of wait.conflicts ?? []) {
          if (other !== wait.vehicleId && !entry.blockers.includes(other)) entry.blockers.push(other);
        }
      }
    }
  }

  // 等待图上的环 = 循环等待堵死；堵死会沿等待边向下游传播。
  // 有控制出口（红灯/可扳岔道）的车辆自己不堵死，且能"吸收"传播，但不打断纯环判定。
  const deadlocked = new Set();
  for (const [id, entry] of result) {
    if (entry.kind === 'deadlocked') deadlocked.add(id);
  }

  // 1) 在全部等待边上找环（忽略控制出口，控制出口只决定该车辆是否被算作环上成员）。
  //    判定法：从每个节点的每条出边出发，沿等待图能否走回该节点。
  const inCycle = new Set();
  const reaches = (fromId, targetId) => {
    const stack = [...(result.get(fromId)?.blockers ?? [])];
    const seen = new Set();
    while (stack.length) {
      const current = stack.pop();
      if (current === targetId) return true;
      if (seen.has(current)) continue;
      seen.add(current);
      for (const nextId of result.get(current)?.blockers ?? []) stack.push(nextId);
    }
    return false;
  };
  for (const vehicle of vehicles) {
    const entry = result.get(vehicle.id);
    if (!entry.blockers) continue;
    if (entry.blockers.some((blocker) => reaches(blocker, vehicle.id))) inCycle.add(vehicle.id);
  }
  for (const id of inCycle) {
    const entry = result.get(id);
    if (entry.kind === 'waiting' && !entry.controlEscape) deadlocked.add(id);
  }

  // 2) 传播：所有等待对象都已堵死的车辆同样堵死；等待链可被 ready 车辆或控制出口吸收。
  let changed = true;
  while (changed) {
    changed = false;
    for (const [id, entry] of result) {
      if (deadlocked.has(id) || entry.kind !== 'waiting' || entry.controlEscape || entry.blockers.length === 0) continue;
      const absorbed = entry.blockers.some((blocker) => {
        const other = result.get(blocker);
        return !other || other.kind === 'ready' || other.controlEscape || other.kind === 'finished';
      });
      if (absorbed) continue;
      if (entry.blockers.every((blocker) => deadlocked.has(blocker))) {
        deadlocked.add(id);
        changed = true;
      }
    }
  }
  for (const id of deadlocked) {
    const entry = result.get(id);
    if (entry.kind !== 'deadlocked') {
      entry.kind = 'deadlocked';
      entry.reason = inCycle.has(id) ? 'circular-wait' : entry.reason;
      entry.detail = entry.detail || '等待关系构成循环或被终态车辆堵死';
    }
  }
  return [...result.values()];
}

// ---- 玩家控制动作：扳岔道、切信号。非法动作返回 { ok:false, reason }，不抛异常。 ----

export function setSwitch(state, switchId, position) {
  const sw = state.graph.switches.get(switchId);
  if (!sw) return { ok: false, reason: 'switch-not-found', detail: `岔道 ${switchId} 不存在` };
  if (!sw.branches.includes(position)) {
    return { ok: false, reason: 'invalid-position', detail: `岔道 ${switchId} 没有分支 ${position}` };
  }
  if (state.switchPositions.get(switchId) === position) return { ok: true, state, noop: true };
  for (const vehicle of state.vehicles) {
    if (vehicle.cells.includes(switchId)) {
      return { ok: false, reason: 'switch-occupied', detail: `岔道 ${switchId} 正被车辆 ${vehicle.id} 占用，禁止扳动` };
    }
  }
  const next = cloneState(state);
  next.switchPositions.set(switchId, position);
  return { ok: true, state: next };
}

export function setSignal(state, signalId, desired) {
  const signal = state.graph.signals.get(signalId);
  if (!signal) return { ok: false, reason: 'signal-not-found', detail: `信号机 ${signalId} 不存在` };
  if (!['red', 'green'].includes(desired)) {
    return { ok: false, reason: 'invalid-state', detail: '信号机只能切为 red 或 green' };
  }
  if (state.signalStates.get(signalId) === desired) return { ok: true, state, noop: true };
  const next = cloneState(state);
  next.signalStates.set(signalId, desired);
  return { ok: true, state: next };
}
