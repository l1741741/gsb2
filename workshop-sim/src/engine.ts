/**
 * Workshop 排产推演引擎。
 *
 * 同一秒（同一时间戳 t）的处理顺序是本工具的核心契约，固定为：
 *
 *   P1 完工结算  ：所有 end===t 的轮次按 (开工时间 ↑, 下单序号 ↑, 轮次 ↑, 工位号 ↑) 排序，
 *                  逐个入库成品、释放工位、推进订单轮次；每结算一个完工立即重评预留。
 *   P2 外部事件  ：t 秒的输入事件严格按 events 数组下标顺序处理
 *                  （下单 / 取消 / 到货）；每个会改变余额或等待集合的动作后立即重评预留。
 *   P3 派工      ：把所有 ready（下一轮整套已预留）订单按下单序号 seq 升序，
 *                  依次分配给编号最小的空闲工位；开工即扣该轮耗材（实存与预留同步核减）。
 *
 * 预留语义：
 * - 等待订单只“预留”下一轮整套耗材：available = onHand - reserved 足够时一次性锁定，
 *   锁定只增加 reserved，不动 onHand；
 * - 开工时把该套预留转为消耗：onHand 与 reserved 同额核减（available 不变）；
 * - 等待中的预留被取消时全额退回（reserved 减少，available 恢复）；
 * - 生产中的那一轮已扣料，取消只登记，等该轮完工收尾后订单终止，不再排后续轮次。
 */
import type {
  SimInput,
  SimEvent,
  Recipe,
  LedgerEntry,
  LedgerKind,
  LedgerPhase,
  BalanceMap,
  MaterialDelta,
  OrderState,
  StationState,
  RunRecord,
  SimulationReport,
  OrderReport,
  MaterialBalanceRow,
  StationReport,
  MissingMaterial,
  OrderingPolicy,
} from './types.ts';
import { checkInvariants } from './invariants.ts';
import { analyzeDependencies } from './analyze.ts';

export const TOOL_VERSION = '1.0.0';

export const ORDERING_POLICY: OrderingPolicy = {
  name: '按秒事件驱动 · 同秒三阶段稳定排序',
  steps: [
    'P1 完工结算：end=t 的生产轮次先于一切外部事件结算，成品入实存、工位释放；每结算一条立即触发一次等待订单预留重评。',
    'P2 外部事件：t 秒的下单/取消/到货按输入 events 数组中的先后顺序逐条处理；每条动作引发余额或等待集合变化后，立即按订单下单序号升序重评所有 waiting 订单的整套预留。',
    'P3 工位派工：本秒所有余额变化与预留重评完成后，ready 订单按下单序号（先下单先派）升序，逐个分配给编号最小的空闲工位；未分到工位的 ready 订单保持预留排队并记 dispatch-wait。',
  ],
  tieBreaks: [
    '同一秒多个完工：(开工时间 start 升序, 订单下单序号 seq 升序, 轮次 round 升序, 工位编号 S 升序)。',
    '同一秒多个外部事件：以输入 events 数组下标为准（数组顺序即策划录入顺序）。',
    '预留重评与派工的订单顺序：orderSeq 升序（按下单时间秒、再按同秒录入下标分配的唯一序号）。',
    '工位选择：工位编号 S1..Sn 的下标升序，总是取第一个空闲工位。',
    '台账序号 seq：按上述处理顺序全局递增，是“先发生哪一步”的最终凭据。',
  ],
};

export class SimValidationError extends Error {}

interface MaterialFlow {
  initial: number;
  arrivals: number;
  produced: number;
  consumed: number;
  reservedAdded: number;
  reservedConsumed: number;
  reservedReleased: number;
}

