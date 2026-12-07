/**
 * workshop-sim 公共类型定义。
 *
 * 设计约定：
 * - 时间单位为秒，输入事件按秒记录；同一秒内的外部事件以数组顺序为录入顺序。
 * - 所有数量均为非负有限数；样例与台账按整数数量核对。
 * - 本项目只使用可被 Node 类型擦除（type stripping）的 TypeScript 语法：
 *   不使用 enum / namespace / 参数属性，源码可直接 `node src/cli.ts` 运行。
 */

export type MaterialId = string;
export type RecipeId = string;
export type OrderId = string;
export type StationId = string;

/** 配方：每一轮生产消耗 inputs 中的整套耗材，产出 output，占用一个工位 duration 秒。 */
export interface Recipe {
  id: RecipeId;
  name?: string;
  /** 一轮耗材：物料 -> 数量（必须全部满足才能预留/开工） */
  inputs: Record<MaterialId, number>;
  /** 一轮成品 */
  output: { material: MaterialId; quantity: number };
  /** 单轮生产时长（秒） */
  duration: number;
}

/** 按秒记录的操作事件 */
export type SimEvent =
  | {
      t: number;
      type: 'order';
      orderId: OrderId;
      recipeId: RecipeId;
      /** 该订单包含的生产轮次（可多次生产） */
      quantity: number;
      note?: string;
    }
  | { t: number; type: 'cancel'; orderId: OrderId; note?: string }
  | { t: number; type: 'arrival'; materials: Record<MaterialId, number>; note?: string };

/** 推演输入 */
export interface SimInput {
  meta?: {
    name?: string;
    description?: string;
    author?: string;
  };
  /** 初始库存：物料 -> 实存数量 */
  initialStock: Record<MaterialId, number>;
  /** 工位数量（工位同质，编号 S1..Sn） */
  stations: number;
  recipes: Recipe[];
  events: SimEvent[];
}

/* ------------------------------ 台账与运行态 ------------------------------ */

export type LedgerPhase =
  | 'init'
  | 'complete'
  | 'event'
  | 'reserve'
  | 'dispatch'
  | 'system';

export type LedgerKind =
  | 'sim-start'
  | 'order-placed'
  | 'reservation-created'
  | 'reservation-blocked'
  | 'reservation-released'
  | 'production-start'
  | 'production-complete'
  | 'dispatch-wait'
  | 'order-cancel-requested'
  | 'order-cancelled'
  | 'order-completed'
  | 'arrival'
  | 'warning'
  | 'sim-end';

/** 某物料在一步操作中的余额变动 */
export interface MaterialDelta {
  material: MaterialId;
  /** 实存（onHand）变动量 */
  onHandDelta: number;
  /** 预留（reserved）变动量 */
  reservedDelta: number;
}

/** 某物料某时刻的三栏余额：实存 / 预留 / 可用（可用 = 实存 - 预留） */
export interface BalanceView {
  onHand: number;
  reserved: number;
  available: number;
}

export type BalanceMap = Record<MaterialId, BalanceView>;

/** 逐事件账的一行：一条不可变的状态变更/评估记录 */
export interface LedgerEntry {
  /** 全局台账序号，从 1 开始，按处理顺序严格递增 */
  seq: number;
  /** 发生秒 */
  t: number;
  /** 同一秒处理阶段 */
  phase: LedgerPhase;
  kind: LedgerKind;
  /** 短标题 */
  title: string;
  /** 中文说明，写明因果链与稳定排序依据 */
  message: string;
  orderId?: OrderId;
  recipeId?: RecipeId;
  stationId?: StationId;
  /** 订单的第几轮（1-based） */
  round?: number;
  /** 本步涉及的物料变动（未列出的物料本步不变） */
  deltas?: MaterialDelta[];
  /** 本步之后全部物料的余额快照 */
  balances: BalanceMap;
  /** 结构化细节，供 JSON 反查 */
  detail?: Record<string, unknown>;
}

/** 订单状态机：
 * waiting   —— 下一轮尚未凑齐/未持有预留，等待物料变化后重评；
 * ready     —— 下一轮整套耗材已预留，等待空闲工位；
 * producing —— 某一轮正在工位上（该轮料已在开工时扣减）；
 * completed —— 全部轮次完工；
 * cancelled —— 已取消（若取消时在制一轮，则该轮完工收尾后才进入此态）。
 */
export type OrderStatus = 'waiting' | 'ready' | 'producing' | 'completed' | 'cancelled';

export interface MissingMaterial {
  material: MaterialId;
  need: number;
  onHand: number;
  reserved: number;
  available: number;
  short: number;
}

export interface BlockReason {
  /** 最近一次评估秒 */
  at: number;
  trigger: string;
  missing: MissingMaterial[];
  /** 若同配方更早订单先抢走整套预留，记录其订单号 */
  contentionWinnerId?: OrderId;
  summary: string;
}

/** 一次生产轮次的实际工位记录 */
export interface RunRecord {
  orderId: OrderId;
  recipeId: RecipeId;
  /** 第几轮，1-based */
  round: number;
  stationId: StationId;
  start: number;
  end: number;
}

export interface StatusHistoryItem {
  t: number;
  status: OrderStatus;
  note: string;
  ledgerSeq: number;
}

