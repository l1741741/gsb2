import type {
  Finding,
  GapItem,
  InventoryReconciliation,
  Maps,
  MigrationReport,
  PendingClaim,
  QuestMapEntry,
  RewriteRecord,
  SaveStatus,
  SaveV1,
  SaveV2,
  SaveV3,
  Stack,
} from './types.ts';
import { LATEST_VERSION, TOOL_NAME } from './types.ts';
import { detectVersion, validateForVersion, SaveValidationError } from './validate.ts';
import { assembleReport } from './report.ts';

/** 单堆上限缺省值（映射表未声明时）。 */
const DEFAULT_STACK_MAX = 99;

export interface StageOutcome {
  from: number;
  to: number;
  save: SaveV2 | SaveV3;
  rewrites: RewriteRecord[];
  findings: Finding[];
  reconciliation?: InventoryReconciliation;
}

export interface UpgradeOutcome {
  status: SaveStatus;
  mode: MigrationReport['mode'];
  save?: SaveV3;
  report: MigrationReport;
}

export interface Engine {
  readonly maps: Maps;
  migrateV1ToV2(v1: SaveV1, options?: { stackSlots?: number }): StageOutcome;
  migrateV2ToV3(v2: SaveV2): StageOutcome;
  upgrade(raw: unknown, options?: { stackSlots?: number }): UpgradeOutcome;
}

/* ---------------- 引用解析 ---------------- */

type UnresolvedResolve = { ok: false; reason: 'missing' | 'ambiguous'; entry?: QuestMapEntry };
type QuestResolve =
  | { ok: true; to: string; entry: QuestMapEntry }
  | UnresolvedResolve;

function resolveQuestEntry(maps: Maps, id: string): QuestResolve {
  const entry = maps.quest23.quests.find((e) => e.from === id);
  if (!entry) return { ok: false, reason: 'missing' };
  if (entry.kind === 'rename' && entry.to) return { ok: true, to: entry.to, entry };
  if (entry.kind === 'split') return { ok: false, reason: 'ambiguous', entry };
  return { ok: false, reason: 'missing', entry };
}

function resolveCheckpointEntry(maps: Maps, id: string): QuestResolve {
  const entry = maps.quest23.checkpoints.find((e) => e.from === id);
  if (!entry) return { ok: false, reason: 'missing' };
  if (entry.kind === 'rename' && entry.to) return { ok: true, to: entry.to, entry };
  if (entry.kind === 'split') return { ok: false, reason: 'ambiguous', entry };
  return { ok: false, reason: 'missing', entry };
}

function questKeyFinding(path: string, ref: string, r: UnresolvedResolve): Finding {
  if (r.reason === 'ambiguous') {
    const candidates = r.entry?.candidates ?? [];
    return {
      code: 'quest-id-ambiguous',
      severity: 'error',
      path,
      refKind: 'quest',
      ref,
      candidates,
      message: `任务编号「${ref}」在 v3 映射中不是唯一去向：该任务在新版拆分为 ${candidates.map((c) => `「${c}」`).join('、')}${r.entry?.note ? `。${r.entry.note}` : ''}`,
      impact:
        '无法自动判断存档属于哪条分支；若强行选择，任务状态/进度、奖励与检查点会被引到错误的新任务。该档标记为待人工核对，工具不会把它作为成功升版档导出。',
    };
  }
  return {
    code: 'quest-id-missing',
    severity: 'error',
    path,
    refKind: 'quest',
    ref,
    message: `任务编号「${ref}」在 v3 编号表中没有承接映射${r.entry?.note ? `：${r.entry.note}` : '（映射表中查无此编号）'}`,
    impact:
      '该任务在新版中已不存在或未提供迁移去向；任务记录本身、它的前置/后续连线以及绑定它的检查点都会成为失效引用，继续导出会让新档加载到不存在的任务。',
  };
}

function questEdgeFinding(path: string, ref: string, r: UnresolvedResolve): Finding {
  const base = questKeyFinding(path, ref, r);
  return {
    ...base,
    code: r.reason === 'ambiguous' ? 'quest-ref-ambiguous' : 'quest-ref-missing',
    message: `引用路径 ${path} 指向任务「${ref}」，但该编号${r.reason === 'ambiguous' ? '存在多种可能映射' : '没有映射'}，连线无法安全改写：${base.message}`,
    impact: `任务链（前置/后续）在此处断裂。${base.impact}`,
  };
}

