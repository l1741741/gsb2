import {
  applyEffects,
  canonicalKey,
  evaluateCondition,
  explainCondition,
  formatCondition,
  initialState,
  validateStructure,
  type ConditionExplanation,
  type ValidationIssue,
} from './conditions.js';
import type { Choice, DialogueGraph, Literal, State } from './types.js';

/** 积图中的一个具体配置：节点 id + 规范化状态键。 */
export type ConfigId = string;

export interface GraphConfig {
  id: ConfigId;
  nodeId: string;
  state: State;
}

/** 重放路径上的一步：做了哪个选择、条件是否成立、值如何变化。 */
export interface PathStep {
  fromNodeId: string;
  choiceId: string;
  choiceText: string;
  /** 选择上声明的条件；无条件为 undefined（恒可用）。 */
  conditionText?: string | undefined;
  /** 条件的逐步求值解释；无条件为 undefined。 */
  conditionExplanation?: ConditionExplanation | undefined;
  effects: Array<{ variable: string; from: Literal; to: Literal }>;
  toNodeId: string;
  stateBefore: State;
  stateAfter: State;
}

export interface ShortestPath {
  steps: PathStep[];
  /** 路径终点的节点 id（即问题所在节点）。 */
  endNodeId: string;
  /** 路径终点的状态键，用于区分同一句台词的不同状态。 */
  endStateKey: string;
  endState: State;
  /** 仅选择 id 序列，方便断言与同义输入比对。 */
  choiceIds: string[];
}

export interface BrokenLinkFinding {
  kind: 'broken-link';
  nodeId: string;
  choiceId: string;
  target: string;
  /** 能走到这条坏选择的最短路径；若该节点不可达则为 undefined。 */
  shortestPath?: ShortestPath;
}

export interface DeadEndFinding {
  kind: 'dead-end';
  nodeId: string;
  stateKey: string;
  state: State;
  /** 该节点声明了选择，但当前状态下全部被条件挡住。 */
  blockedChoices: Array<{ choiceId: string; conditionText: string }>;
  shortestPath: ShortestPath;
}

export interface UnreachableLineFinding {
  kind: 'unreachable-line';
  nodeId: string;
  line: string;
}

export interface TrapGroupFinding {
  kind: 'trap-group';
  /** 组内全部配置（节点+状态），按节点与状态键排序。 */
  members: Array<{ nodeId: string; stateKey: string; state: State }>;
  /** 进入该组的最短路径（取距起点最近的入口配置）。 */
  entryPath: ShortestPath;
  /** 组内部可用选择边数，用于解释为什么一直有得选却出不去。 */
  internalChoiceCount: number;
}

export interface LoopExitInfo {
  choiceId: string;
  fromNodeId: string;
  toNodeId: string;
  conditionText?: string | undefined;
  /** gated = 只有在环内被改变过状态后才打开；always = 进环即可离开。 */
  gate: 'always' | 'gated';
}

export interface RevisitLoopFinding {
  kind: 'revisit-loop';
  members: Array<{ nodeId: string; stateKey: string; state: State }>;
  entryPath: ShortestPath;
  exits: LoopExitInfo[];
  /** 组自身是否能走到正常结尾（含经由出口到达的结尾）。 */
  reachesTerminal: boolean;
}

export interface AnalysisReport {
  graphName: string;
  startNodeId: string;
  /** 理论状态组合数（各变量域大小之积）。 */
  stateSpaceSize: number;
  /** 实际从起点可达的配置数。 */
  reachableConfigCount: number;
  reachableNodeCount: number;
  totalNodeCount: number;
  terminalConfigCount: number;
  findings: {
    brokenLinks: BrokenLinkFinding[];
    deadEnds: DeadEndFinding[];
    unreachableLines: UnreachableLineFinding[];
    trapGroups: TrapGroupFinding[];
    revisitLoops: RevisitLoopFinding[];
  };
  /** 加载期硬性校验问题；非空时其余分析结果不可用（断链不在此列，属发现项）。 */
  validationIssues: ValidationIssue[];
}

interface ProductEdge {
  from: ConfigId;
  to: ConfigId;
  choice: Choice;
}