/** 输入校验：返回错误信息列表（空数组表示通过）。 */
export function validateSimInput(input: unknown): string[] {
  const errors: string[] = [];
  if (typeof input !== 'object' || input === null) return ['输入必须是 JSON 对象'];
  const x = input as Record<string, unknown>;

  const stock = x.initialStock;
  if (typeof stock !== 'object' || stock === null || Array.isArray(stock)) {
    errors.push('initialStock 必须是 物料->数量 的对象');
  } else {
    for (const [m, q] of Object.entries(stock as Record<string, unknown>)) {
      if (typeof q !== 'number' || !Number.isFinite(q) || q < 0) {
        errors.push(`initialStock.${m} 数量必须是非负有限数，得到 ${String(q)}`);
      }
    }
  }

  if (!Number.isInteger(x.stations) || (x.stations as number) < 1) {
    errors.push(`stations 必须是 ≥1 的整数，得到 ${String(x.stations)}`);
  }

  const recipes = x.recipes;
  if (!Array.isArray(recipes) || recipes.length === 0) {
    errors.push('recipes 必须是非空数组');
  } else {
    const ids = new Set<string>();
    recipes.forEach((r, i) => {
      const p = r as Record<string, unknown>;
      const where = `recipes[${i}]`;
      if (typeof p.id !== 'string' || p.id.trim() === '') errors.push(`${where}.id 必须是非空字符串`);
      else if (ids.has(p.id)) errors.push(`配方编号重复：${p.id}`);
      else ids.add(p.id);
      if (typeof p.duration !== 'number' || !Number.isFinite(p.duration) || p.duration <= 0) {
        errors.push(`${where}(${String(p.id)}).duration 必须是正数秒`);
      }
      if (typeof p.inputs !== 'object' || p.inputs === null || Array.isArray(p.inputs)) {
        errors.push(`${where}(${String(p.id)}).inputs 必须是 物料->数量 的对象`);
      } else {
        for (const [m, q] of Object.entries(p.inputs as Record<string, unknown>)) {
          if (typeof q !== 'number' || !Number.isFinite(q) || q <= 0) {
            errors.push(`${where}(${String(p.id)}).inputs.${m} 用量必须是正数`);
          }
        }
      }
      const out = p.output as Record<string, unknown> | undefined;
      if (!out || typeof out.material !== 'string' || typeof out.quantity !== 'number' || !Number.isFinite(out.quantity) || out.quantity <= 0) {
        errors.push(`${where}(${String(p.id)}).output 必须包含 material 字符串与正数 quantity`);
      }
    });
  }

  const events = x.events;
  if (!Array.isArray(events)) {
    errors.push('events 必须是数组');
    return errors;
  }

  const orderTimes = new Map<string, number>();
  const orderSeen = new Set<string>();
  const recipeIds = new Set((Array.isArray(recipes) ? recipes : []).map((r) => (r as Recipe).id));

  events.forEach((ev, i) => {
    const e = ev as Record<string, unknown>;
    const where = `events[${i}]`;
    if (typeof e.t !== 'number' || !Number.isInteger(e.t) || e.t < 0) {
      errors.push(`${where}.t 必须是 ≥0 的整数秒，得到 ${String(e.t)}`);
      return;
    }
    if (e.type === 'order') {
      if (typeof e.orderId !== 'string' || e.orderId.trim() === '') errors.push(`${where} 缺少 orderId`);
      else if (orderSeen.has(e.orderId)) errors.push(`${where} 订单编号重复：${e.orderId}（每份订单唯一编号）`);
      else {
        orderSeen.add(e.orderId);
        orderTimes.set(e.orderId, e.t as number);
      }
      if (typeof e.recipeId !== 'string' || !recipeIds.has(e.recipeId)) {
        errors.push(`${where}(${String(e.orderId)}).recipeId=${String(e.recipeId)} 在 recipes 中不存在`);
      }
      if (!Number.isInteger(e.quantity) || (e.quantity as number) < 1) {
        errors.push(`${where}(${String(e.orderId)}).quantity 必须是 ≥1 的整数轮次`);
      }
    } else if (e.type === 'cancel') {
      if (typeof e.orderId !== 'string' || !orderSeen.has(e.orderId)) {
        errors.push(`${where} 取消事件引用了不存在的订单：${String(e.orderId)}`);
      } else if ((orderTimes.get(e.orderId) ?? Infinity) > (e.t as number)) {
        errors.push(`${where} 取消 ${e.orderId} 的时间早于下单时间`);
      }
    } else if (e.type === 'arrival') {
      if (typeof e.materials !== 'object' || e.materials === null || Array.isArray(e.materials)) {
        errors.push(`${where} arrival.materials 必须是 物料->数量 的对象`);
      } else {
        for (const [m, q] of Object.entries(e.materials as Record<string, unknown>)) {
          if (typeof q !== 'number' || !Number.isFinite(q) || q < 0) {
            errors.push(`${where} arrival.${m} 到货量必须是非负有限数`);
          }
        }
      }
    } else {
      errors.push(`${where}.type=${String(e.type)} 不是 order/cancel/arrival`);
    }
  });

  return errors;
}

function fmtNeed(entries: Array<[string, number]>): string {
  return entries.map(([m, q]) => `${m}×${q}`).join('、');
}

export function simulate(input: SimInput): SimulationReport {
  const errors = validateSimInput(input);
  if (errors.length > 0) throw new SimValidationError(`输入校验失败：\n- ${errors.join('\n- ')}`);
  return new Engine(input).run();
}

class Engine {
  private readonly input: SimInput;
  private readonly recipes = new Map<string, Recipe>();
  private readonly materialOrder: string[] = [];
  private readonly onHand = new Map<string, number>();
  private readonly reserved = new Map<string, number>();
  private readonly flow = new Map<string, MaterialFlow>();
  private readonly orders = new Map<string, OrderState>();
  private readonly stations: StationState[] = [];
  private readonly ledger: LedgerEntry[] = [];
  private orderSeq = 0;
  private ledgerSeq = 0;
  private t = 0;
  private terminalTime = 0;

  constructor(input: SimInput) {
    this.input = input;
    for (const r of input.recipes) this.recipes.set(r.id, r);

    for (const [m, q] of Object.entries(input.initialStock)) this.registerMaterial(m, q);
    for (const r of input.recipes) {
      for (const m of Object.keys(r.inputs)) this.registerMaterial(m, 0);
      this.registerMaterial(r.output.material, 0);
    }
    for (const e of input.events) {
      if (e.type === 'arrival') for (const m of Object.keys(e.materials)) this.registerMaterial(m, 0);
    }

    for (let i = 0; i < input.stations; i++) {
      this.stations.push({ id: `S${i + 1}`, index: i });
    }
  }

