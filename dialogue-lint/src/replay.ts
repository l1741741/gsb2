import {
  applyEffects,
  canonicalKey,
  diffStates,
  evaluateCondition,
  explainCondition,
  formatCondition,
  initialState,
  validateGraph,
  type ConditionExplanation,
  type ValidationIssue,
} from './conditions.js';
import type { Choice, DialogueGraph, DialogueNode, Literal, State } from './types.js';

/**
 * 路径步骤的三种同义写法，解析后等价：
 * - "choice_id"            仅选择 id（图内唯一）
 * - "node_id:choice_id"    节点锚点 + 选择 id
 * - "node_id#2"            节点锚点 + 当前可用选择的 1 基序号
 */
export type StepInput = string;

export interface ReplayChoiceView {
  choiceId: string;
  text: string;
  index: number;
  available: boolean;
  conditionText?: string | undefined;
  explanation?: ConditionExplanation | undefined;
  /** 若现在选择它，将发生的值变化。 */
  previewChanges: Array<{ variable: string; from: Literal; to: Literal }>;
  next: string;
}

export interface ReplayTraceStep {
  index: number;
  fromNodeId: string;
  choiceId: string;
  choiceText: string;
  conditionText?: string | undefined;
  conditionExplanation?: ConditionExplanation | undefined;
  effects: Array<{ variable: string; from: Literal; to: Literal }>;
  toNodeId: string;
  stateBefore: State;
  stateAfter: State;
}

export interface ReplayResult {
  steps: ReplayTraceStep[];
  endNodeId: string;
  endState: State;
  endStateKey: string;
  isTerminal: boolean;
  /** 每一步规范化后的定位指纹，同义输入产生完全一致的序列。 */
  fingerprints: string[];
}

export class ReplayError extends Error {
  readonly stepIndex: number;

  constructor(message: string, stepIndex: number) {
    super(message);
    this.name = 'ReplayError';
    this.stepIndex = stepIndex;
  }
}

export class Replayer {
  private readonly nodes: Map<string, DialogueNode>;
  private readonly choiceOwners = new Map<string, string>();
  private readonly graph: DialogueGraph;

  constructor(graph: DialogueGraph) {
    this.graph = graph;
    this.nodes = new Map(graph.nodes.map((node) => [node.id, node]));
    for (const node of graph.nodes) {
      for (const choice of node.choices ?? []) this.choiceOwners.set(choice.id, node.id);
    }
  }

  static validate(graph: DialogueGraph): ValidationIssue[] {
    return validateGraph(graph);
  }

  /** 列出某节点在给定状态下的全部选择及可用性，重放页按钮面板使用。 */
  listChoices(nodeId: string, state: State): ReplayChoiceView[] {
    const node = this.nodes.get(nodeId);
    if (!node) throw new Error(`节点不存在：${nodeId}`);
    return (node.choices ?? []).map((choice, index) => {
      const available = !choice.when || evaluateCondition(choice.when, state);
      const nextState = applyEffects(state, choice.effects);
      return {
        choiceId: choice.id,
        text: choice.text,
        index: index + 1,
        available,
        conditionText: choice.when ? formatCondition(choice.when) : undefined,
        explanation: choice.when ? explainCondition(choice.when, state) : undefined,
        previewChanges: diffStates(state, nextState),
        next: choice.next,
      };
    });
  }