interface BuiltProduct {
  configs: Map<ConfigId, GraphConfig>;
  outgoing: Map<ConfigId, ProductEdge[]>;
  incoming: Map<ConfigId, ProductEdge[]>;
  parent: Map<ConfigId, { prev: ConfigId; edge: ProductEdge }>;
  distance: Map<ConfigId, number>;
  terminalConfigs: Set<ConfigId>;
  deadEnds: Map<ConfigId, DeadEndFinding>;
  /** 指向不存在节点的坏边，按 (配置, 选择) 记录。 */
  brokenEdges: Array<{ configId: ConfigId; choice: Choice }>;
  startId: ConfigId;
}

function configIdOf(nodeId: string, state: State): ConfigId {
  return `${nodeId}#${canonicalKey(state)}`;
}

function buildProductGraph(graph: DialogueGraph): BuiltProduct {
  const nodes = new Map(graph.nodes.map((node) => [node.id, node]));
  const startState = initialState(graph.variables);
  const startId = configIdOf(graph.start, startState);

  const configs = new Map<ConfigId, GraphConfig>();
  const outgoing = new Map<ConfigId, ProductEdge[]>();
  const incoming = new Map<ConfigId, ProductEdge[]>();
  const parent = new Map<ConfigId, { prev: ConfigId; edge: ProductEdge }>();
  const distance = new Map<ConfigId, number>([[startId, 0]]);
  const terminalConfigs = new Set<ConfigId>();
  const deadEnds = new Map<ConfigId, DeadEndFinding>();
  const brokenEdges: BuiltProduct['brokenEdges'] = [];
  const configsWithBrokenEdge = new Set<ConfigId>();

  const ensureConfig = (nodeId: string, state: State): { config: GraphConfig; fresh: boolean } => {
    const id = configIdOf(nodeId, state);
    const existing = configs.get(id);
    if (existing) return { config: existing, fresh: false };
    const config: GraphConfig = { id, nodeId, state };
    configs.set(id, config);
    outgoing.set(id, []);
    incoming.set(id, []);
    return { config, fresh: true };
  };

  ensureConfig(graph.start, startState);
  const queue: ConfigId[] = [startId];

  while (queue.length > 0) {
    const currentId = queue.shift()!;
    const current = configs.get(currentId)!;
    const node = nodes.get(current.nodeId)!;
    const choices = node.choices ?? [];
    const edges = outgoing.get(currentId)!;

    if (choices.length === 0) {
      terminalConfigs.add(currentId);
      continue;
    }

    const blocked: Array<{ choiceId: string; conditionText: string }> = [];
    for (const choice of choices) {
      if (choice.when && !evaluateCondition(choice.when, current.state)) {
        blocked.push({ choiceId: choice.id, conditionText: formatCondition(choice.when) });
        continue;
      }
      // 断链：记录为坏边并跳过，不阻断其余可达分析。
      if (!nodes.has(choice.next)) {
        brokenEdges.push({ configId: currentId, choice });
        configsWithBrokenEdge.add(currentId);
        continue;
      }
      const nextState = applyEffects(current.state, choice.effects);
      const { config: nextConfig, fresh } = ensureConfig(choice.next, nextState);
      const edge: ProductEdge = { from: currentId, to: nextConfig.id, choice };
      edges.push(edge);
      incoming.get(nextConfig.id)!.push(edge);
      if (fresh) {
        parent.set(nextConfig.id, { prev: currentId, edge });
        distance.set(nextConfig.id, (distance.get(currentId) ?? 0) + 1);
        queue.push(nextConfig.id);
      }
    }

    // 没有任何可用内部边；若还存在坏边则归为断链发现，否则是被条件全挡住的死路。
    if (edges.length === 0 && !configsWithBrokenEdge.has(currentId)) {
      deadEnds.set(currentId, {
        kind: 'dead-end',
        nodeId: current.nodeId,
        stateKey: canonicalKey(current.state),
        state: current.state,
        blockedChoices: blocked,
        shortestPath: { steps: [], endNodeId: '', endStateKey: '', endState: {}, choiceIds: [] },
      });
    }
  }

  return { configs, outgoing, incoming, parent, distance, terminalConfigs, deadEnds, brokenEdges, startId };
}