  private registerMaterial(m: string, initial: number): void {
    if (!this.materialOrder.includes(m)) this.materialOrder.push(m);
    if (!this.onHand.has(m)) this.onHand.set(m, 0);
    if (!this.reserved.has(m)) this.reserved.set(m, 0);
    if (!this.flow.has(m)) {
      this.flow.set(m, { initial: 0, arrivals: 0, produced: 0, consumed: 0, reservedAdded: 0, reservedConsumed: 0, reservedReleased: 0 });
    }
    if (initial !== 0) {
      this.onHand.set(m, (this.onHand.get(m) ?? 0) + initial);
      const f = this.flow.get(m)!;
      f.initial += initial;
    }
  }

  /* ------------------------------- 台账与余额 ------------------------------- */

  private snapshot(): BalanceMap {
    const out: BalanceMap = {};
    for (const m of this.materialOrder) {
      const oh = this.onHand.get(m) ?? 0;
      const r = this.reserved.get(m) ?? 0;
      out[m] = { onHand: oh, reserved: r, available: oh - r };
    }
    return out;
  }

  private log(init: {
    t?: number;
    phase: LedgerPhase;
    kind: LedgerKind;
    title: string;
    message: string;
    orderId?: string;
    recipeId?: string;
    stationId?: string;
    round?: number;
    deltas?: MaterialDelta[];
    detail?: Record<string, unknown>;
  }): LedgerEntry {
    const entry: LedgerEntry = {
      seq: ++this.ledgerSeq,
      t: init.t ?? this.t,
      phase: init.phase,
      kind: init.kind,
      title: init.title,
      message: init.message,
      balances: this.snapshot(),
      ...(init.orderId !== undefined ? { orderId: init.orderId } : {}),
      ...(init.recipeId !== undefined ? { recipeId: init.recipeId } : {}),
      ...(init.stationId !== undefined ? { stationId: init.stationId } : {}),
      ...(init.round !== undefined ? { round: init.round } : {}),
      ...(init.deltas !== undefined ? { deltas: init.deltas } : {}),
      ...(init.detail !== undefined ? { detail: init.detail } : {}),
    };
    this.ledger.push(entry);
    return entry;
  }

  private applyDeltas(deltas: MaterialDelta[]): void {
    for (const d of deltas) {
      const oh = (this.onHand.get(d.material) ?? 0) + d.onHandDelta;
      const r = (this.reserved.get(d.material) ?? 0) + d.reservedDelta;
      if (oh < 0) throw new Error(`余额为负：${d.material} 实存变为 ${oh}（台账序号 ${this.ledgerSeq + 1}）`);
      if (r < 0) throw new Error(`预留为负：${d.material} 预留变为 ${r}（台账序号 ${this.ledgerSeq + 1}）`);
      this.onHand.set(d.material, oh);
      this.reserved.set(d.material, r);
    }
  }

  private history(o: OrderState, status: OrderState['status'], note: string, entry: LedgerEntry): void {
    o.history.push({ t: entry.t, status, note, ledgerSeq: entry.seq });
  }

  /* --------------------------------- 主循环 --------------------------------- */

  run(): SimulationReport {
    const initialSummary = this.materialOrder.map((m) => `${m}×${this.onHand.get(m) ?? 0}`).join('、');
    this.log({
      t: 0,
      phase: 'init',
      kind: 'sim-start',
      title: '推演开始',
      message: `输入：${this.input.meta?.name ?? '未命名推演'}；工位 ${this.stations.length} 个（${this.stations.map((s) => s.id).join('、')}）；配方 ${this.recipes.size} 种；操作事件 ${this.input.events.length} 条。初始实存：${initialSummary || '无物料'}。`,
      detail: {
        stationIds: this.stations.map((s) => s.id),
        recipes: this.input.recipes.map((r) => r.id),
      },
    });

    // 事件按 (秒, 原数组下标) 稳定排序；同秒保留策划录入顺序。
    const timed = this.input.events
      .map((event, index) => ({ event, index }))
      .sort((a, b) => a.event.t - b.event.t || a.index - b.index);

    let cursor = 0;
    let guard = 0;
    while (true) {
      if (++guard > 1_000_000) throw new Error('推演步数超过安全上限，请检查输入是否产生异常时间循环');
      const nextEventT = cursor < timed.length ? timed[cursor].event.t : Number.POSITIVE_INFINITY;
      let nextCompleteT = Number.POSITIVE_INFINITY;
      for (const s of this.stations) {
        if (s.current) nextCompleteT = Math.min(nextCompleteT, s.current.end);
      }
      const t = Math.min(nextEventT, nextCompleteT);
      if (!Number.isFinite(t)) break;
      this.t = t;

      this.processCompletions(t);

      while (cursor < timed.length && timed[cursor].event.t === t) {
        this.processEvent(timed[cursor].event, timed[cursor].index);
        cursor++;
      }

      this.dispatch(t);
      this.terminalTime = t;
    }

    this.log({
      phase: 'system',
      kind: 'sim-end',
      title: '推演结束',
      message: `所有输入事件与已排产轮次均已处理，推演终止于 t=${this.terminalTime}。终态订单：完成 ${this.countByStatus('completed')}、取消 ${this.countByStatus('cancelled')}、等待缺料 ${this.countByStatus('waiting')}。`,
      detail: { terminalTime: this.terminalTime },
    });

    return this.buildReport();
  }

