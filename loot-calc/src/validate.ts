/**
 * 掉落表结构与语义校验。任何错误都抛出 TableError，信息定位到箱型 id 或奖励编号。
 */
import type {
  BoxDef,
  GroupDef,
  LootTableFile,
  RewardDef,
  ScenarioInput,
} from './types.js';

export class TableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TableError';
  }
}

function isInt(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v);
}

function fail(message: string): never {
  throw new TableError(message);
}

/** 校验并规范化后的表（内部引擎使用）。 */
export interface ValidatedTable {
  groups: GroupDef[];
  boxes: BoxDef[];
  scenarios: Record<string, ScenarioInput>;
  boxIndex: Map<string, BoxDef>;
}

export function validateTable(raw: unknown): ValidatedTable {
  if (typeof raw !== 'object' || raw === null) {
    fail('表根节点必须是 JSON 对象');
  }
  const file = raw as Partial<LootTableFile>;
  if (!Array.isArray(file.boxes) || file.boxes.length === 0) {
    fail('boxes 必须是非空数组');
  }

  // ---- 箱型与奖励（先定位箱型/奖励编号问题）----
  const groupIds = new Set<string>();
  for (const g of file.groups ?? []) groupIds.add(g.id);
  const boxIndex = new Map<string, BoxDef>();
  const boxIds = new Set<string>();
  for (const box of file.boxes) {
    if (typeof box?.id !== 'string' || box.id.trim() === '') {
      fail('存在缺少合法 id 的箱型');
    }
    if (boxIds.has(box.id)) fail(`箱型 id 重复: "${box.id}"`);
    boxIds.add(box.id);
    if (!Array.isArray(box.rewards) || box.rewards.length === 0) {
      fail(`箱型 "${box.id}" 的 rewards 必须是非空数组`);
    }
    const rewardIds = new Set<number>();
    for (const r of box.rewards) {
      validateReward(r, box.id, groupIds, rewardIds);
    }
    if (box.emptyWeight !== undefined) {
      if (!isInt(box.emptyWeight) || box.emptyWeight < 0) {
        fail(`箱型 "${box.id}" 的 emptyWeight 必须是非负整数`);
      }
    }
    // 整箱权重全 0（含 emptyWeight=0）时无法归一化。
    const totalWeight =
      box.rewards.reduce((s, r) => s + r.weight, 0) + (box.emptyWeight ?? 0);
    if (totalWeight <= 0) {
      fail(`箱型 "${box.id}" 的全部权重之和为 0，无法抽取`);
    }
    boxIndex.set(box.id, box);
  }

  // ---- 保底组（箱型/奖励问题已先行暴露）----
  const groups = file.groups ?? [];
  const seenGroupIds = new Set<string>();
  const priorities = new Map<number, string>();
  for (const g of groups) {
    if (typeof g?.id !== 'string' || g.id.trim() === '') {
      fail('存在缺少合法 id 的保底组');
    }
    if (seenGroupIds.has(g.id)) fail(`保底组 id 重复: "${g.id}"`);
    seenGroupIds.add(g.id);
    if (!isInt(g.pity) || g.pity <= 0) {
      fail(`保底组 "${g.id}" 的 pity 必须是正整数，实际为 ${String(g.pity)}`);
    }
    if (!isInt(g.priority)) {
      fail(`保底组 "${g.id}" 的 priority 必须是整数，实际为 ${String(g.priority)}`);
    }
    const clash = priorities.get(g.priority);
    if (clash !== undefined) {
      fail(
        `保底组 "${g.id}" 与 "${clash}" 的 priority 同为 ${g.priority}，同抽保底时无法确定先后`,
      );
    }
    priorities.set(g.priority, g.id);
  }
  // 优先顺序：priority 升序。
  groups.sort((a, b) => a.priority - b.priority);

  // ---- 场景 ----
  const scenarios = file.scenarios ?? {};
  for (const [name, sc] of Object.entries(scenarios)) {
    validateScenario(sc, name, boxIndex, groupIds, boxIds);
  }

  return { groups, boxes: file.boxes, scenarios, boxIndex };
}