  /**
   * 把任意同义步骤写法解析成 (节点 id, 选择 id)。
   * 纯函数：不依赖当前状态，因此两条同义路径即使穿插其他步骤，定位结果也一致。
   */
  resolveStep(raw: StepInput, stepIndex: number): { nodeId: string; choice: Choice } {
    const text = raw.trim();
    if (text.length === 0) throw new ReplayError('空的路径步骤。', stepIndex);

    // node#index 形式。
    const hashMatch = /^([^:#]+)#(\d+)$/.exec(text);
    if (hashMatch) {
      const [, nodeId, indexText] = hashMatch;
      const node = this.nodes.get(nodeId!);
      if (!node) throw new ReplayError(`步骤 ${raw} 引用了不存在的节点：${nodeId}`, stepIndex);
      const ordinal = Number(indexText);
      const choice = node.choices?.[ordinal - 1];
      if (!choice) {
        throw new ReplayError(`节点 ${nodeId} 没有第 ${ordinal} 个选择（共 ${node.choices?.length ?? 0} 个）。`, stepIndex);
      }
      return { nodeId: node.id, choice };
    }

    // node:choice 形式。
    if (text.includes(':')) {
      const sep = text.indexOf(':');
      const nodeId = text.slice(0, sep);
      const choiceId = text.slice(sep + 1);
      const node = this.nodes.get(nodeId);
      if (!node) throw new ReplayError(`步骤 ${raw} 引用了不存在的节点：${nodeId}`, stepIndex);
      const choice = (node.choices ?? []).find((candidate) => candidate.id === choiceId);
      if (!choice) {
        throw new ReplayError(`节点 ${nodeId} 上找不到选择 ${choiceId}。`, stepIndex);
      }
      return { nodeId: node.id, choice };
    }

    // 裸 choice id 形式。
    const owner = this.choiceOwners.get(text);
    if (!owner) throw new ReplayError(`步骤 ${raw} 不是已知的选择 id。`, stepIndex);
    return { nodeId: owner, choice: this.nodes.get(owner)!.choices!.find((c) => c.id === text)! };
  }

  /** 逐步重放给定路径，记录每步生效条件与值变化；路径非法时在出错步抛出 ReplayError。 */
  replay(steps: StepInput[]): ReplayResult {
    const issues = validateGraph(this.graph);
    if (issues.length > 0) {
      throw new ReplayError(`图未通过加载校验：${issues.map((i) => i.message).join('；')}`, 0);
    }

    let nodeId = this.graph.start;
    let state: State = initialState(this.graph.variables);
    const trace: ReplayTraceStep[] = [];
    const fingerprints: string[] = [];

    steps.forEach((raw, i) => {
      const resolved = this.resolveStep(raw, i);
      if (resolved.nodeId !== nodeId) {
        throw new ReplayError(
          `第 ${i + 1} 步 ${raw} 锚定在节点 ${resolved.nodeId}，但路径当前位于节点 ${nodeId}。`,
          i,
        );
      }
      const choice = resolved.choice;
      if (choice.when && !evaluateCondition(choice.when, state)) {
        throw new ReplayError(
          `第 ${i + 1} 步选择 ${choice.id} 的条件不成立：${formatCondition(choice.when)}（当前状态 ${canonicalKey(state)}）。`,
          i,
        );
      }
      const stateBefore = { ...state };
      const stateAfter = applyEffects(state, choice.effects);
      trace.push({
        index: i + 1,
        fromNodeId: nodeId,
        choiceId: choice.id,
        choiceText: choice.text,
        conditionText: choice.when ? formatCondition(choice.when) : undefined,
        conditionExplanation: choice.when ? explainCondition(choice.when, stateBefore) : undefined,
        effects: diffStates(stateBefore, stateAfter),
        toNodeId: choice.next,
        stateBefore,
        stateAfter,
      });
      // 规范化指纹：节点锚点 + 选择 id + 步骤前后状态键，与输入写法无关。
      fingerprints.push(
        `${nodeId}->${choice.next}#${choice.id}@${canonicalKey(stateBefore)}=>${canonicalKey(stateAfter)}`,
      );
      nodeId = choice.next;
      state = stateAfter;
    });

    const endNode = this.nodes.get(nodeId)!;
    return {
      steps: trace,
      endNodeId: nodeId,
      endState: state,
      endStateKey: canonicalKey(state),
      isTerminal: (endNode.choices?.length ?? 0) === 0,
      fingerprints,
    };
  }
}

/** 解析逗号/空白/换行分隔的路径文本。 */
export function parsePathText(text: string): StepInput[] {
  return text
    .split(/[\s,]+/)
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
}
