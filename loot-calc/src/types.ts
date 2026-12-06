/**
 * 掉落表与场景输入的数据模型。
 *
 * 规则概述（详见 README.md）：
 * - 每个箱型包含若干带整数权重的奖励；奖励分装备（equipment）与消耗品（consumable）。
 * - 装备可声明 firstOnly（默认 true），已拥有后从候选中排除；消耗品可重复获得。
 * - 稀有奖励最多属于一个保底组；每组可配置连续若干抽未出后，下一抽强制在该组内抽。
 * - 一次抽取最多发放一项；多组同抽触发保底时，按组 priority 升序选第一个仍有候选的组。
 */

/** 奖励类别。 */
export type RewardKind = 'equipment' | 'consumable';

/** 单项奖励定义。 */
export interface RewardDef {
  /** 箱型内唯一编号（从 1 开始的正整数，错误信息按此编号定位）。 */
  id: number;
  name: string;
  kind: RewardKind;
  /** 正整数权重。 */
  weight: number;
  /**
   * 仅装备可设置：是否只首次获得。默认 true。
   * - true：进入初始背包或被发出后即从后续候选中排除；
   * - false：装备也可重复获得。
   * 消耗品上声明该字段视为坏表。
   */
  firstOnly?: boolean;
  /** 所属保底组 id；不属于任何组则省略。每项稀有奖励最多属于一组。 */
  group?: string;
}

/** 保底组定义。 */
export interface GroupDef {
  id: string;
  name?: string;
  /**
   * 保底阈值：该组连续 pity 抽未被发出后，下一抽开始时触发保底。
   * 必须为正整数。
   */
  pity: number;
  /**
   * 组优先顺序，数值小的先判定；同值时按组 id 字典序兜底（坏表校验会拒绝同值）。
   */
  priority: number;
}

/** 箱型定义。 */
export interface BoxDef {
  id: string;
  name?: string;
  /** 本箱全部奖励（含可重复消耗品与首次限定装备）。 */
  rewards: RewardDef[];
  /** 非负整数；大于 0 时显式配置“抽空”权重，与奖励权重同池竞争。 */
  emptyWeight?: number;
}

/** 一次算表场景输入。 */
export interface ScenarioInput {
  /** 初始已拥有的装备奖励编号（按箱型表内编号，重复编号视为坏表）。 */
  initialEquipment?: number[];
  /** 每个保底组的初始连续未出计数；未列出的组按 0 处理。 */
  initialCounters?: Record<string, number>;
  /** 按顺序打开的箱型 id，长度 1..12。 */
  boxes: string[];
  /** 可选：要求输出一条能获得指定奖励编号的可行路径。 */
  pathTarget?: number;
}

/** 落盘的完整 JSON 表。 */
export interface LootTableFile {
  groups?: GroupDef[];
  boxes: BoxDef[];
  scenarios?: Record<string, ScenarioInput>;
}