function validateReward(
  r: Partial<RewardDef> | undefined,
  boxId: string,
  groupIds: Set<string>,
  rewardIds: Set<number>,
): void {
  const where = `箱型 "${boxId}"`;
  if (typeof r !== 'object' || r === null) {
    fail(`${where} 中存在不是对象的奖励项`);
  }
  if (!isInt(r.id) || r.id <= 0) {
    fail(`${where} 存在编号非法的奖励（id 必须是正整数），实际为 ${String(r.id)}`);
  }
  if (rewardIds.has(r.id)) {
    fail(`${where} 奖励编号 ${r.id} 重复`);
  }
  rewardIds.add(r.id);
  const at = `${where} 奖励 #${r.id}`;
  if (typeof r.name !== 'string' || r.name.trim() === '') {
    fail(`${at} 缺少 name`);
  }
  if (r.kind !== 'equipment' && r.kind !== 'consumable') {
    fail(`${at} 的 kind 必须是 equipment 或 consumable，实际为 ${String(r.kind)}`);
  }
  if (!isInt(r.weight) || r.weight <= 0) {
    fail(`${at} 的 weight 必须是正整数，实际为 ${String(r.weight)}`);
  }
  if (r.firstOnly !== undefined) {
    if (typeof r.firstOnly !== 'boolean') {
      fail(`${at} 的 firstOnly 必须是布尔值`);
    }
    if (r.kind === 'consumable') {
      fail(`${at} 是消耗品，不可声明 firstOnly（消耗品恒可重复获得）`);
    }
  }
  if (r.group !== undefined) {
    if (typeof r.group !== 'string' || !groupIds.has(r.group)) {
      fail(`${at} 引用了不存在的保底组 "${String(r.group)}"`);
    }
  }
}

export function validateScenario(
  sc: Partial<ScenarioInput> | undefined,
  label: string,
  boxIndex: Map<string, BoxDef>,
  groupIds: Set<string>,
  _boxIds?: Set<string>,
): ScenarioInput {
  const where = `场景 "${label}"`;
  if (typeof sc !== 'object' || sc === null) fail(`${where} 必须是对象`);
  if (!Array.isArray(sc.boxes) || sc.boxes.length === 0) {
    fail(`${where} 的 boxes 必须是非空数组`);
  }
  if (sc.boxes.length > 12) {
    fail(`${where} 最多支持连续打开 12 个箱子，实际为 ${sc.boxes.length} 个`);
  }
  sc.boxes.forEach((bid, i) => {
    if (typeof bid !== 'string' || !boxIndex.has(bid)) {
      fail(`${where} 第 ${i + 1} 抽的箱型 "${String(bid)}" 不存在`);
    }
  });
  const init = sc.initialEquipment ?? [];
  if (!Array.isArray(init)) fail(`${where} 的 initialEquipment 必须是数组`);
  const owned = new Set<number>();
  for (const id of init) {
    if (!isInt(id) || id <= 0) {
      fail(`${where} initialEquipment 含非法编号 ${String(id)}`);
    }
    if (owned.has(id)) {
      fail(`${where} initialEquipment 中编号 ${id} 重复`);
    }
    // 编号必须能在流程会遇到的某个箱型中找到，且为首次限定装备。
    const found = findReward(boxIndex, id);
    if (!found) {
      fail(`${where} 初始装备 #${id} 在任何箱型中都不存在`);
    }
    if (found.reward.kind !== 'equipment') {
      fail(`${where} 初始装备 #${id} 实际是消耗品，不能进装备背包`);
    }
    if (found.reward.firstOnly === false) {
      fail(`${where} 初始装备 #${id} 是可重复装备（firstOnly=false），不适用背包排除`);
    }
    owned.add(id);
  }
  const counters = sc.initialCounters ?? {};
  for (const [gid, c] of Object.entries(counters)) {
    if (!groupIds.has(gid)) fail(`${where} 初始计数引用了不存在的保底组 "${gid}"`);
    if (!isInt(c) || c < 0) fail(`${where} 保底组 "${gid}" 的初始计数必须是非负整数`);
  }
  if (sc.pathTarget !== undefined) {
    if (!isInt(sc.pathTarget) || sc.pathTarget <= 0) {
      fail(`${where} pathTarget 必须是正整数奖励编号`);
    }
    if (!findReward(boxIndex, sc.pathTarget)) {
      fail(`${where} pathTarget 奖励 #${sc.pathTarget} 在任何箱型中都不存在`);
    }
  }
  return sc as ScenarioInput;
}

function findReward(
  boxIndex: Map<string, BoxDef>,
  rewardId: number,
): { box: BoxDef; reward: RewardDef } | undefined {
  for (const box of boxIndex.values()) {
    const reward = box.rewards.find((r) => r.id === rewardId);
    if (reward) return { box, reward };
  }
  return undefined;
}