  private countByStatus(status: OrderState['status']): number {
    let n = 0;
    for (const o of this.orders.values()) if (o.status === status) n++;
    return n;
  }

  /* ------------------------------- P1 完工结算 ------------------------------ */

  private processCompletions(t: number): void {
    const due = this.stations
      .filter((s) => s.current && s.current.end === t)
      .map((s) => ({ station: s, run: s.current as RunRecord }))
      .sort((a, b) => {
        const oa = this.orders.get(a.run.orderId)!;
        const ob = this.orders.get(b.run.orderId)!;
        return (
          a.run.start - b.run.start ||
          oa.seq - ob.seq ||
          a.run.round - b.run.round ||
          a.station.index - b.station.index
        );
      });

    for (const { station, run } of due) this.settleCompletion(station, run);
  }

  private settleCompletion(station: StationState, run: RunRecord): void {
    station.current = undefined;
    const o = this.orders.get(run.orderId)!;
    const recipe = this.recipes.get(run.recipeId)!;
    const outM = recipe.output.material;
    const outQ = recipe.output.quantity;
    this.registerMaterial(outM, 0);
    this.onHand.set(outM, (this.onHand.get(outM) ?? 0) + outQ);
    this.flow.get(outM)!.produced += outQ;

    o.completedRounds += 1;
    o.currentRun = undefined;

    const completeEntry = this.log({
      t: run.end,
      phase: 'complete',
      kind: 'production-complete',
      title: '生产完工 · 成品入库',
      message: `P1 完工结算：工位 ${station.id} 完成订单 ${o.id} 第 ${run.round}/${o.quantity} 轮（配方 ${run.recipeId}，实际 ${run.start}→${run.end}，时长 ${recipe.duration}s）。成品 ${outM}×${outQ} 计入实存，工位 ${station.id} 释放为空。`,
      orderId: o.id,
      recipeId: o.recipeId,
      stationId: station.id,
      round: run.round,
      deltas: [{ material: outM, onHandDelta: outQ, reservedDelta: 0 }],
      detail: { start: run.start, end: run.end, output: { material: outM, quantity: outQ } },
    });
    this.history(o, 'producing', `第 ${run.round} 轮在 ${station.id} 完工`, completeEntry);

    if (o.cancelRequestedAt !== undefined) {
      o.status = 'cancelled';
      o.cancelledAt = run.end;
      const e = this.log({
        t: run.end,
        phase: 'complete',
        kind: 'order-cancelled',
        title: '取消生效（在制轮已完工）',
        message: `订单 ${o.id} 于 t=${o.cancelRequestedAt} 收到取消；当时第 ${run.round} 轮已在制，该轮耗材已在开工时扣减、成品已入库，按规则取消只影响后续轮次。订单于 t=${run.end} 终止，未再生产剩余 ${o.quantity - o.completedRounds} 轮。`,
        orderId: o.id,
        stationId: station.id,
        round: run.round,
      });
      this.history(o, 'cancelled', '在制轮完工后取消生效', e);
    } else if (o.completedRounds >= o.quantity) {
      o.status = 'completed';
      const e = this.log({
        t: run.end,
        phase: 'complete',
        kind: 'order-completed',
        title: '订单全部完成',
        message: `订单 ${o.id} 的 ${o.quantity} 轮生产全部完工（最后一轮在工位 ${station.id} 于 t=${run.end} 结束）。`,
        orderId: o.id,
        stationId: station.id,
        round: run.round,
      });
      this.history(o, 'completed', `全部 ${o.quantity} 轮完工`, e);
    } else {
      o.status = 'waiting';
      this.history(o, 'waiting', `第 ${run.round} 轮完工，进入第 ${o.completedRounds + 1} 轮预留评估`, completeEntry);
    }

    // 完工产出改变了物料余额，任何等待订单都要重评（含刚进入下一轮的本订单与其他订单）。
    this.reevaluate('完工产出后重评');
  }

  /* ------------------------------- P2 外部事件 ------------------------------ */

  private processEvent(event: SimEvent, eventIndex: number): void {
    switch (event.type) {
      case 'order':
        this.placeOrder(event, eventIndex);
        break;
      case 'cancel':
        this.applyCancel(event);
        break;
      case 'arrival':
        this.applyArrival(event);
        break;
    }
  }