function reconstructPath(targetId: ConfigId, built: BuiltProduct): ShortestPath {
  const steps: PathStep[] = [];
  let cursor = targetId;
  const choiceIds: string[] = [];
  while (cursor !== built.startId) {
    const link = built.parent.get(cursor);
    if (!link) break;
    const { prev, edge } = link;
    const prevConfig = built.configs.get(prev)!;
    const afterConfig = built.configs.get(cursor)!;
    const changes: PathStep['effects'] = [];
    for (const name of Object.keys(afterConfig.state).sort()) {
      if (prevConfig.state[name] !== afterConfig.state[name]) {
        changes.push({ variable: name, from: prevConfig.state[name]!, to: afterConfig.state[name]! });
      }
    }
    steps.unshift({
      fromNodeId: prevConfig.nodeId,
      choiceId: edge.choice.id,
      choiceText: edge.choice.text,
      conditionText: edge.choice.when ? formatCondition(edge.choice.when) : undefined,
      conditionExplanation: edge.choice.when
        ? explainCondition(edge.choice.when, prevConfig.state)
        : undefined,
      effects: changes,
      toNodeId: afterConfig.nodeId,
      stateBefore: prevConfig.state,
      stateAfter: afterConfig.state,
    });
    choiceIds.unshift(edge.choice.id);
    cursor = prev;
  }
  const end = built.configs.get(targetId)!;
  return {
    steps,
    endNodeId: end.nodeId,
    endStateKey: canonicalKey(end.state),
    endState: end.state,
    choiceIds,
  };
}

interface TarjanState {
  index: Map<ConfigId, number>;
  low: Map<ConfigId, number>;
  onStack: Set<ConfigId>;
  stack: ConfigId[];
  counter: number;
}

/** 在可达积图上跑 Tarjan，返回所有大小 >1 或带自环的强连通分量（即所有可以打转的组）。 */
function findCyclicSccs(built: BuiltProduct): ConfigId[][] {
  const tarjan: TarjanState = {
    index: new Map(),
    low: new Map(),
    onStack: new Set(),
    stack: [],
    counter: 0,
  };
  const result: ConfigId[][] = [];

  const strongConnect = (v: ConfigId): void => {
    tarjan.index.set(v, tarjan.counter);
    tarjan.low.set(v, tarjan.counter);
    tarjan.counter += 1;
    tarjan.stack.push(v);
    tarjan.onStack.add(v);

    for (const edge of built.outgoing.get(v) ?? []) {
      const w = edge.to;
      if (!tarjan.index.has(w)) {
        strongConnect(w);
        tarjan.low.set(v, Math.min(tarjan.low.get(v)!, tarjan.low.get(w)!));
      } else if (tarjan.onStack.has(w)) {
        tarjan.low.set(v, Math.min(tarjan.low.get(v)!, tarjan.index.get(w)!));
      }
    }

    if (tarjan.low.get(v) === tarjan.index.get(v)) {
      const component: ConfigId[] = [];
      let w: ConfigId;
      do {
        w = tarjan.stack.pop()!;
        tarjan.onStack.delete(w);
        component.push(w);
      } while (w !== v);
      const hasSelfLoop = component.some((id) =>
        (built.outgoing.get(id) ?? []).some((edge) => edge.to === id),
      );
      if (component.length > 1 || hasSelfLoop) result.push(component);
    }
  };

  for (const id of built.configs.keys()) {
    if (!tarjan.index.has(id)) strongConnect(id);
  }
  return result;
}

interface MergedLoop {
  /** 归并键：节点 id 集合 + 可达结尾标记。 */
  nodeKey: string;
  /** 该组是否每个配置都能走到正常结尾（同组内该标记一致，由归并键保证）。 */
  reachesTerminal: boolean;
  configIds: ConfigId[];
}

/**
 * 把多个共享同一组节点、仅状态不同的 SCC 归并成一个逻辑环/陷阱组。
 * 策划视角里「同一句台词在不同状态下打转」是同一个回访环，不应按状态切碎报告。
 *
 * 归并键额外纳入「是否可达正常结尾」：同一节点可能在互不可达的两组状态下各自成环，
 * 一组能到结尾（回访环）、另一组不能（陷阱）。若只按节点归并，陷阱会被回访环掩盖。
 */
