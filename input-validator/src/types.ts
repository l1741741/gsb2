/**
 * 输入配置校验器的领域类型。
 *
 * 设计约定：
 * - 输入单元（{@link InputUnit}）是最小的可观察输入：数字键，或带方向与双阈值的轴。
 * - 绑定（{@link Binding}）把 1..3 个输入单元的组合映射到一个动作，并声明其所属状态。
 * - 状态以栈的形式叠加，覆盖层可遮挡下层动作。
 */

/** 数字键输入单元，例如手柄 A 键、左肩键 LB、方向键 dpadUp。 */
export interface ButtonUnit {
  kind: 'button';
  code: string;
}

/**
 * 带方向和阈值的轴输入单元。
 *
 * 引擎对方向化轴值 x = direction * value 做施密特触发：
 * - 未激活时 x >= activateThreshold 才激活；
 * - 已激活时 x <= releaseThreshold 才松开；
 * - 两个阈值之间为迟滞区，保持原状态，避免在临界点反复切换。
 */
export interface AxisUnit {
  kind: 'axis';
  axis: string;
  direction: 1 | -1;
  /** 启用阈值，取值 [0, 1]，须严格大于 releaseThreshold。 */
  activateThreshold: number;
  /** 松开阈值，取值 [0, 1]。 */
  releaseThreshold: number;
}

export type InputUnit = ButtonUnit | AxisUnit;

/** 子集绑定在压制它的组合松开后的恢复策略。 */
export type ResumeMode =
  | 'immediate'
  | 'waitForNewPress';

/** 状态栈转换操作。 */
export interface StateTransition {
  op: 'push' | 'replace' | 'pop';
  /** push/replace 的目标状态名；pop 时省略。 */
  state?: string;
}

/**
 * 一条绑定：一组输入组合 -> 动作。
 * 同一动作可以存在多条绑定（左手/右手两套按法），引擎对动作去重。
 */
export interface Binding {
  id: string;
  action: string;
  /** 组合键，长度 1..3。 */
  chord: InputUnit[];
  /** 该绑定允许生效的状态名（状态栈命中其一即处于允许状态）。 */
  states: string[];
  /** 动作首次触发时自动执行的状态转换，可选。 */
  transition?: StateTransition;
  /**
   * 动作释放时自动执行的状态转换，可选。
   * 典型用途：按住肩键开轮盘——按下 push 覆盖层，松开 pop 回下层，
   * 无需为“关闭”再写一条反向绑定。
   */
  releaseTransition?: StateTransition;
  /** 覆盖全局 subsetResume 策略。 */
  subsetResume?: ResumeMode;
}

/** 操作状态定义。blockedActions 声明本层作为覆盖层时遮挡的下层动作。 */
export interface StateDef {
  name: string;
  blockedActions?: string[];
}

/** 状态机边：用于静态枚举可达状态栈。 */
export interface StateEdge {
  from: string;
  to: string;
  op: 'push' | 'replace' | 'pop';
}

/** 完整输入配置。 */
export interface InputConfig {
  /** 初始状态，引擎启动时压入栈底。 */
  initialState: string;
  /** 默认子集恢复策略。 */
  subsetResume: ResumeMode;
  states: StateDef[];
  transitions: StateEdge[];
  bindings: Binding[];
}

/** 回放事件：带时间戳与设备编号的键/轴变化。 */
export type InputEvent =
  | { t: number; device: number; type: 'button'; code: string; pressed: boolean }
  | { t: number; device: number; type: 'axis'; axis: string; value: number }
  | { t: number; device: number; type: 'state'; op: 'push' | 'replace' | 'pop'; state?: string }
  | { t: number; device: number; type: 'connect' }
  | { t: number; device: number; type: 'disconnect' };

/** 动作生命周期记录，回放输出按 t 排序。 */
export type ActionRecord =
  | { t: number; device: number; kind: 'trigger'; action: string; bindingId: string }
  | { t: number; device: number; kind: 'release'; action: string };

/** 静态分析中对一个轴单元的可观察范围描述。 */
export interface AxisObservation {
  axis: string;
  direction: 1 | -1;
  activateThreshold: number;
  releaseThreshold: number;
  /** 激活时轴值需要落入的区间，例如 "[0.60, 1.00]"。 */
  activeRange: string;
  /** 迟滞保持区间，例如 "(-0.60, -0.40)"。 */
  hysteresisRange: string;
}

/** 歧义冲突：两个不同动作可能同时生效且优先级规则无法消歧。 */
export interface ConflictFinding {
  type: 'ambiguous-actions';
  actions: [string, string];
  bindings: [string, string];
  /** 两个组合共享的输入单元键。 */
  sharedUnits: string[];
  /** equal：完全相同组合；partial-overlap：部分重叠且互不包含。 */
  relation: 'equal' | 'partial-overlap';
  /** 能让两条绑定同时可用的可达状态栈。 */
  reachableStacks: string[][];
  /** 一组可观察的复现条件。 */
  witness: {
    stack: string[];
    buttons: string[];
    axes: AxisObservation[];
  };
}

/** 不可触发绑定。 */
export interface UnreachableFinding {
  type: 'unreachable-binding';
  bindingId: string;
  action: string;
  reason:
    | 'state-unreachable'
    | 'always-blocked'
    | 'unsatisfiable-chord';
  /** 人类可读说明。 */
  detail: string;
  /** 可观察的状态/键/轴范围线索。 */
  observable: string[];
}

export interface AnalysisReport {
  /** 规范化阶段发现的结构性错误；存在错误时其余结论可能不完整。 */
  schemaErrors: string[];
  conflicts: ConflictFinding[];
  unreachable: UnreachableFinding[];
}