  private placeOrder(e: Extract<SimEvent, { type: 'order' }>, eventIndex: number): void {
    const recipe = this.recipes.get(e.recipeId)!;
    const o: OrderState = {
      id: e.orderId,
      seq: ++this.orderSeq,
      recipeId: e.recipeId,
      quantity: e.quantity,
      placedAt: e.t,
      eventIndex,
      status: 'waiting',
      completedRounds: 0,
      runs: [],
      history: [],
    };
    this.orders.set(o.id, o);
    const entry = this.log({
      t: e.t,
      phase: 'event',
      kind: 'order-placed',
      title: '订单下达',
      message: `P2 外部事件：订单 ${e.orderId} 下达，配方 ${e.recipeId}${recipe.name ? `（${recipe.name}）` : ''}，共 ${e.quantity} 轮；分配下单序号 #${o.seq}（同秒按 events 数组下标 ${eventIndex} 定先后），进入等待并立即尝试预留第 1 轮整套耗材。${e.note ? ` 策划备注：${e.note}` : ''}`,
      orderId: o.id,
      recipeId: o.recipeId,
      detail: { quantity: e.quantity, orderSeq: o.seq, eventIndex, note: e.note },
    });
    this.history(o, 'waiting', '下单进入等待', entry);
    this.reevaluate('订单进入等待');
  }

  private applyCancel(e: Extract<SimEvent, { type: 'cancel' }>): void {
    const o = this.orders.get(e.orderId);
    if (!o) throw new SimValidationError(`取消事件引用了不存在的订单：${e.orderId}`);

    const requestEntry = this.log({
      t: e.t,
      phase: 'event',
      kind: 'order-cancel-requested',
      title: '收到取消请求',
      message: `P2 外部事件：收到对订单 ${o.id}（配方 ${o.recipeId}，已完工 ${o.completedRounds}/${o.quantity} 轮，当前状态 ${o.status}）的取消。${e.note ? ` 策划备注：${e.note}` : ''}`,
      orderId: o.id,
      recipeId: o.recipeId,
      detail: { note: e.note, statusAtCancel: o.status },
    });

    if (o.status === 'completed' || o.status === 'cancelled') {
      this.log({
        t: e.t,
        phase: 'event',
        kind: 'warning',
        title: '取消被忽略',
        message: `订单 ${o.id} 在取消到达时已是终态「${o.status}」，没有可取消的后续轮次或预留，该取消事件仅记录、不改变余额。`,
        orderId: o.id,
      });
      this.history(o, o.status, '终态订单收到取消，忽略', requestEntry);
      return;
    }

    o.cancelRequestedAt = e.t;

    if (o.status === 'ready' && o.reservation) {
      this.releaseReservation(o, '取消等待中的预留');
      o.status = 'cancelled';
      o.cancelledAt = e.t;
      const e2 = this.log({
        t: e.t,
        phase: 'event',
        kind: 'order-cancelled',
        title: '订单已取消 · 预留退回',
        message: `订单 ${o.id} 取消生效：其第 ${o.completedRounds + 1} 轮尚未开工，持有的整套预留已全额退回可用余额（见上一行预留退回账）；后续轮次全部取消，该单未占用任何工位。`,
        orderId: o.id,
        recipeId: o.recipeId,
      });
      this.history(o, 'cancelled', '等待中取消，预留全额退回', e2);
    } else if (o.status === 'waiting') {
      o.status = 'cancelled';
      o.cancelledAt = e.t;
      const e2 = this.log({
        t: e.t,
        phase: 'event',
        kind: 'order-cancelled',
        title: '订单已取消（无预留）',
        message: `订单 ${o.id} 在等待凑料期间被取消：它尚未持有任何预留、也未开工，因此没有物料需要退回。`,
        orderId: o.id,
        recipeId: o.recipeId,
      });
      this.history(o, 'cancelled', '凑料等待中取消', e2);
    } else {
      // producing：在制轮已扣料，完工时再收尾。
      this.history(o, 'producing', '取消已登记：在制轮完工后停止', requestEntry);
      this.log({
        t: e.t,
        phase: 'event',
        kind: 'warning',
        title: '取消将在本轮完工后生效',
        message: `订单 ${o.id} 有一轮正在工位 ${o.currentRun?.stationId ?? '?'} 生产（${o.currentRun?.start}→${o.currentRun?.end}），该轮耗材已扣减、不可退回；取消只影响后续轮次，本轮完工入库后订单终止。`,
        orderId: o.id,
        stationId: o.currentRun?.stationId,
        round: o.currentRun?.round,
      });
    }

    this.reevaluate('取消改变等待集合/退回预留后重评');
  }

  private applyArrival(e: Extract<SimEvent, { type: 'arrival' }>): void {
    const deltas: MaterialDelta[] = [];
    const parts: string[] = [];
    for (const [m, q] of Object.entries(e.materials)) {
      this.registerMaterial(m, 0);
      this.onHand.set(m, (this.onHand.get(m) ?? 0) + q);
      this.flow.get(m)!.arrivals += q;
      deltas.push({ material: m, onHandDelta: q, reservedDelta: 0 });
      parts.push(`${m}×${q}`);
    }
    this.log({
      t: e.t,
      phase: 'event',
      kind: 'arrival',
      title: '原料到货',
      message: `P2 外部事件：原料到货 ${parts.join('、')}，全部计入实存（可用余额同步增加）。${e.note ? ` 策划备注：${e.note}` : ''}`,
      deltas,
      detail: { materials: e.materials, note: e.note },
    });
    this.reevaluate('原料到货后重评');
  }

