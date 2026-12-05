import type {
  ConditionClause,
  ConditionTree,
  DialogueGraph,
  Domains,
  Effect,
  Literal,
  State,
  VariableDef,
} from './types.js';

/** 单个断言的求值解释，重放页逐步展示用。 */
export interface ClauseResult {
  variable: string;
  op: 'eq' | 'neq';
  expected: Literal;
  actual: Literal;
  pass: boolean;
}

/** 条件树的递归解释：pass 是总结果，children 对应 and/or/not 的子解释。 */
export interface ConditionExplanation {
  pass: boolean;
  kind: 'clause' | 'and' | 'or' | 'not';
  clause?: ClauseResult;
  children?: ConditionExplanation[];
}

function isClause(tree: ConditionTree): tree is ConditionClause {
  return 'variable' in tree && 'op' in tree && 'value' in tree;
}

/** 求一棵条件树在给定状态下是否成立。 */
export function evaluateCondition(tree: ConditionTree, state: State): boolean {
  if (isClause(tree)) {
    const actual = state[tree.variable];
    const equal = actual === tree.value;
    return tree.op === 'eq' ? equal : !equal;
  }
  if ('and' in tree) return tree.and.every((child) => evaluateCondition(child, state));
  if ('or' in tree) return tree.or.some((child) => evaluateCondition(child, state));
  return !evaluateCondition(tree.not, state);
}

/** 求值并保留每一步的对照，重放页「生效的条件」面板使用。 */
export function explainCondition(tree: ConditionTree, state: State): ConditionExplanation {
  if (isClause(tree)) {
    // 加载期校验已保证变量已声明，运行期状态由 initialState 初始化，键必然存在。
    const actual = state[tree.variable]!;
    const equal = actual === tree.value;
    const pass = tree.op === 'eq' ? equal : !equal;
    return {
      pass,
      kind: 'clause',
      clause: {
        variable: tree.variable,
        op: tree.op,
        expected: tree.value,
        actual,
        pass,
      },
    };
  }
  if ('and' in tree) {
    const children = tree.and.map((child) => explainCondition(child, state));
    return { pass: children.every((c) => c.pass), kind: 'and', children };
  }
  if ('or' in tree) {
    const children = tree.or.map((child) => explainCondition(child, state));
    return { pass: children.some((c) => c.pass), kind: 'or', children };
  }
  const child = explainCondition(tree.not, state);
  return { pass: !child.pass, kind: 'not', children: [child] };
}

/** 断言/赋值的人类可读形式，报告与重放页共用。 */
export function formatClause(clause: ConditionClause): string {
  const op = clause.op === 'eq' ? '=' : '!=';
  return `${clause.variable} ${op} ${formatLiteral(clause.value)}`;
}

export function formatLiteral(value: Literal): string {
  return typeof value === 'string' ? value : value ? 'true' : 'false';
}

/** 把条件树压成一行可读文本（带括号消歧）。 */
export function formatCondition(tree: ConditionTree): string {
  if (isClause(tree)) return formatClause(tree);
  if ('and' in tree) return tree.and.map((c) => formatCondition(c)).join(' 且 ') || '恒真';
  if ('or' in tree) return `(${tree.or.map((c) => formatCondition(c)).join(' 或 ')})`;
  return `非(${formatCondition(tree.not)})`;
}

/** 生成变量值域。 */
export function buildDomains(variables: VariableDef[]): Domains {
  const domains: Domains = {};
  for (const def of variables) {
    domains[def.name] = def.kind === 'boolean' ? [false, true] : [...(def.values ?? [])];
  }
  return domains;
}

/** 由声明生成默认状态。 */
export function initialState(variables: VariableDef[]): State {
  const state: State = {};
  for (const def of variables) state[def.name] = def.initial;
  return state;
}

/**
 * 状态的规范化键：变量名排序后拼接。
 * 保证「同义的输入顺序」（同值不同插入顺序）得到完全一致的定位结果。
 */
export function canonicalKey(state: State): string {
  return Object.keys(state)
    .sort()
    .map((name) => `${name}=${String(state[name])}`)
    .join('|');
}

/** 深拷贝状态，保证赋值的原子性。 */
export function cloneState(state: State): State {
  return { ...state };
}

/** 原子应用一组赋值；同一条选择写同一变量两次会在校验阶段被拒绝。 */
export function applyEffects(state: State, effects: readonly Effect[] | undefined): State {
  const next = cloneState(state);
  for (const effect of effects ?? []) next[effect.variable] = effect.value;
  return next;
}

/** 列出一次赋值真正发生变化的变量（重放页的值变化面板使用）。 */
export function diffStates(before: State, after: State): Array<{ variable: string; from: Literal; to: Literal }> {
  const changes: Array<{ variable: string; from: Literal; to: Literal }> = [];
  for (const name of Object.keys(after).sort()) {
    if (before[name] !== after[name]) {
      changes.push({ variable: name, from: before[name]!, to: after[name]! });
    }
  }
  return changes;
}

