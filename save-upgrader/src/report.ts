import { LATEST_VERSION, TOOL_NAME } from './types.ts';
import type {
  Finding,
  GapItem,
  InventoryReconciliation,
  MigrationReport,
  RewriteRecord,
  SaveStatus,
} from './types.ts';

/** 引擎单个迁移阶段的产出（engine.StageOutcome 的结构超集）。 */
export interface StageLike {
  from: number;
  to: number;
  save: unknown;
  rewrites: RewriteRecord[];
  findings: Finding[];
  reconciliation?: InventoryReconciliation;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function countSource(source: unknown, version: number | null) {
  let quests = 0;
  let checkpoints = 0;
  let inventoryKinds = 0;
  if (isPlainObject(source)) {
    if (isPlainObject(source.quests)) quests = Object.keys(source.quests).length;
    if (Array.isArray(source.checkpoints)) checkpoints = source.checkpoints.length;
    if (version === 1 && isPlainObject(source.inventory)) {
      inventoryKinds = Object.keys(source.inventory).length;
    } else if (isPlainObject(source.inventory) && Array.isArray(source.inventory.stacks)) {
      inventoryKinds = new Set(
        (source.inventory.stacks as Array<{ id?: unknown }>)
          .map((s) => (typeof s?.id === 'string' ? s.id : null))
          .filter((x): x is string => x !== null),
      ).size;
    }
  }
  return { quests, checkpoints, inventoryKinds };
}

function gapTypeForCode(code: string): GapItem['gapType'] {
  if (code.startsWith('ambiguous') || code === 'quest-id-ambiguous' || code === 'quest-ref-ambiguous') {
    return 'ambiguous-quest';
  }
  if (code === 'checkpoint-id-ambiguous' || code === 'checkpoint-ref-ambiguous') {
    return 'ambiguous-checkpoint';
  }
  if (code === 'checkpoint-id-missing' || code === 'checkpoint-ref-missing') return 'missing-checkpoint';
  if (code === 'latest-broken-ref') return 'latest-broken-ref';
  if (code === 'item-ref-missing' || code === 'item-mapping-missing') return 'unmapped-item';
  // quest-id-missing / quest-ref-missing 及其余
  return 'missing-quest';
}

/** 把发现项与对账溢出统一归纳为「缺口明细」，供关卡组逐条核对。 */
export function buildGaps(findings: Finding[], reconciliation?: InventoryReconciliation): GapItem[] {
  const gaps: GapItem[] = findings.map((f) => ({
    gapType: gapTypeForCode(f.code),
    subject: f.path,
    detail: f.message,
    impact: f.impact,
  }));

  for (const g of reconciliation?.groups ?? []) {
    if (g.pendingQuantity > 0) {
      gaps.push({
        gapType: 'merge-overflow',
        subject: `item:${g.targetItemId}`,
        detail:
          `合并来源 ${g.sources.map((s) => `${s.itemId}×${s.count}`).join(' + ')}，` +
          `合并总量 ${g.totalBefore}；单堆上限 ${g.stackMax}，理论拆堆 [${g.plannedStacks.join(', ')}]；` +
          `背包实际放入 ${g.placedQuantity}（${g.placedStacks.map((s) => `${s.count}`).join('+') || '空'}），` +
          `${g.pendingQuantity} 因堆位不足写入待领取记录 ${g.pendingClaimId ?? '(未编号)'}。`,
        impact:
          `总量守恒校验 ${g.conservationOk ? '通过' : '失败'}：背包 ${g.placedQuantity} + 待领取 ${g.pendingQuantity} = ${g.totalBefore}。` +
          '待领取数量不会丢失，玩家可在新版待领取/邮箱处取回；关卡组需确认该道具的领取入口已配置。',
      });
    }
    if (!g.conservationOk) {
      gaps.push({
        gapType: 'unmapped-item',
        subject: `item:${g.targetItemId}`,
        detail: `对账不平：来源总量 ${g.totalBefore}，放入 ${g.placedQuantity}，待领取 ${g.pendingQuantity}。`,
        impact: '迁移可能丢失或重复道具数量，必须人工排查。',
      });
    }
  }

  for (const u of reconciliation?.unmapped ?? []) {
    gaps.push({
      gapType: 'unmapped-item',
      subject: `item:${u.itemId}`,
      detail: `旧道具「${u.itemId}」×${u.count} 没有映射条目，工具按原编号保守保留。`,
      impact: '该编号在新版道具表中不存在，导出档会带失效引用，需补充映射后重跑。',
    });
  }

  return sortGaps(gaps);
}

export function sortFindings(findings: Finding[]): Finding[] {
  return [...findings].sort((a, b) =>
    (a.path + '|' + a.code + '|' + a.ref).localeCompare(b.path + '|' + b.code + '|' + b.ref),
  );
}

export function sortRewrites(rewrites: RewriteRecord[]): RewriteRecord[] {
  return [...rewrites].sort((a, b) =>
    (a.path + '|' + a.kind + '|' + a.from).localeCompare(b.path + '|' + b.kind + '|' + b.from),
  );
}

export function sortGaps(gaps: GapItem[]): GapItem[] {
  return [...gaps].sort((a, b) =>
    (a.gapType + '|' + a.subject + '|' + a.detail).localeCompare(b.gapType + '|' + b.subject + '|' + b.detail),
  );
}

export interface AssembleArgs {
  detectedVersion: number | null;
  source?: unknown;
  stages: StageLike[];
  mode?: MigrationReport['mode'];
  error?: string;
  extraFindings?: Finding[];
}

export function assembleReport(args: AssembleArgs): MigrationReport {
  const { detectedVersion, source, stages, error, extraFindings = [] } = args;
  const rewrites = stages.flatMap((s) =>
    s.rewrites.map((w) => ({ ...w, stage: `${s.from}→${s.to}` })),
  );
  const findings = sortFindings([...stages.flatMap((s) => s.findings), ...extraFindings]);
  const reconciliation = stages.map((s) => s.reconciliation).find((r): r is InventoryReconciliation => !!r);
  const finalStage = stages.length > 0 ? stages[stages.length - 1] : undefined;

  const hasError = findings.some((f) => f.severity === 'error');
  const mode: MigrationReport['mode'] = error ? 'invalid' : args.mode ?? (stages.length > 0 ? 'migrate' : 'invalid');
  let status: SaveStatus;
  if (error || mode === 'invalid') status = 'invalid';
  else if (mode === 'already-latest') status = hasError ? 'review_required' : 'latest';
  else status = hasError ? 'review_required' : 'migrated';

  const sourceCounts = countSource(source, detectedVersion);
  const finalSave = finalStage?.save as
    | { inventory?: { stacks?: unknown[] }; pendingClaims?: unknown[] }
    | undefined;

  const report: MigrationReport = {
    tool: TOOL_NAME,
    reportVersion: 1,
    detectedVersion,
    targetVersion: LATEST_VERSION,
    mode,
    status,
    stages: stages.map((s) => ({ from: s.from, to: s.to })),
    summary: {
      detectedVersion,
      sourceQuests: sourceCounts.quests,
      sourceCheckpoints: sourceCounts.checkpoints,
      sourceInventoryKinds: sourceCounts.inventoryKinds,
      rewrites: rewrites.length,
      errors: findings.filter((f) => f.severity === 'error').length,
      warnings: findings.filter((f) => f.severity === 'warning').length,
      finalStacks: Array.isArray(finalSave?.inventory?.stacks) ? (finalSave.inventory.stacks as unknown[]).length : 0,
      finalPendingClaims: Array.isArray(finalSave?.pendingClaims) ? (finalSave.pendingClaims as unknown[]).length : 0,
      quantityBefore: reconciliation?.quantityBefore ?? 0,
      quantityInBag: reconciliation?.quantityInBag ?? 0,
      quantityPending:
        (reconciliation?.quantityOverflowPending ?? 0) + (reconciliation?.quantityCarriedPending ?? 0),
    },
    rewrites: sortRewrites(rewrites),
    findings,
    gaps: buildGaps(findings, reconciliation),
    inventory: reconciliation,
    ...(error ? { error } : {}),
  };
  return report;
}
