export const DIRS = { N: [0, -1], E: [1, 0], S: [0, 1], W: [-1, 0] };
export const DEFAULT_PRIORITY = ['S', 'E', 'W', 'N'];

export function keyOf(x, y) {
  return `${x},${y}`;
}

export function indexLevel(level) {
  const byKey = new Map();
  for (const cell of level.cells) byKey.set(keyOf(cell.x, cell.y), cell);
  return byKey;
}

export function createState(level) {
  const gates = {};
  for (const cell of level.cells) {
    if (cell.type === 'gate') gates[cell.id] = Boolean(cell.open);
  }
  return {
    turn: 0,
    status: 'playing', // 'playing' | 'won' | 'lost'
    failReason: null,
    water: {}, // key -> 管网中滞留的水量
    received: {}, // 苗床 id -> 累计受水
    wasted: 0, // 排走 + 无处可去的溢流
    emitted: 0, // 水源累计出水（水量账：emitted = 存水 + 已浇 + 浪费）
    gates,
    lastEvents: [], // 上一回合的结算事件，供画面与账本对照
  };
}

// 一个格的出水口：只流向不高于自己的相邻格；单向槽只沿箭头方向；
// 目标是闸门时受闸门通行限制（关闭 = 0，开启 = throughput）。
function outletsOf(level, byKey, state, cell) {
  const dirs = cell.type === 'oneway'
    ? [cell.dir]
    : (level.priorities?.[keyOf(cell.x, cell.y)] ?? DEFAULT_PRIORITY);
  const outlets = [];
  for (const dir of dirs) {
    const delta = DIRS[dir];
    if (!delta) continue;
    const target = byKey.get(keyOf(cell.x + delta[0], cell.y + delta[1]));
    if (!target) continue;
    if (target.z > cell.z) continue;
    if (target.type === 'source') continue;
    let max = Infinity;
    if (target.type === 'gate') max = state.gates[target.id] ? target.throughput : 0;
    outlets.push({ dir, key: keyOf(target.x, target.y), cell: target, max });
  }
  return outlets;
}