function mergeSccsByNodes(
  sccs: ConfigId[][],
  built: BuiltProduct,
  canReachTerminal: Set<ConfigId>,
): MergedLoop[] {
  const groups = new Map<string, ConfigId[]>();
  for (const component of sccs) {
    const nodeNames = [...new Set(component.map((id) => built.configs.get(id)!.nodeId))].sort();
    // SCC 内各配置的可达结尾性必然一致（强连通意味着彼此可达）。
    const reachesTerminal = component.every((id) => canReachTerminal.has(id));
    const key = `${reachesTerminal ? 'term' : 'trap'}::${nodeNames.join('|')}`;
    const bucket = groups.get(key) ?? [];
    bucket.push(...component);
    groups.set(key, bucket);
  }
  return [...groups.entries()]
    .map(([nodeKey, configIds]) => ({
      nodeKey,
      reachesTerminal: nodeKey.startsWith('term::'),
      configIds: configIds.sort(),
    }))
    .sort((a, b) => a.nodeKey.localeCompare(b.nodeKey));
}

/**
 * 分析对白图。
 *
 * 注意：状态空间是有限域的笛卡尔积，规模随变量数指数增长。本工具面向策划小样本，
 * 积图保存在内存中，Tarjan 使用递归实现；样本变大时应改迭代版并外存化。
 */
