/**
 * 存档升版工具的领域类型。
 *
 * 三个存档版本：
 * - v1：旧测试档。inventory 是扁平的 { 道具编号: 数量 }；任务/检查点使用旧编号。
 * - v2：背包重构后。inventory 变为 { capacity, stacks: [{ id, count }] } 堆栈模型；
 *        道具编号已经过合并/改名，但任务与检查点编号仍是旧体系。
 * - v3：最新版。任务/检查点编号重整，道具编号统一 item_ 前缀；
 *        新增 pendingClaims（待领取记录）承载合并溢出等无法直接入包的数量。
 */

export const LATEST_VERSION = 3;
export const MAP_SET_ID = 'gsb2-id-maps-2026-12';
export const TOOL_NAME = 'gsb2-save-upgrader';

export type QuestState = 'in_progress' | 'ready' | 'claimed' | (string & {});

export interface ItemReward {
  kind: 'item';
  itemId: string;
  amount: number;
}

export type Reward = ItemReward;

export interface QuestRecord {
  /** 通常与 quests 记录的 key 相同；迁移时会同步改写。 */
  id?: string;
  title?: string;
  /** in_progress=进行中；ready=进度已满待提交；claimed=奖励已领取 */
  state: QuestState;
  progress: number;
  target: number;
  /** 前置任务编号（任务链反向引用） */
  prereq?: string | null;
  /** 后续任务编号（任务链正向引用，与 prereq 互相指向） */
  next?: string | null;
  /** 奖励是否已经发放过 —— 幂等闸门，迁移绝不据此补发奖励 */
  rewardClaimed?: boolean;
  rewards?: Reward[];
  [key: string]: unknown;
}

export interface CheckpointRecord {
  id: string;
  name?: string;
  /** 该检查点绑定的任务编号 */
  questId: string;
  /** 到达检查点时任务进度快照 */
  progress?: number;
  /** 检查点之间的链向引用（任务点彼此引用） */
  next?: string | null;
  [key: string]: unknown;
}

/** v1 中可能存在的旧待领奖励（邮件/活动附件等） */
export interface PendingRewardV1 {
  id?: string;
  itemId: string;
  amount: number;
  reason?: string;
  source?: string;
}

/** v2/v3 的待领取记录 */
export interface PendingClaim {
  id: string;
  itemId: string;
  count: number;
  /** merge_overflow=道具合并后堆位不足；carried=旧待领记录迁入；其余为业务原因 */
  reason: string;
  source?: string;
  detail?: Record<string, unknown>;
}

export interface PlayerInfo {
  name?: string;
  level?: number;
  hp?: number;
  [key: string]: unknown;
}

export interface SaveV1 {
  game?: string;
  saveId?: string;
  formatVersion: 1;
  player: PlayerInfo;
  inventory: Record<string, number>;
  quests: Record<string, QuestRecord>;
  checkpoints: CheckpointRecord[];
  pendingRewards?: PendingRewardV1[];
  [key: string]: unknown;
}

export interface Stack {
  id: string;
  count: number;
}

export interface InventoryV2 {
  /** 背包材料栏总堆位数 */
  capacity: number;
  stacks: Stack[];
}

export interface MigrationStageMeta {
  from: number;
  to: number;
}

export interface MigrationMeta {
  tool: typeof TOOL_NAME;
  mapSetId: string;
  upgradedFrom: number;
  upgradedTo: number;
  stages: MigrationStageMeta[];
}

export interface SaveV2 {
  game?: string;
  saveId?: string;
  formatVersion: 2;
  player: PlayerInfo;
  inventory: InventoryV2;
  quests: Record<string, QuestRecord>;
  checkpoints: CheckpointRecord[];
  pendingClaims: PendingClaim[];
  migration?: MigrationMeta;
  [key: string]: unknown;
}

export interface SaveV3 {
  game?: string;
  saveId?: string;
  formatVersion: 3;
  player: PlayerInfo;
  inventory: InventoryV2;
  quests: Record<string, QuestRecord>;
  checkpoints: CheckpointRecord[];
  pendingClaims: PendingClaim[];
  migration: MigrationMeta;
  [key: string]: unknown;
}

/* ---------------- 映射表数据结构 ---------------- */

export interface ItemMapEntry {
  from: string;
  to: string;
  name?: string;
  rule?: 'rename' | 'merge';
  group?: string;
  note?: string;
}

export interface ItemCatalogEntry {
  name?: string;
  stackMax?: number;
}

export interface ItemMapFile {
  mapSetId: string;
  stage: { fromVersion: number; toVersion: number };
  description?: string;
  backpack?: { stackSlots?: number };
  items: ItemMapEntry[];
  targetCatalog?: Record<string, ItemCatalogEntry>;
}