function checkpointKeyFinding(path: string, ref: string, r: UnresolvedResolve): Finding {
  if (r.reason === 'ambiguous') {
    return {
      code: 'checkpoint-id-ambiguous',
      severity: 'error',
      path,
      refKind: 'checkpoint',
      ref,
      candidates: r.entry?.candidates,
      message: `检查点编号「${ref}」在 v3 有多个可能去向：${(r.entry?.candidates ?? []).join('、')}`,
      impact: '检查点无法唯一改名，进度快照可能挂到错误的检查点。',
    };
  }
  return {
    code: 'checkpoint-id-missing',
    severity: 'error',
    path,
    refKind: 'checkpoint',
    ref,
    message: `检查点编号「${ref}」在 v3 映射中没有承接${r.entry?.note ? `：${r.entry.note}` : '（映射表中查无此编号）'}`,
    impact:
      '该检查点在新版已删除；检查点链（next）与存档读档定位会丢失这个落点。需要关卡组确认是丢弃还是改挂到其他检查点。',
  };
}

function checkpointEdgeFinding(path: string, ref: string, r: UnresolvedResolve): Finding {
  const base = checkpointKeyFinding(path, ref, r);
  return {
    ...base,
    code: r.reason === 'ambiguous' ? 'checkpoint-ref-ambiguous' : 'checkpoint-ref-missing',
    message: `检查点链路径 ${path} 指向「${ref}」，但该检查点编号${r.reason === 'ambiguous' ? '映射不唯一' : '已无映射'}，链向引用无法改写。`,
    impact: `检查点顺序链在此断开。${base.impact}`,
  };
}

function itemMissingFinding(path: string, ref: string, context: string): Finding {
  return {
    code: 'item-ref-missing',
    severity: 'error',
    path,
    refKind: 'item',
    ref,
    message: `${context}引用的道具编号「${ref}」在版本映射表中没有条目。`,
    impact:
      '该道具无法转到新版编号；若原样写入新档会形成失效道具引用。该档标记为待人工核对，不导出为成功升版档。',
  };
}

/* ---------------- 阶段一：v1 -> v2（背包堆栈化 + 道具合并） ---------------- */