export function analyzeGraph(graph: DialogueGraph): AnalysisReport {
  // 硬性结构问题（不含断链）才中止；断链作为发现项继续分析可达部分。
  const validationIssues = validateStructure(graph);
  const base: AnalysisReport = {
    graphName: graph.name,
    startNodeId: graph.start,
    stateSpaceSize: graph.variables.reduce((acc, def) => {
      const size = def.kind === 'boolean' ? 2 : (def.values?.length ?? 0);
      return acc * Math.max(size, 1);
    }, 1),
    reachableConfigCount: 0,
    reachableNodeCount: 0,
    totalNodeCount: graph.nodes.length,
    terminalConfigCount: 0,
    findings: { brokenLinks: [], deadEnds: [], unreachableLines: [], trapGroups: [], revisitLoops: [] },
    validationIssues,
  };
  if (validationIssues.length > 0) return base;

  const built = buildProductGraph(graph);
  const nodesById = new Map(graph.nodes.map((node) => [node.id, node]));

  // 可达性统计与不可达台词。
  const reachableNodes = new Set<string>();
  for (const config of built.configs.values()) reachableNodes.add(config.nodeId);
  for (const node of graph.nodes) {
    if (!reachableNodes.has(node.id)) {
      base.findings.unreachableLines.push({ kind: 'unreachable-line', nodeId: node.id, line: node.line });
    }
  }

  // 断链：为每条坏边附上所在配置的最短可达路径（同一选择可能在多个状态下可达）。
  const seenBroken = new Set<string>();
  for (const { configId, choice } of built.brokenEdges) {
    const config = built.configs.get(configId)!;
    const dedupKey = `${configId}#${choice.id}`;
    if (seenBroken.has(dedupKey)) continue;
    seenBroken.add(dedupKey);
    base.findings.brokenLinks.push({
      kind: 'broken-link',
      nodeId: config.nodeId,
      choiceId: choice.id,
      target: choice.next,
      shortestPath: reconstructPath(configId, built),
    });
  }

  // 死路：非结尾节点、当前状态下没有任何可用选择（且不是因为断链）。
  for (const [id, finding] of built.deadEnds) {
    finding.shortestPath = reconstructPath(id, built);
    base.findings.deadEnds.push(finding);
  }

  // 哪些配置可以走到正常结尾（在可达积图上反向传播）。
  const canReachTerminal = new Set<ConfigId>(built.terminalConfigs);
  const reverseWork: ConfigId[] = [...built.terminalConfigs];
  while (reverseWork.length > 0) {
    const id = reverseWork.shift()!;
    for (const edge of built.incoming.get(id) ?? []) {
      if (!canReachTerminal.has(edge.from)) {
        canReachTerminal.add(edge.from);
        reverseWork.push(edge.from);
      }
    }
  }

  const cyclicSccs = findCyclicSccs(built);
  const mergedLoops = mergeSccsByNodes(cyclicSccs, built, canReachTerminal);

  for (const merged of mergedLoops) {
    const memberSet = new Set(merged.configIds);
    const members = merged.configIds
      .map((id) => {
        const config = built.configs.get(id)!;
        return { nodeId: config.nodeId, stateKey: canonicalKey(config.state), state: config.state };
      })
      .sort((a, b) => a.nodeId.localeCompare(b.nodeId) || a.stateKey.localeCompare(b.stateKey));

    // 真正的组入口：BFS 父边来自组外（或配置即起点）。
    // 不能用「存在任意外部入边」判定，因为环内回流边也会指向同组的其它状态配置。
    const entryConfigIds = merged.configIds.filter((id) => {
      if (id === built.startId) return true;
      const parentLink = built.parent.get(id);
      return parentLink !== undefined && !memberSet.has(parentLink.prev);
    });
    // 距起点最近的组入口与最短路径。
    const entryId =
      entryConfigIds.sort((a, b) => (built.distance.get(a) ?? 0) - (built.distance.get(b) ?? 0))[0] ??
      merged.configIds
        .map((id) => ({ id, d: built.distance.get(id) ?? Number.MAX_SAFE_INTEGER }))
        .sort((a, b) => a.d - b.d)[0]!.id;
    const entryPath = reconstructPath(entryId, built);

    // 跨组出口边与组内边。
    const exitEdges = merged.configIds.flatMap((id) =>
      (built.outgoing.get(id) ?? []).filter((edge) => !memberSet.has(edge.to)),
    );
    const internalChoiceCount = merged.configIds.reduce(
      (acc, id) => acc + (built.outgoing.get(id) ?? []).filter((edge) => memberSet.has(edge.to)).length,
      0,
    );

    if (!merged.reachesTerminal) {
      base.findings.trapGroups.push({ kind: 'trap-group', members, entryPath, internalChoiceCount });
      continue;
    }

    // 回访环：有可达结尾。入口状态取自 BFS 真正入口配置，用于判定出口开启时机。
    const entryStates = entryConfigIds.map((id) => built.configs.get(id)!.state);
    const seenExitChoices = new Set<string>();
    const exits: LoopExitInfo[] = [];
    for (const edge of exitEdges) {
      if (seenExitChoices.has(edge.choice.id)) continue;
      seenExitChoices.add(edge.choice.id);
      const sourceConfig = built.configs.get(edge.from)!;
      let gate: LoopExitInfo['gate'] = 'always';
      if (edge.choice.when) {
        // 每个入口状态下都被挡住，但环内某状态下可用 => 进环后状态变化才打开。
        const blockedAtEveryEntry = entryStates.every((state) => !evaluateCondition(edge.choice.when!, state));
        gate =
          blockedAtEveryEntry && evaluateCondition(edge.choice.when, sourceConfig.state) ? 'gated' : 'always';
      }
      exits.push({
        choiceId: edge.choice.id,
        fromNodeId: sourceConfig.nodeId,
        toNodeId: edge.choice.next,
        conditionText: edge.choice.when ? formatCondition(edge.choice.when) : undefined,
        gate,
      });
    }
    exits.sort((a, b) => a.choiceId.localeCompare(b.choiceId));

    base.findings.revisitLoops.push({
      kind: 'revisit-loop',
      members,
      entryPath,
      exits,
      reachesTerminal: merged.reachesTerminal,
    });
  }

  base.findings.brokenLinks.sort((a, b) => a.choiceId.localeCompare(b.choiceId));
  base.findings.deadEnds.sort((a, b) => a.nodeId.localeCompare(b.nodeId) || a.stateKey.localeCompare(b.stateKey));
  base.findings.unreachableLines.sort((a, b) => a.nodeId.localeCompare(b.nodeId));
  base.findings.trapGroups.sort((a, b) => a.entryPath.endNodeId.localeCompare(b.entryPath.endNodeId));
  base.findings.revisitLoops.sort((a, b) => a.entryPath.endNodeId.localeCompare(b.entryPath.endNodeId));

  base.reachableConfigCount = built.configs.size;
  base.reachableNodeCount = reachableNodes.size;
  base.terminalConfigCount = built.terminalConfigs.size;
  return base;
}