export type QuestMapKind = 'rename' | 'split' | 'removed';

export interface QuestMapEntry {
  from: string;
  to?: string;
  kind: QuestMapKind;
  candidates?: string[];
  label?: string;
  note?: string;
}

export interface QuestMapFile {
  mapSetId: string;
  stage: { fromVersion: number; toVersion: number };
  description?: string;
  quests: QuestMapEntry[];
  checkpoints: QuestMapEntry[];
}

export interface Maps {
  item12: ItemMapFile;
  item23: ItemMapFile;
  quest23: QuestMapFile;
}

/* ---------------- 报告结构 ---------------- */

export type SaveStatus = 'migrated' | 'latest' | 'review_required' | 'invalid';

export type FindingSeverity = 'error' | 'warning';

export interface Finding {
  code: string;
  severity: FindingSeverity;
  /** 问题在存档中的定位路径，如 quests.q_tower.next */
  path: string;
  refKind: 'quest' | 'checkpoint' | 'item';
  ref: string;
  message: string;
  impact: string;
  candidates?: string[];
  resolvedTo?: string;
}

export interface RewriteRecord {
  kind:
    | 'inventory-item'
    | 'reward-item'
    | 'pending-item'
    | 'stack-item'
    | 'quest-id'
    | 'quest-id-field'
    | 'quest-prereq'
    | 'quest-next'
    | 'checkpoint-id'
    | 'checkpoint-quest'
    | 'checkpoint-next';
  path: string;
  from: string;
  to: string;
  rule: string;
  /** 发生在哪个相邻阶段，如 "1→2" / "2→3"；同一引用跨两阶段时会各留一条跳变记录。 */
  stage?: string;
}

export interface InventoryGroupReconciliation {
  targetItemId: string;
  targetName?: string;
  sources: Array<{ itemId: string; count: number }>;
  totalBefore: number;
  stackMax: number;
  /** 按单堆上限切出的理论堆尺寸，如 [10,10,10,6] */
  plannedStacks: number[];
  /** 实际放入背包的堆 */
  placedStacks: Stack[];
  placedQuantity: number;
  /** 因堆位不足进入待领取的数量 */
  pendingQuantity: number;
  pendingClaimId?: string;
  conservationOk: boolean;
}

export interface InventoryReconciliation {
  capacity: number;
  groups: InventoryGroupReconciliation[];
  unmapped: Array<{ itemId: string; count: number }>;
  carriedPending: Array<{ id: string; itemId: string; count: number }>;
  quantityBefore: number;
  quantityInBag: number;
  quantityOverflowPending: number;
  quantityCarriedPending: number;
  quantityConserved: boolean;
}

export interface GapItem {
  gapType:
    | 'unresolved-quest'
    | 'ambiguous-quest'
    | 'missing-quest'
    | 'unresolved-checkpoint'
    | 'ambiguous-checkpoint'
    | 'missing-checkpoint'
    | 'merge-overflow'
    | 'unmapped-item'
    | 'latest-broken-ref';
  subject: string;
  detail: string;
  impact: string;
}

export interface ReportSummary {
  detectedVersion: number | null;
  sourceQuests: number;
  sourceCheckpoints: number;
  sourceInventoryKinds: number;
  rewrites: number;
  errors: number;
  warnings: number;
  finalStacks: number;
  finalPendingClaims: number;
  quantityBefore: number;
  quantityInBag: number;
  quantityPending: number;
}

/** 不含输入文件信息的升版报告（引擎产出）。 */
export interface MigrationReport {
  tool: typeof TOOL_NAME;
  reportVersion: 1;
  detectedVersion: number | null;
  targetVersion: number;
  mode: 'migrate' | 'already-latest' | 'blocked' | 'invalid';
  status: SaveStatus;
  stages: MigrationStageMeta[];
  summary: ReportSummary;
  rewrites: RewriteRecord[];
  findings: Finding[];
  gaps: GapItem[];
  inventory?: InventoryReconciliation;
  error?: string;
}

/** 批处理中每个输入文件的完整结果（附带路径与写出信息）。 */
export interface FileResult {
  inputPath: string;
  displayName: string;
  baseName: string;
  report: MigrationReport;
  /** 可导出的最新版候选存档；review_required 时保留未解析原编号，仅用于核对，不写入 saves/。 */
  candidate?: SaveV3;
  savePath?: string;
  reportPath?: string;
  written: boolean;
}

export interface BatchSummary {
  total: number;
  migrated: number;
  latest: number;
  reviewRequired: number;
  invalid: number;
  savesWritten: number;
  reportsWritten: number;
}

export interface BatchOutcome {
  results: FileResult[];
  summary: BatchSummary;
  outDir?: string;
}