export function migrateV1ToV2(v1: SaveV1, maps: Maps, options: { stackSlots?: number } = {}): StageOutcome {
  const rewrites: RewriteRecord[] = [];
  const findings: Finding[] = [];

  const itemMap = maps.item12;
  const capacity = options.stackSlots ?? itemMap.backpack?.stackSlots ?? 20;

  const itemTarget = (id: string): { to: string; rule: string } | null => {
    const entry = itemMap.items.find((m) => m.from === id);
    return entry ? { to: entry.to, rule: entry.rule ?? 'rename' } : null;
  };

  // 按目标道具聚合来源数量，保持目标首次出现顺序。
  interface GroupBuilder {
    target: string;
    sources: Array<{ itemId: string; count: number }>;
    total: number;
  }
  const groupOrder: string[] = [];
  const groups = new Map<string, GroupBuilder>();
  const unmapped: InventoryReconciliation['unmapped'] = [];

  const addToGroup = (target: string, sourceId: string, count: number) => {
    let g = groups.get(target);
    if (!g) {
      g = { target, sources: [], total: 0 };
      groups.set(target, g);
      groupOrder.push(target);
    }
    g.sources.push({ itemId: sourceId, count });
    g.total += count;
  };

  for (const [itemId, count] of Object.entries(v1.inventory)) {
    const mapped = itemTarget(itemId);
    if (!mapped) {
      findings.push(itemMissingFinding(`inventory.${itemId}`, itemId, '背包'));
      unmapped.push({ itemId, count });
      addToGroup(itemId, itemId, count); // 保守原样保留，供对账与候选档使用
      continue;
    }
    rewrites.push({
      kind: 'inventory-item',
      path: `inventory.${itemId}`,
      from: itemId,
      to: mapped.to,
      rule: mapped.rule,
    });
    addToGroup(mapped.to, itemId, count);
  }

  // 合并 -> 按单堆上限拆堆 -> 在总堆位内分配；放不下的数量进入待领取。
  const placedStacksAll: Stack[] = [];
  const reconciliations: InventoryReconciliation['groups'] = [];
  const overflowClaims: PendingClaim[] = [];
  let slotsLeft = capacity;
  let overflowIndex = 0;

  for (const target of groupOrder) {
    const g = groups.get(target)!;
    const stackMax = Math.max(1, itemMap.targetCatalog?.[target]?.stackMax ?? DEFAULT_STACK_MAX);

    const plannedStacks: number[] = [];
    let rest = g.total;
    while (rest > 0) {
      const size = Math.min(stackMax, rest);
      plannedStacks.push(size);
      rest -= size;
    }

    const placedStacks: Stack[] = [];
    let placedQuantity = 0;
    let pendingQuantity = 0;
    for (const size of plannedStacks) {
      if (slotsLeft > 0) {
        const stack = { id: target, count: size };
        placedStacks.push(stack);
        placedStacksAll.push(stack);
        slotsLeft -= 1;
        placedQuantity += size;
      } else {
        pendingQuantity += size;
      }
    }

    let pendingClaimId: string | undefined;
    if (pendingQuantity > 0) {
      overflowIndex += 1;
      pendingClaimId = `pc-overflow-${overflowIndex}`;
      overflowClaims.push({
        id: pendingClaimId,
        itemId: target,
        count: pendingQuantity,
        reason: 'merge_overflow',
        detail: {
          totalBefore: g.total,
          stackMax,
          plannedStacks,
          placedQuantity,
          stackSlotsCapacity: capacity,
          sources: g.sources,
        },
      });
    }

    reconciliations.push({
      targetItemId: target,
      targetName: itemMap.targetCatalog?.[target]?.name,
      sources: g.sources,
      totalBefore: g.total,
      stackMax,
      plannedStacks,
      placedStacks,
      placedQuantity,
      pendingQuantity,
      pendingClaimId,
      conservationOk: placedQuantity + pendingQuantity === g.total,
    });
  }

  // 旧待领记录（邮件附件等）随版本迁入 pendingClaims，编号同步改写，不占背包堆位。
  const carriedPending: InventoryReconciliation['carriedPending'] = [];
  const carriedClaims: PendingClaim[] = [];
  (v1.pendingRewards ?? []).forEach((p, i) => {
    const mapped = itemTarget(p.itemId);
    const target = mapped?.to ?? p.itemId;
    if (!mapped) {
      findings.push(itemMissingFinding(`pendingRewards[${i}].itemId`, p.itemId, '待领记录'));
    } else {
      rewrites.push({
        kind: 'pending-item',
        path: `pendingRewards[${i}].itemId`,
        from: p.itemId,
        to: target,
        rule: 'rename',
      });
    }
    const id = p.id ?? `pc-carried-${i + 1}`;
    carriedPending.push({ id, itemId: target, count: p.amount });
    carriedClaims.push({
      id,
      itemId: target,
      count: p.amount,
      reason: p.reason ?? 'carried_pending',
      source: p.source,
    });
  });

  // 任务奖励中的道具编号在本阶段同步改写（任务/检查点编号本阶段不变）。
  const questsOut: SaveV1['quests'] = {};
  for (const [qid, q] of Object.entries(v1.quests)) {
    const qq = { ...q };
    if (Array.isArray(q.rewards)) {
      qq.rewards = q.rewards.map((r, i) => {
        if (r.kind !== 'item') return r;
        const mapped = itemTarget(r.itemId);
        const path = `quests.${qid}.rewards[${i}].itemId`;
        if (!mapped) {
          findings.push(itemMissingFinding(path, r.itemId, '任务奖励'));
          return r;
        }
        rewrites.push({ kind: 'reward-item', path, from: r.itemId, to: mapped.to, rule: mapped.rule });
        return { ...r, itemId: mapped.to };
      });
    }
    questsOut[qid] = qq;
  }

  const quantityBefore = Object.values(v1.inventory).reduce((a, b) => a + b, 0);
  const quantityInBag = reconciliations.reduce((a, g) => a + g.placedQuantity, 0);
  const quantityOverflowPending = overflowClaims.reduce((a, c) => a + c.count, 0);
  const quantityCarriedPending = carriedPending.reduce((a, c) => a + c.count, 0);

  const reconciliation: InventoryReconciliation = {
    capacity,
    groups: reconciliations,
    unmapped,
    carriedPending,
    quantityBefore,
    quantityInBag,
    quantityOverflowPending,
    quantityCarriedPending,
    quantityConserved: quantityInBag + quantityOverflowPending === quantityBefore,
  };

  const { pendingRewards: _droppedPendingRewards, ...rest } = v1;
  const save2: SaveV2 = {
    ...rest,
    formatVersion: 2,
    inventory: { capacity, stacks: placedStacksAll },
    quests: questsOut,
    checkpoints: v1.checkpoints,
    pendingClaims: [...carriedClaims, ...overflowClaims],
    migration: {
      tool: TOOL_NAME,
      mapSetId: itemMap.mapSetId,
      upgradedFrom: 1,
      upgradedTo: 2,
      stages: [{ from: 1, to: 2 }],
    },
  };

  return { from: 1, to: 2, save: save2, rewrites, findings, reconciliation };
}

