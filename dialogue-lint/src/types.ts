/**
 * 对白图数据模型。
 *
 * 设计要点：
 * - 状态由有限域变量组成：布尔标记（true/false）或有限枚举（字符串）。
 * - 选择条件是一棵布尔树，叶子是针对单个变量的断言（and/or/not 组合）。
 * - 选择生效时原子应用一组赋值，同一条选择内不允许写同一个变量两次。
 * - 节点没有 choices（或 choices 为空）即正常结尾节点。
 */

/** 有限域变量的取值：布尔或枚举字符串。 */
export type Literal = boolean | string;

/** 变量默认状态与值域声明。 */
export interface VariableDef {
  /** 变量名，图内唯一。 */
  name: string;
  /** 布尔标记，还是枚举变量。 */
  kind: 'boolean' | 'enum';
  /** 初始默认值。布尔变量必须是 true/false；枚举变量必须出现在 values 中。 */
  initial: Literal;
  /** 枚举变量的合法取值（kind=enum 时必填且非空）。 */
  values?: string[];
  /** 给策划看的说明，可选。 */
  note?: string;
}

/** 针对单个变量的条件断言。 */
export interface ConditionClause {
  variable: string;
  op: 'eq' | 'neq';
  value: Literal;
}

/** 条件树：叶子是断言，内部节点是 and/or/not。 */
export type ConditionTree =
  | ConditionClause
  | { and: ConditionTree[] }
  | { or: ConditionTree[] }
  | { not: ConditionTree };

/** 一条原子赋值。 */
export interface Effect {
  variable: string;
  value: Literal;
}

/** 节点上的一个选择项。 */
export interface Choice {
  /** 选择 id，图内唯一；重放路径用它定位。 */
  id: string;
  /** 给策划/玩家看的文案。 */
  text: string;
  /** 可选条件；不写表示恒可用。 */
  when?: ConditionTree;
  /** 选择后原子应用的赋值。 */
  effects?: Effect[];
  /** 目标节点 id；必须在图中存在，否则报断链。 */
  next: string;
}

/** 对白节点。 */
export interface DialogueNode {
  id: string;
  /** 台词；结尾节点也允许带台词。 */
  line: string;
  /** 可选选择项；为空或不写表示正常结尾。 */
  choices?: Choice[];
  note?: string;
}

/** 读入的文本图（JSON 文件）。 */
export interface DialogueGraph {
  /** 图名，报告与重放页展示用。 */
  name: string;
  /** 起点节点 id。 */
  start: string;
  /** 有限域变量声明与默认状态。 */
  variables: VariableDef[];
  nodes: DialogueNode[];
}

/** 运行期状态：变量名 -> 取值。键顺序不参与相等性判断（canonicalKey 统一排序）。 */
export type State = Record<string, Literal>;

/** 变量值域：变量名 -> 全部合法取值。 */
export type Domains = Record<string, Literal[]>;