  /* ------------------------------- 预留重评 -------------------------------- */

  private reevaluate(trigger: string): void {
    const waiting = [...this.orders.values()]
      .filter((o) => o.status === 'waiting')
      .sort((a, b) => a.seq - b.seq);
    for (const o of waiting) this.tryReserve(o, trigger);
  }

  private tryReserve(o: OrderState, trigger: string): void {
    const recipe = this.recipes.get(o.recipeId)!;
    const needEntries = Object.entries(recipe.inputs).filter(([, q]) => q > 0);
    const missing: MissingMaterial[] = [];
    for (const [m, q] of needEntries) {
      const oh = this.onHand.get(m) ?? 0;
      const r = this.reserved.get(m) ?? 0;
      const available = oh - r;
      if (available < q) {
        missing.push({ material: m, need: q, onHand: oh, reserved: r, available, short: q - available });
      }
    }

    if (missing.length > 0) {
      // 争料标记：同配方、下单更早且已持有预留（ready）的订单即为抢得整套料的一方。
      const winner = [...this.orders.values()].find(
        (x) => x.status === 'ready' && x.recipeId === o.recipeId && x.seq < o.seq,
      );
      if (winner && o.contentionWinnerId === undefined) o.contentionWinnerId = winner.id;
      const contentionId = o.contentionWinnerId ?? winner?.id;
      const summary = `第 ${o.completedRounds + 1} 轮整套耗材未齐：${missing
        .map((m) => `${m.material} 需${m.need}/可用${m.available}（缺${m.short}）`)
        .join('；')}${contentionId ? `；同一秒重评时更早下单的 ${contentionId}（#${this.orders.get(contentionId)?.seq ?? '?'}）已先预留同配方整套料，本单争料落败` : ''}`;
      o.blockedReason = { at: this.t, trigger, missing, ...(contentionId ? { contentionWinnerId: contentionId } : {}), summary };
      this.log({
        t: this.t,
        phase: 'reserve',
        kind: 'reservation-blocked',
        title: '预留评估：材料未凑齐',
        message: `预留重评（触发：${trigger}）：订单 ${o.id}（#${o.seq}，配方 ${o.recipeId}，第 ${o.completedRounds + 1} 轮）不能预留——${summary}。订单不占工位，继续等待余额变化。`,
        orderId: o.id,
        recipeId: o.recipeId,
        round: o.completedRounds + 1,
        detail: { trigger, missing, contentionWinnerId: contentionId },
      });
      return;
    }

    const reservation: Record<string, number> = {};
    const deltas: MaterialDelta[] = [];
    for (const [m, q] of needEntries) {
      reservation[m] = q;
      deltas.push({ material: m, onHandDelta: 0, reservedDelta: q });
      this.flow.get(m)!.reservedAdded += q;
    }
    this.applyDeltas(deltas);
    o.reservation = reservation;
    o.status = 'ready';
    o.blockedReason = undefined;

    const entry = this.log({
      t: this.t,
      phase: 'reserve',
      kind: 'reservation-created',
      title: '整套耗材预留成功',
      message: `预留重评（触发：${trigger}）：订单 ${o.id}（#${o.seq}，配方 ${o.recipeId}，第 ${o.completedRounds + 1} 轮）的整套耗材 ${fmtNeed(needEntries)} 全部凑齐，按“整套原子预留”一次性锁定：实存不变、预留增加，可用余额相应冻结。订单进入 ready，等待 P3 派工。`,
      orderId: o.id,
      recipeId: o.recipeId,
      round: o.completedRounds + 1,
      deltas,
      detail: { trigger, need: Object.fromEntries(needEntries), round: o.completedRounds + 1 },
    });
    this.history(o, 'ready', `第 ${o.completedRounds + 1} 轮整套预留成功（${trigger}）`, entry);
  }

  private releaseReservation(o: OrderState, trigger: string): void {
    const res = o.reservation ?? {};
    const deltas: MaterialDelta[] = [];
    for (const [m, q] of Object.entries(res)) {
      deltas.push({ material: m, onHandDelta: 0, reservedDelta: -q });
      this.flow.get(m)!.reservedReleased += q;
    }
    this.applyDeltas(deltas);
    o.reservation = undefined;
    this.log({
      t: this.t,
      phase: 'reserve',
      kind: 'reservation-released',
      title: '预留取消并退回',
      message: `预留退回（触发：${trigger}）：订单 ${o.id} 持有的下一轮预留 ${fmtNeed(Object.entries(res))} 全部释放，reserved 核减、available 恢复，实存不变；退回后立即重评其他等待订单。`,
      orderId: o.id,
      recipeId: o.recipeId,
      deltas,
      detail: { released: res, trigger },
    });
  }