/* ---------------- 阶段二：v2 -> v3（任务/检查点编号重整） ---------------- */

export function migrateV2ToV3(v2: SaveV2, maps: Maps): StageOutcome {
  const rewrites: RewriteRecord[] = [];
  const findings: Finding[] = [];
  const questMap = maps.quest23;
  const itemMap = maps.item23;

  const mapItemId = (id: string, path: string, kind: RewriteRecord['kind']): string => {
    const entry = itemMap.items.find((m) => m.from === id);
    if (!entry) {
      findings.push(itemMissingFinding(path, id, kind === 'stack-item' ? '背包堆栈' : '记录'));
      return id;
    }
    rewrites.push({ kind, path, from: id, to: entry.to, rule: 'rename' });
    return entry.to;
  };

  const mapQuestRef = (ref: string, path: string, kind: RewriteRecord['kind']): string => {
    const r = resolveQuestEntry(maps, ref);
    if (r.ok) {
      rewrites.push({ kind, path, from: ref, to: r.to, rule: 'rename' });
      return r.to;
    }
    findings.push(questEdgeFinding(path, ref, r));
    return ref;
  };

  const mapCheckpointRef = (ref: string, path: string): string => {
    const r = resolveCheckpointEntry(maps, ref);
    if (r.ok) {
      rewrites.push({ kind: 'checkpoint-next', path, from: ref, to: r.to, rule: 'rename' });
      return r.to;
    }
    findings.push(checkpointEdgeFinding(path, ref, r));
    return ref;
  };

  // 背包堆栈：只改编号，保留每一堆（包括同道具的多堆），绝不合并堆。
  const inventory = {
    capacity: v2.inventory.capacity,
    stacks: v2.inventory.stacks.map((s, i) => ({
      ...s,
      id: mapItemId(s.id, `inventory.stacks[${i}].id`, 'stack-item'),
    })),
  };

  const pendingClaims: PendingClaim[] = v2.pendingClaims.map((c, i) => ({
    ...c,
    itemId: mapItemId(c.itemId, `pendingClaims[${i}].itemId`, 'pending-item'),
  }));

  // 任务：键名、id 字段、prereq/next 互引、奖励道具编号。
  const questsOut: SaveV3['quests'] = {};
  for (const [key, q] of Object.entries(v2.quests)) {
    const keyPath = `quests.${key}`;
    let newKey = key;
    const keyResolve = resolveQuestEntry(maps, key);
    if (keyResolve.ok) {
      newKey = keyResolve.to;
      rewrites.push({ kind: 'quest-id', path: keyPath, from: key, to: newKey, rule: 'rename' });
    } else {
      findings.push(questKeyFinding(keyPath, key, keyResolve));
    }

    const qq = { ...q };
    if (typeof qq.id === 'string' && qq.id === key) {
      qq.id = newKey;
      if (keyResolve.ok) {
        rewrites.push({ kind: 'quest-id-field', path: `${keyPath}.id`, from: key, to: newKey, rule: 'rename' });
      }
    } else if (typeof qq.id === 'string') {
      const idResolve = resolveQuestEntry(maps, qq.id);
      if (idResolve.ok) {
        rewrites.push({ kind: 'quest-id-field', path: `${keyPath}.id`, from: qq.id, to: idResolve.to, rule: 'rename' });
        qq.id = idResolve.to;
      } else {
        findings.push(questKeyFinding(`${keyPath}.id`, qq.id, idResolve));
      }
    }

    if (typeof qq.prereq === 'string' && qq.prereq) {
      qq.prereq = mapQuestRef(qq.prereq, `${keyPath}.prereq`, 'quest-prereq');
    }
    if (typeof qq.next === 'string' && qq.next) {
      qq.next = mapQuestRef(qq.next, `${keyPath}.next`, 'quest-next');
    }
    if (Array.isArray(qq.rewards)) {
      qq.rewards = qq.rewards.map((r, i) =>
        r.kind === 'item'
          ? { ...r, itemId: mapItemId(r.itemId, `${keyPath}.rewards[${i}].itemId`, 'reward-item') }
          : r,
      );
    }
    questsOut[newKey] = qq;
  }

  // 检查点：自身编号、绑定任务、检查点链 next。
  const checkpointsOut: SaveV3['checkpoints'] = v2.checkpoints.map((cp, i) => {
    const base = `checkpoints[${i}]`;
    let newId = cp.id;
    const idResolve = resolveCheckpointEntry(maps, cp.id);
    if (idResolve.ok) {
      newId = idResolve.to;
      rewrites.push({ kind: 'checkpoint-id', path: `${base}.id`, from: cp.id, to: newId, rule: 'rename' });
    } else {
      findings.push(checkpointKeyFinding(`${base}.id`, cp.id, idResolve));
    }
    const newQuestId = mapQuestRef(cp.questId, `${base}.questId`, 'checkpoint-quest');
    const newNext =
      typeof cp.next === 'string' && cp.next ? mapCheckpointRef(cp.next, `${base}.next`) : (cp.next ?? null);
    return { ...cp, id: newId, questId: newQuestId, next: newNext };
  });

  const prevMeta = v2.migration;
  const save3: SaveV3 = {
    ...v2,
    formatVersion: LATEST_VERSION,
    inventory,
    quests: questsOut,
    checkpoints: checkpointsOut,
    pendingClaims,
    migration: {
      tool: TOOL_NAME,
      mapSetId: questMap.mapSetId,
      upgradedFrom: prevMeta?.upgradedFrom ?? 2,
      upgradedTo: LATEST_VERSION,
      stages: [...(prevMeta?.stages ?? []), { from: 2, to: 3 }],
    },
  };

  return { from: 2, to: 3, save: save3, rewrites, findings };
}