// 每回合结算一次。核心不变量：
// - 每个格每回合只结算一次（按高度从高到低），同高度迟到的水留到下回合，
//   因此绕环不会空转、水不会凭空增加；
// - 多个支路抢水时按关卡 priorities 指定的顺序分配，先者优先拿满；
// - 水只会因苗床吸收、排水口、无处溢流而离开管网，水量账守恒。
export function settleTurn(level, state) {
  if (state.status !== 'playing') return state;
  const byKey = indexLevel(level);
  const arrived = {};
  const events = [];
  const addArrived = (key, amount) => {
    arrived[key] = (arrived[key] ?? 0) + amount;
  };

  for (const cell of level.cells) {
    if (cell.type === 'source') {
      addArrived(keyOf(cell.x, cell.y), cell.rate);
      state.emitted += cell.rate;
    }
  }

  const order = [...level.cells].sort((a, b) => b.z - a.z || a.y - b.y || a.x - b.x);
  const nextWater = {};

  for (const cell of order) {
    const key = keyOf(cell.x, cell.y);
    const avail = (state.water[key] ?? 0) + (arrived[key] ?? 0);
    arrived[key] = 0;
    if (avail <= 0) {
      nextWater[key] = 0;
      continue;
    }
    const outlets = outletsOf(level, byKey, state, cell);
    const push = (outlet, amount, overflow = false) => {
      addArrived(outlet.key, amount);
      events.push({ type: 'flow', from: key, to: outlet.key, amount, overflow });
    };
    switch (cell.type) {
      case 'bed': {
        state.received[cell.id] = (state.received[cell.id] ?? 0) + avail;
        events.push({ type: 'absorb', bed: cell.id, at: key, amount: avail, total: state.received[cell.id] });
        nextWater[key] = 0;
        break;
      }
      case 'drain': {
        state.wasted += avail;
        events.push({ type: 'drain', at: key, amount: avail });
        nextWater[key] = 0;
        break;
      }
      case 'tank': {
        let stored = Math.min(avail, cell.capacity);
        let excess = avail - stored;
        // 蓄在水槽里的水只能经相邻的开着的闸门计量放出
        for (const outlet of outlets) {
          if (stored <= 0) break;
          if (outlet.cell.type !== 'gate' || !state.gates[outlet.cell.id]) continue;
          const amount = Math.min(stored, outlet.cell.throughput);
          if (amount <= 0) continue;
          push(outlet, amount);
          stored -= amount;
        }
        // 超出容量的溢流绕开闸门，从非闸门出口漫出（必须让玩家看见）
        for (const outlet of outlets) {
          if (excess <= 0) break;
          if (outlet.cell.type === 'gate') continue;
          push(outlet, excess, true);
          excess = 0;
        }
        if (excess > 0) {
          state.wasted += excess;
          events.push({ type: 'spill', at: key, amount: excess });
        }
        nextWater[key] = stored;
        break;
      }
      case 'gate': {
        if (!state.gates[cell.id]) {
          nextWater[key] = avail; // 关着的闸门挡住水
          break;
        }
        let remaining = avail;
        let budget = cell.throughput; // 闸门本身的通行上限
        for (const outlet of outlets) {
          if (remaining <= 0 || budget <= 0) break;
          const amount = Math.min(remaining, outlet.max, budget);
          if (amount <= 0) continue;
          push(outlet, amount);
          remaining -= amount;
          budget -= amount;
        }
        nextWater[key] = remaining;
        break;
      }
      default: { // source / channel / oneway：不蓄水，按优先级分流
        let remaining = avail;
        for (const outlet of outlets) {
          if (remaining <= 0) break;
          const amount = Math.min(remaining, outlet.max);
          if (amount <= 0) continue;
          push(outlet, amount);
          remaining -= amount;
        }
        nextWater[key] = remaining; // 分不走的水留在原地，下回合继续
      }
    }
  }

  // 同高度环路上迟到的水：汇入已结算的格，留到下回合，绝不本回合二次流动
  for (const cell of level.cells) {
    const key = keyOf(cell.x, cell.y);
    const late = arrived[key] ?? 0;
    if (late <= 0) continue;
    if (cell.type === 'bed') {
      state.received[cell.id] = (state.received[cell.id] ?? 0) + late;
      events.push({ type: 'absorb', bed: cell.id, at: key, amount: late, total: state.received[cell.id], late: true });
    } else if (cell.type === 'drain') {
      state.wasted += late;
      events.push({ type: 'drain', at: key, amount: late, late: true });
    } else {
      nextWater[key] = (nextWater[key] ?? 0) + late;
    }
  }

  state.water = nextWater;
  state.turn += 1;
  state.lastEvents = events;
  return updateStatus(level, state);
}

export function updateStatus(level, state) {
  const beds = level.cells.filter((c) => c.type === 'bed');
  for (const bed of beds) {
    const got = state.received[bed.id] ?? 0;
    if (got > bed.demand + (bed.tolerance ?? 0)) {
      state.status = 'lost';
      state.failReason = `苗床 ${bed.id} 水量过多（${got}/${bed.demand}），涝死了`;
      return state;
    }
  }
  if (state.wasted > level.wasteBudget) {
    state.status = 'lost';
    state.failReason = `浪费水量超限（${state.wasted}/${level.wasteBudget}）`;
    return state;
  }
  if (beds.length > 0 && beds.every((bed) => (state.received[bed.id] ?? 0) >= bed.demand)) {
    state.status = 'won';
    return state;
  }
  if (state.turn >= level.turnLimit) {
    state.status = 'lost';
    state.failReason = '回合用尽，供给不足';
    return state;
  }
  return state;
}