  /* -------------------------------- P3 派工 -------------------------------- */

  private dispatch(t: number): void {
    const ready = [...this.orders.values()]
      .filter((o) => o.status === 'ready')
      .sort((a, b) => a.seq - b.seq);
    const idle = this.stations.filter((s) => s.current === undefined).sort((a, b) => a.index - b.index);

    let stationCursor = 0;
    for (const o of ready) {
      const station = idle[stationCursor];
      if (!station) {
        this.log({
          t,
          phase: 'dispatch',
          kind: 'dispatch-wait',
          title: '已预留但暂无空闲工位',
          message: `P3 派工：订单 ${o.id}（#${o.seq}，配方 ${o.recipeId}）已持整套预留，但 t=${t} 时 ${this.stations.length} 个工位全部在制；按 FIFO 它在就绪队列中排队，下一个“完工释放工位”的处理时刻会优先（按序号）开工。`,
          orderId: o.id,
          recipeId: o.recipeId,
          detail: { readyOrderSeq: o.seq, idleStationCount: 0 },
        });
        continue;
      }
      stationCursor++;
      this.startRun(o, station, t);
    }
  }

  private startRun(o: OrderState, station: StationState, t: number): void {
    const recipe = this.recipes.get(o.recipeId)!;
    const needEntries = Object.entries(recipe.inputs).filter(([, q]) => q > 0);

    // 开工前再次核对预留与实存，杜绝重复分配/负数。
    for (const [m, q] of needEntries) {
      const r = this.reserved.get(m) ?? 0;
      const oh = this.onHand.get(m) ?? 0;
      if (r + 1e-9 < q) throw new Error(`订单 ${o.id} 开工时 ${m} 预留不足：预留 ${r} < 需求 ${q}`);
      if (oh + 1e-9 < q) throw new Error(`订单 ${o.id} 开工时 ${m} 实存不足：实存 ${oh} < 需求 ${q}`);
    }

    const deltas: MaterialDelta[] = [];
    for (const [m, q] of needEntries) {
      deltas.push({ material: m, onHandDelta: -q, reservedDelta: -q });
      this.flow.get(m)!.consumed += q;
      this.flow.get(m)!.reservedConsumed += q;
    }
    this.applyDeltas(deltas);

    const run: RunRecord = {
      orderId: o.id,
      recipeId: o.recipeId,
      round: o.completedRounds + 1,
      stationId: station.id,
      start: t,
      end: t + recipe.duration,
    };
    o.runs.push(run);
    o.currentRun = run;
    o.reservation = undefined;
    o.status = 'producing';
    station.current = run;

    const entry = this.log({
      t,
      phase: 'dispatch',
      kind: 'production-start',
      title: '开工 · 扣料上工位',
      message: `P3 派工：工位 ${station.id} 按下单先后 FIFO 接单——订单 ${o.id}（下单序号 #${o.seq}）第 ${run.round}/${o.quantity} 轮于 t=${t} 在 ${station.id} 开工，配方时长 ${recipe.duration}s，实际起止 ${run.start}→${run.end}。开工扣减该轮耗材 ${fmtNeed(needEntries)}：实存与预留同额核减，可用余额不变；该轮物料已从“预留”转为“在制消耗”，取消只影响后续轮次。`,
      orderId: o.id,
      recipeId: o.recipeId,
      stationId: station.id,
      round: run.round,
      deltas,
      detail: { start: run.start, end: run.end, duration: recipe.duration, orderSeq: o.seq, round: run.round },
    });
    this.history(o, 'producing', `第 ${run.round} 轮分配工位 ${station.id}，${run.start}→${run.end}`, entry);
  }

  /* -------------------------------- 报告装配 -------------------------------- */

  private buildReport(): SimulationReport {
    const materialRows: MaterialBalanceRow[] = this.materialOrder.map((m) => {
      const f = this.flow.get(m)!;
      const finalOnHand = this.onHand.get(m) ?? 0;
      const finalReserved = this.reserved.get(m) ?? 0;
      return {
        material: m,
        initial: f.initial,
        arrivals: f.arrivals,
        produced: f.produced,
        consumed: f.consumed,
        reservedAdded: f.reservedAdded,
        reservedConsumed: f.reservedConsumed,
        reservedReleased: f.reservedReleased,
        finalOnHand,
        finalReserved,
        finalAvailable: finalOnHand - finalReserved,
        flowBalanced: f.initial + f.arrivals + f.produced - f.consumed === finalOnHand,
      };
    });

    const orderReports: OrderReport[] = [...this.orders.values()]
      .sort((a, b) => a.seq - b.seq)
      .map((o) => this.buildOrderReport(o));

    const stations: StationReport[] = this.stations.map((s) => {
      const runs = orderReports
        .flatMap((o) => o.runs)
        .filter((r) => r.stationId === s.id)
        .sort((a, b) => a.start - b.start || a.round - b.round);
      return { id: s.id, runs, busySeconds: runs.reduce((sum, r) => sum + (r.end - r.start), 0) };
    });

    const invariants = checkInvariants({
      materialOrder: this.materialOrder,
      initialStock: this.input.initialStock,
      onHand: this.onHand,
      reserved: this.reserved,
      orders: [...this.orders.values()],
      ledger: this.ledger,
      materialRows,
    });

    const analysis = analyzeDependencies(this.input, materialRows, orderReports);

    return {
      tool: 'workshop-sim',
      version: TOOL_VERSION,
      ...(this.input.meta?.name ? { inputName: this.input.meta.name } : {}),
      ...(this.input.meta?.description ? { inputDescription: this.input.meta.description } : {}),
      policy: ORDERING_POLICY,
      terminalTime: this.terminalTime,
      stationCount: this.stations.length,
      materialOrder: [...this.materialOrder],
      summary: {
        ordersTotal: this.orders.size,
        ordersCompleted: this.countByStatus('completed'),
        ordersCancelled: this.countByStatus('cancelled'),
        ordersBlocked: this.countByStatus('waiting') + this.countByStatus('ready'),
        ledgerEntries: this.ledger.length,
        deadlockedCycleCount: analysis.deadlockedCycles.length,
      },
      materials: materialRows,
      stations,
      orders: orderReports,
      ledger: this.ledger,
      analysis,
      invariants,
    };
  }

