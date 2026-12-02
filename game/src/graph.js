// 轨道图：节点 = 轨道格子（含车站、岔尖），边 = 相邻格子间的轨条。
// 岔道是一个有三条相邻轨条的节点，任意时刻只有两条处于接通状态。

function fail(message) {
  throw new Error(`关卡数据无效: ${message}`);
}

export function buildGraph(level) {
  if (!level || typeof level !== 'object') fail('关卡必须是对象');
  for (const key of ['id', 'nodes', 'edges']) {
    if (level[key] === undefined) fail(`缺少字段 ${key}`);
  }
  const nodes = new Map();
  for (const node of level.nodes) {
    if (!node || typeof node.id !== 'string') fail('节点必须有字符串 id');
    if (nodes.has(node.id)) fail(`节点 id 重复: ${node.id}`);
    nodes.set(node.id, {
      id: node.id,
      x: Number(node.x) || 0,
      y: Number(node.y) || 0,
      station: node.station ?? null,
    });
  }

  const adjacency = new Map();
  for (const id of nodes.keys()) adjacency.set(id, []);
  const edgeKeys = new Set();
  for (const edge of level.edges) {
    if (!edge || typeof edge.a !== 'string' || typeof edge.b !== 'string') {
      fail('边必须包含字符串字段 a 与 b');
    }
    if (!nodes.has(edge.a) || !nodes.has(edge.b)) fail(`边引用了不存在的节点: ${edge.a} <-> ${edge.b}`);
    if (edge.a === edge.b) fail(`边不能自连: ${edge.a}`);
    const key = edgeKey(edge.a, edge.b);
    if (edgeKeys.has(key)) fail(`重复的边: ${edge.a} <-> ${edge.b}`);
    edgeKeys.add(key);
    adjacency.get(edge.a).push(edge.b);
    adjacency.get(edge.b).push(edge.a);
  }

  const switches = new Map();
  for (const switchDef of level.switches ?? []) {
    if (!switchDef || typeof switchDef.id !== 'string') fail('岔道必须有字符串 id');
    if (!nodes.has(switchDef.id)) fail(`岔道引用了不存在的节点: ${switchDef.id}`);
    const neighbors = adjacency.get(switchDef.id);
    if (neighbors.length !== 3) fail(`岔道 ${switchDef.id} 必须恰好连接三条轨条，实际为 ${neighbors.length}`);
    if (switches.has(switchDef.id)) fail(`岔道 id 重复: ${switchDef.id}`);
    if (!neighbors.includes(switchDef.facing)) {
      fail(`岔道 ${switchDef.id} 的 facing 不在其相邻节点中`);
    }
    const branches = neighbors.filter((id) => id !== switchDef.facing);
    const initial = switchDef.initial ?? branches[0];
    if (!branches.includes(initial)) fail(`岔道 ${switchDef.id} 的初始位必须是两条分支之一`);
    switches.set(switchDef.id, {
      id: switchDef.id,
      facing: switchDef.facing,
      branches,
      position: initial,
    });
  }

  // 非岔道节点最多两条轨条，保证车辆的“前进方向”唯一。
  for (const [id, neighbors] of adjacency) {
    if (!switches.has(id) && neighbors.length > 2) {
      fail(`节点 ${id} 有 ${neighbors.length} 条轨条却未声明为岔道`);
    }
  }

  const signals = new Map();
  for (const signalDef of level.signals ?? []) {
    if (!signalDef || typeof signalDef.id !== 'string') fail('信号机必须有字符串 id');
    if (signals.has(signalDef.id)) fail(`信号机 id 重复: ${signalDef.id}`);
    if (!edgeKeys.has(edgeKey(signalDef.a, signalDef.b))) {
      fail(`信号机 ${signalDef.id} 必须架设在一条已存在的轨条上`);
    }
    signals.set(signalDef.id, {
      id: signalDef.id,
      a: signalDef.a,
      b: signalDef.b,
      // toward 声明信号机的防护方向：只约束驶向该节点的车辆；省略则双向约束。
      toward: signalDef.toward ?? null,
      state: signalDef.initial === 'red' ? 'red' : 'green',
    });
  }

  return { id: level.id, name: level.name ?? level.id, nodes, adjacency, switches, signals };
}

export function edgeKey(a, b) {
  return a < b ? `${a}|${b}` : `${b}|${a}`;
}

// 一条轨条当前是否被接通（任意一端是岔道且岔尖没有选它时即断开）。
export function edgeActive(graph, a, b, switchPositions) {
  for (const end of [a, b]) {
    const sw = graph.switches.get(end);
    if (sw && !selectedNeighbors(sw, switchPositions.get(sw.id)).includes(end === a ? b : a)) {
      return false;
    }
  }
  return true;
}

// 岔道当前接通的两个相邻节点（facing 侧 + 选中的分支侧）。
export function selectedNeighbors(sw, position) {
  return [sw.facing, position];
}

// 车辆头节点 head、前一节点 from 时，本回合允许驶入的下一节点；不能前进时返回 null。
export function activeForward(graph, head, from, switchPositions) {
  const sw = graph.switches.get(head);
  const candidates = sw
    ? selectedNeighbors(sw, switchPositions.get(sw.id))
    : graph.adjacency.get(head);
  for (const next of candidates) {
    if (next === from) continue;
    if (!edgeActive(graph, head, next, switchPositions)) continue;
    return next;
  }
  return null;
}

export function findSignal(graph, a, b) {
  const key = edgeKey(a, b);
  for (const signal of graph.signals.values()) {
    if (edgeKey(signal.a, signal.b) === key) return signal;
  }
  return null;
}

// 该信号机是否约束 head->next 这一步（考虑 toward 防护方向）。
export function signalGoverns(signal, head, next) {
  if (edgeKey(signal.a, signal.b) !== edgeKey(head, next)) return false;
  if (signal.toward === null) return true; // 双向信号
  return next === signal.toward;
}