/* ---------------- 最新版存档引用审计（幂等再跑） ---------------- */

function auditV3(save: SaveV3, maps: Maps): Finding[] {
  const findings: Finding[] = [];
  const knownQuestIds = new Set<string>();
  for (const e of maps.quest23.quests) {
    if (e.kind === 'rename' && e.to) knownQuestIds.add(e.to);
    for (const c of e.candidates ?? []) knownQuestIds.add(c);
  }
  const knownCheckpointIds = new Set(
    maps.quest23.checkpoints.filter((e) => e.kind === 'rename' && e.to).map((e) => e.to as string),
  );
  const knownItemIds = new Set(maps.item23.items.map((e) => e.to));

  const auditQuestRef = (ref: unknown, path: string) => {
    if (typeof ref !== 'string' || !ref) return;
    if (!knownQuestIds.has(ref)) {
      findings.push({
        code: 'latest-broken-ref',
        severity: 'error',
        path,
        refKind: 'quest',
        ref,
        message: `最新版存档中的任务编号「${ref}」不在 v3 任务编号表内。`,
        impact: '该引用指向不存在的任务，存档可能无法正常加载任务链。',
      });
    }
  };
  const auditCheckpointRef = (ref: unknown, path: string) => {
    if (typeof ref !== 'string' || !ref) return;
    if (!knownCheckpointIds.has(ref)) {
      findings.push({
        code: 'latest-broken-ref',
        severity: 'error',
        path,
        refKind: 'checkpoint',
        ref,
        message: `最新版存档中的检查点编号「${ref}」不在 v3 检查点编号表内。`,
        impact: '检查点链或读档落点失效。',
      });
    }
  };
  const auditItemRef = (ref: unknown, path: string) => {
    if (typeof ref !== 'string' || !ref) return;
    if (!knownItemIds.has(ref)) {
      findings.push({
        code: 'latest-broken-ref',
        severity: 'error',
        path,
        refKind: 'item',
        ref,
        message: `最新版存档中的道具编号「${ref}」不在 v3 道具编号表内。`,
        impact: '背包/奖励/待领取记录中存在失效道具引用。',
      });
    }
  };

  for (const [key, q] of Object.entries(save.quests)) {
    auditQuestRef(key, `quests.${key}`);
    if (typeof q.id === 'string') auditQuestRef(q.id, `quests.${key}.id`);
    auditQuestRef(q.prereq, `quests.${key}.prereq`);
    auditQuestRef(q.next, `quests.${key}.next`);
    (q.rewards ?? []).forEach((r, i) => {
      if (r.kind === 'item') auditItemRef(r.itemId, `quests.${key}.rewards[${i}].itemId`);
    });
  }
  save.checkpoints.forEach((cp, i) => {
    auditCheckpointRef(cp.id, `checkpoints[${i}].id`);
    auditQuestRef(cp.questId, `checkpoints[${i}].questId`);
    auditCheckpointRef(cp.next, `checkpoints[${i}].next`);
  });
  save.inventory.stacks.forEach((s, i) => auditItemRef(s.id, `inventory.stacks[${i}].id`));
  save.pendingClaims.forEach((c, i) => auditItemRef(c.itemId, `pendingClaims[${i}].itemId`));
  return findings;
}