/** 引擎内部订单运行态 */
export interface OrderState {
  id: OrderId;
  /** 下单先后序号（按 (秒, 录入下标) 排序后从 1 分配），FIFO 派工依据 */
  seq: number;
  recipeId: RecipeId;
  quantity: number;
  placedAt: number;
  /** 在输入 events 数组中的下标（同一秒的稳定 tie-break） */
  eventIndex: number;
  status: OrderStatus;
  /** 已完工轮数 */
  completedRounds: number;
  cancelRequestedAt?: number;
  cancelledAt?: number;
  /** 当前在制轮次 */
  currentRun?: RunRecord;
  /** 全部已开工/已完工轮次记录 */
  runs: RunRecord[];
  /** 当前下一轮持有的整套预留（物料 -> 数量）；仅 ready 态存在 */
  reservation?: Record<MaterialId, number>;
  blockedReason?: BlockReason;
  /** 推演中观察到的争料胜出订单（一旦在某次重评中确定即固化，供终态反查） */
  contentionWinnerId?: OrderId;
  history: StatusHistoryItem[];
}

export interface StationState {
  id: StationId;
  index: number;
  current?: RunRecord;
}

/* -------------------------------- 报告结构 -------------------------------- */

export interface MaterialBalanceRow {
  material: MaterialId;
  initial: number;
  arrivals: number;
  produced: number;
  consumed: number;
  /** 预留新增（预留锁定） */
  reservedAdded: number;
  /** 开工扣料时核减预留 */
  reservedConsumed: number;
  /** 取消等待预留时退回 */
  reservedReleased: number;
  finalOnHand: number;
  finalReserved: number;
  finalAvailable: number;
  /** 流量恒等式：期初 + 到货 + 完工产出 - 开工扣料 = 期末实存 */
  flowBalanced: boolean;
}

export interface OrderTimelineItem {
  seq: number;
  t: number;
  kind: LedgerKind;
  title: string;
  message: string;
}

export interface OrderReport {
  id: OrderId;
  seq: number;
  recipeId: RecipeId;
  recipeName?: string;
  quantity: number;
  placedAt: number;
  status: OrderStatus;
  completedRounds: number;
  cancelRequestedAt?: number;
  cancelledAt?: number;
  firstStartAt?: number;
  lastEndAt?: number;
  stations: StationId[];
  runs: RunRecord[];
  /** 反查结论：为什么没开始 / 进行到哪 / 为何取消 */
  reason: string;
  missing: MissingMaterial[];
  contentionWinnerId?: OrderId;
  timeline: OrderTimelineItem[];
}

export interface StationReport {
  id: StationId;
  /** 该工位承担的全部轮次，按开工时间排序 */
  runs: RunRecord[];
  /** 占用总秒数（各轮时长之和） */
  busySeconds: number;
}

export interface InvariantCheck {
  name: string;
  ok: boolean;
  detail: string;
}

export interface InvariantResult {
  ok: boolean;
  errors: string[];
  checks: InvariantCheck[];
}

/** 配方依赖环中的一条依赖边：配方 consumes 某物料，而该物料由 producerRecipeId 产出 */
export interface CycleEdge {
  fromRecipeId: RecipeId;
  consumesMaterial: MaterialId;
  producerRecipeId: RecipeId;
}

export interface CycleInfo {
  /** 环上的配方编号（输入中的配方 id），按依赖方向排列 */
  recipeIds: RecipeId[];
  edges: CycleEdge[];
  /** 环内配方互相供给的物料（环上配方的产出物料） */
  cycleMaterials: MaterialId[];
  /** 环内物料在输入中的期初+到货总量（外部注入） */
  externalSeedSupply: Record<MaterialId, number>;
  /** 期末环内物料实存 */
  finalCycleStock: Record<MaterialId, number>;
  /** 环内物料的环外产出配方（若有；这些配方可能成为破环来源，需另行排产） */
  outsideProducers: Record<MaterialId, RecipeId[]>;
  /** true = 互相依赖且没有任何可用原料/外部注入启动 */
  deadlocked: boolean;
  /** 受影响的、未完成的订单号 */
  affectedOrderIds: OrderId[];
  summary: string;
}

export interface BlockedOrderSummary {
  orderId: OrderId;
  seq: number;
  recipeId: RecipeId;
  placedAt: number;
  reason: string;
  missing: MissingMaterial[];
  contentionWinnerId?: OrderId;
}

export interface AnalysisResult {
  /** 配方依赖图中发现的全部有向环 */
  cycles: CycleInfo[];
  /** 被判定为死锁（环内无启动原料）的环 */
  deadlockedCycles: CycleInfo[];
  /** 终态仍未开工/未完成的订单及原因 */
  blockedOrders: BlockedOrderSummary[];
  notes: string[];
}

export interface OrderingPolicy {
  name: string;
  /** 同一秒内的稳定处理顺序（人类可读） */
  steps: string[];
  /** 排序键说明 */
  tieBreaks: string[];
}

export interface SimulationReport {
  tool: 'workshop-sim';
  version: string;
  inputName?: string;
  inputDescription?: string;
  policy: OrderingPolicy;
  /** 推演结束秒（最后一个被处理的事件/完工秒） */
  terminalTime: number;
  stationCount: number;
  materialOrder: MaterialId[];
  summary: {
    ordersTotal: number;
    ordersCompleted: number;
    ordersCancelled: number;
    ordersBlocked: number;
    ledgerEntries: number;
    deadlockedCycleCount: number;
  };
  materials: MaterialBalanceRow[];
  stations: StationReport[];
  orders: OrderReport[];
  ledger: LedgerEntry[];
  analysis: AnalysisResult;
  invariants: InvariantResult;
}