export interface ValidationIssue {
  code:
    | 'DUPLICATE_NODE'
    | 'MISSING_START'
    | 'DUPLICATE_VARIABLE'
    | 'VARIABLE_DOMAIN'
    | 'VARIABLE_INITIAL'
    | 'UNKNOWN_VARIABLE'
    | 'VALUE_OUT_OF_DOMAIN'
    | 'DUPLICATE_CHOICE'
    | 'DUPLICATE_EFFECT_TARGET'
    | 'BROKEN_LINK'
    | 'EMPTY_GRAPH';
  message: string;
}

/**
 * 结构性校验：除断链外的全部硬性问题（值域、重复 id、未知变量等）。
 * 断链是可被状态分析继续处理的发现项，因此与硬错误分开。
 */
export function validateStructure(graph: DialogueGraph): ValidationIssue[] {
  return validateGraph(graph).filter((issue) => issue.code !== 'BROKEN_LINK');
}

/** 加载期静态校验：结构、值域、重复 id、断链。通过后重放器不再处理脏数据。 */
export function validateGraph(graph: DialogueGraph): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  const nodeIds = new Set<string>();
  const variableDefs = new Map<string, VariableDef>();

  if (graph.nodes.length === 0) {
    issues.push({ code: 'EMPTY_GRAPH', message: '图中没有任何节点。' });
  }

  for (const node of graph.nodes) {
    if (nodeIds.has(node.id)) {
      issues.push({ code: 'DUPLICATE_NODE', message: `节点 id 重复：${node.id}` });
    }
    nodeIds.add(node.id);
  }

  if (!nodeIds.has(graph.start)) {
    issues.push({ code: 'MISSING_START', message: `起点节点不存在：${graph.start}` });
  }

  for (const def of graph.variables) {
    if (variableDefs.has(def.name)) {
      issues.push({ code: 'DUPLICATE_VARIABLE', message: `变量名重复：${def.name}` });
      continue;
    }
    variableDefs.set(def.name, def);
    if (def.kind === 'boolean') {
      if (typeof def.initial !== 'boolean') {
        issues.push({ code: 'VARIABLE_INITIAL', message: `布尔变量 ${def.name} 的初值必须是 true/false。` });
      }
    } else {
      const values = def.values ?? [];
      if (values.length === 0) {
        issues.push({ code: 'VARIABLE_DOMAIN', message: `枚举变量 ${def.name} 必须声明非空 values。` });
      }
      if (!values.includes(String(def.initial))) {
        issues.push({
          code: 'VARIABLE_INITIAL',
          message: `枚举变量 ${def.name} 的初值 ${formatLiteral(def.initial)} 不在值域 [${values.join(', ')}] 内。`,
        });
      }
    }
  }

  const checkLiteral = (variable: string, value: Literal, code: ValidationIssue['code'], where: string): void => {
    const def = variableDefs.get(variable);
    if (!def) {
      issues.push({ code: 'UNKNOWN_VARIABLE', message: `${where} 引用了未声明变量：${variable}` });
      return;
    }
    const domain = def.kind === 'boolean' ? ([false, true] as Literal[]) : [...(def.values ?? [])];
    if (!domain.includes(value)) {
      issues.push({
        code,
        message: `${where} 中变量 ${variable} 的取值 ${formatLiteral(value)} 不在值域 [${domain
          .map(formatLiteral)
          .join(', ')}] 内。`,
      });
    }
  };

  const checkTree = (tree: ConditionTree, where: string): void => {
    if (isClause(tree)) {
      checkLiteral(tree.variable, tree.value, 'VALUE_OUT_OF_DOMAIN', where);
      return;
    }
    if ('and' in tree) tree.and.forEach((child) => checkTree(child, where));
    else if ('or' in tree) tree.or.forEach((child) => checkTree(child, where));
    else checkTree(tree.not, where);
  };

  const choiceIds = new Set<string>();
  for (const node of graph.nodes) {
    for (const choice of node.choices ?? []) {
      // 每个选择独立统计：禁止的是「同一条选择内」对同一变量多次赋值（原子更新语义）。
      const seenEffects = new Set<string>();
      if (choiceIds.has(choice.id)) {
        issues.push({ code: 'DUPLICATE_CHOICE', message: `选择 id 重复：${choice.id}` });
      }
      choiceIds.add(choice.id);

      const where = `选择 ${choice.id}（节点 ${node.id}）`;
      if (choice.when) checkTree(choice.when, where);
      for (const effect of choice.effects ?? []) {
        checkLiteral(effect.variable, effect.value, 'VALUE_OUT_OF_DOMAIN', where);
        if (seenEffects.has(effect.variable)) {
          issues.push({
            code: 'DUPLICATE_EFFECT_TARGET',
            message: `${where} 对变量 ${effect.variable} 赋值超过一次，无法保证原子更新语义。`,
          });
        }
        seenEffects.add(effect.variable);
      }
      if (!nodeIds.has(choice.next)) {
        issues.push({
          code: 'BROKEN_LINK',
          message: `${where} 指向不存在的节点：${choice.next}`,
        });
      }
    }
  }

  return issues;
}