  private buildOrderReport(o: OrderState): OrderReport {
    const recipe = this.recipes.get(o.recipeId);
    const timeline = this.ledger
      .filter((e) => e.orderId === o.id)
      .map((e) => ({ seq: e.seq, t: e.t, kind: e.kind, title: e.title, message: e.message }));

    const firstStartAt = o.runs.length > 0 ? Math.min(...o.runs.map((r) => r.start)) : undefined;
    const lastEndAt = o.runs.length > 0 ? Math.max(...o.runs.map((r) => r.end)) : undefined;
    const stationsUsed = [...new Set(o.runs.map((r) => r.stationId))].sort();

    let reason: string;
    const missing = o.blockedReason?.missing ?? [];
    if (o.status === 'completed') {
      reason = `订单已完成：${o.quantity} 轮全部生产入库，实际起止 ${firstStartAt ?? '?'}→${lastEndAt ?? '?'}，使用工位 ${stationsUsed.join('、') || '—'}。`;
    } else if (o.status === 'cancelled') {
      if (o.runs.length > 0) {
        reason = `订单已取消：取消请求于 t=${o.cancelRequestedAt} 到达，在制的第 ${o.runs.length} 轮已按规则扣料完工（最后结束 t=${lastEndAt}），其余 ${o.quantity - o.runs.length} 轮按取消规则不再生产；使用工位 ${stationsUsed.join('、')}。`;
      } else if (o.cancelledAt !== undefined) {
        const hadReservation = timeline.some((e) => e.kind === 'reservation-released');
        reason = `订单于 t=${o.cancelledAt} 被取消，从未开工、未占用工位${hadReservation ? '；其等待中的整套预留已全额退回物料账' : '（当时无预留）'}。`;
      } else {
        reason = '订单已取消。';
      }
    } else if (o.status === 'ready') {
      reason = `订单下一轮整套耗材已预留，但截至推演结束仍在等待空闲工位（已用工位：${stationsUsed.join('、') || '无'}）。`;
    } else {
      const b = o.blockedReason;
      const detail = b
        ? b.missing.map((m) => `${m.material} 需 ${m.need}、可用 ${m.available}（实存 ${m.onHand}/预留 ${m.reserved}），缺 ${m.short}`).join('；')
        : '尚无评估记录';
      const winnerId = o.contentionWinnerId ?? b?.contentionWinnerId;
      const contention = winnerId ? ` 争料：同配方且下单更早的 ${winnerId} 在同一次余额重评中先预留了同一整套耗材（详见台账轨迹中该单的预留成功行），本单因此未能预留。` : '';
      reason = `订单从未开始（t=${o.placedAt} 下单，下单序号 #${o.seq}）：${detail}。${contention} 最近一次评估 t=${b?.at ?? o.placedAt}（触发：${b?.trigger ?? '—'}）。`;
    }

    return {
      id: o.id,
      seq: o.seq,
      recipeId: o.recipeId,
      ...(recipe?.name ? { recipeName: recipe.name } : {}),
      quantity: o.quantity,
      placedAt: o.placedAt,
      status: o.status,
      completedRounds: o.completedRounds,
      ...(o.cancelRequestedAt !== undefined ? { cancelRequestedAt: o.cancelRequestedAt } : {}),
      ...(o.cancelledAt !== undefined ? { cancelledAt: o.cancelledAt } : {}),
      ...(firstStartAt !== undefined ? { firstStartAt } : {}),
      ...(lastEndAt !== undefined ? { lastEndAt } : {}),
      stations: stationsUsed,
      runs: o.runs.map((r) => ({ ...r })),
      reason,
      missing,
      ...(o.contentionWinnerId ?? o.blockedReason?.contentionWinnerId
        ? { contentionWinnerId: o.contentionWinnerId ?? o.blockedReason?.contentionWinnerId }
        : {}),
      timeline,
    };
  }
}