/* ---------------- 引擎入口 ---------------- */

export function createEngine(maps: Maps): Engine {
  return {
    maps,

    migrateV1ToV2(v1, options) {
      return migrateV1ToV2(v1, maps, options);
    },

    migrateV2ToV3(v2) {
      return migrateV2ToV3(v2, maps);
    },

    upgrade(raw, options = {}) {
      const version = detectVersion(raw);
      if (version === null) {
        const report = assembleReport({
          detectedVersion: null,
          source: raw,
          stages: [],
          mode: 'invalid',
          error: '无法识别存档版本：根节点必须是 JSON 对象，且 formatVersion 为 1、2 或 3。',
        });
        return { status: 'invalid', mode: 'invalid', report };
      }

      try {
        if (version === LATEST_VERSION) {
          const v3 = validateForVersion(raw, 3) as SaveV3;
          const auditFindings = auditV3(v3, maps);
          const report = assembleReport({
            detectedVersion: 3,
            source: v3,
            stages: [],
            mode: 'already-latest',
            extraFindings: auditFindings,
          });
          return { status: report.status, mode: 'already-latest', save: structuredClone(v3), report };
        }

        if (version === 2) {
          const v2 = validateForVersion(raw, 2) as SaveV2;
          const stage2 = migrateV2ToV3(v2, maps);
          const report = assembleReport({ detectedVersion: 2, source: v2, stages: [stage2] });
          return { status: report.status, mode: report.mode, save: stage2.save as SaveV3, report };
        }

        const v1 = validateForVersion(raw, 1) as SaveV1;
        const stage1 = migrateV1ToV2(v1, maps, { stackSlots: options.stackSlots });
        const stage2 = migrateV2ToV3(stage1.save as SaveV2, maps);
        const report = assembleReport({ detectedVersion: 1, source: v1, stages: [stage1, stage2] });
        return { status: report.status, mode: report.mode, save: stage2.save as SaveV3, report };
      } catch (err) {
        const message = err instanceof SaveValidationError ? err.message : (err as Error).stack ?? String(err);
        const report = assembleReport({
          detectedVersion: version,
          source: raw,
          stages: [],
          mode: 'invalid',
          error: message,
        });
        return { status: 'invalid', mode: 'invalid', report };
      }
    },
  };
}

export type { GapItem };
