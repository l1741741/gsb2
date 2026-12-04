/**
 * 刷怪推演引擎。
 *
 * 节拍处理顺序（每个 tick 固定不变，保证可复现）：
 *   1. 处理本节拍到期的敌人，先释放容量（同节拍多个敌人按 instanceId 顺序）；
 *   2. 处理等待队列：按最早计划时间优先，同时间按配置顺序；
 *   3. 处理本节拍新产生的刷怪请求（按 windows 配置顺序）；
 *   4. 记录各路线本节拍结束后的占用采样。
 */
import { Random } from './rng.ts';
import { assertValidConfig } from './validate.ts';
import type {
  CandidateDef,
  EnemyInstance,
  LimitSnapshot,
  OccupancySample,
  RejectReason,
  RouteDef,
  SimConfig,
  SimEvent,
  SimResult,
  SimStats,
} from './types.ts';

/** 等待中的刷怪请求。 */
interface PendingSpawn {
  /** 请求创建顺序，也是同一计划节拍下的配置顺序依据。 */
  order: number;
  routeId: string;
  windowId: string;
  candidateIds: string[];
  /** 最初计划节拍。 */
  originalTick: number;
  /** 当前计划节拍（每次延期向后推移）。 */
  plannedTick: number;
  deferCount: number;
}

/** 仍存活的敌人实例。 */
interface LiveEnemy extends EnemyInstance {}

interface CapacityCheck {
  candidate: CandidateDef;
  /** 组合包含的敌人实例总数。 */
  instanceCount: number;
  /** 组合需要的容量。 */
  requiredCapacity: number;
  limits: LimitSnapshot[];
  feasible: boolean;
}

export class SpawnSimulator {
  private readonly config: SimConfig;
  private readonly random: Random;
  private readonly routeById: Map<string, RouteDef>;
  private readonly candidateById: Map<string, CandidateDef>;
  private readonly enemyCapacity: Map<string, number>;
  private readonly enemyLifespan: Map<string, number>;

  private events: SimEvent[] = [];
  private occupancy: OccupancySample[] = [];
  private pending: PendingSpawn[] = [];
  private live: LiveEnemy[] = [];
  private nextSeq = 0;
  private nextInstanceId = 0;
  /** 每路线本节拍已经放出的敌人数。 */
  private spawnedThisTick = new Map<string, number>();
  private stats: SimStats = {
    spawned: 0,
    deferred: 0,
    abandoned: 0,
    expired: 0,
    spawnsByCandidate: {},
  };

  constructor(config: SimConfig) {
    this.config = assertValidConfig(config);
    this.random = new Random(this.config.seed);
    this.routeById = new Map(this.config.routes.map((route) => [route.id, route]));
    this.candidateById = new Map(this.config.candidates.map((candidate) => [candidate.id, candidate]));
    this.enemyCapacity = new Map(this.config.enemyTypes.map((type) => [type.id, type.capacity]));
    this.enemyLifespan = new Map(this.config.enemyTypes.map((type) => [type.id, type.lifespan]));
  }

  /** 执行完整推演；重复调用同配置同种子得到逐条相同的事件。 */
  run(): SimResult {
    this.events = [];
    this.occupancy = [];
    this.pending = [];
    this.live = [];
    this.nextSeq = 0;
    this.nextInstanceId = 0;
    this.stats = { spawned: 0, deferred: 0, abandoned: 0, expired: 0, spawnsByCandidate: {} };

    const windowsByTick = this.collectWindowsByTick();

    for (let tick = 0; tick < this.config.horizon; tick += 1) {
      this.spawnedThisTick = new Map();

      // 1) 同节拍到期先释放容量，再处理刷怪。
      this.expireEnemies(tick);

      // 2) 等待队列：最早计划时间优先，同时间按配置顺序。
      this.processPending(tick);

      // 3) 本节拍的新请求，按 windows 配置顺序产生与处理。
      const freshWindows = windowsByTick.get(tick) ?? [];
      for (const window of freshWindows) {
        const request: PendingSpawn = {
          order: this.nextSeq,
          routeId: window.routeId,
          windowId: window.id,
          candidateIds: [...window.candidates],
          originalTick: tick,
          plannedTick: tick,
          deferCount: 0,
        };
        this.evaluateRequest(request, tick);
      }

      // 4) 占用采样。
      this.sampleOccupancy(tick);
    }

    // 推演结束仍未放出的请求按放弃处理，原因与节拍内放弃一致。
    this.flushRemainingRequests();

    return {
      config: this.config,
      events: this.events,
      occupancy: this.occupancy,
      stats: this.stats,
    };
  }

  private collectWindowsByTick(): Map<number, TimeWindowDef[]> {
    const map = new Map<number, TimeWindowDef[]>();
    // windows 数组顺序即配置顺序；同节拍多窗口时保留该顺序。
    this.config.windows.forEach((window) => {
      for (let tick = window.from; tick <= window.to; tick += 1) {
        const list = map.get(tick) ?? [];
        list.push(window);
        map.set(tick, list);
      }
    });
    return map;
  }

  private isRouteClosed(routeId: string, tick: number): boolean {
    const route = this.routeById.get(routeId);
    if (!route) return false;
    return route.closures.some((range) => tick >= range.from && tick <= range.to);
  }

  private routeUsed(routeId: string): number {
    let used = 0;
    for (const enemy of this.live) {
      if (enemy.routeId === routeId) used += enemy.capacity;
    }
    return used;
  }

  private globalUsed(): number {
    let used = 0;
    for (const enemy of this.live) used += enemy.capacity;
    return used;
  }

  private expireEnemies(tick: number): void {
    const expiring = this.live
      .filter((enemy) => enemy.expireTick === tick)
      .sort((a, b) => a.instanceId - b.instanceId);
    if (expiring.length === 0) return;
    const expiringIds = new Set(expiring.map((enemy) => enemy.instanceId));
    this.live = this.live.filter((enemy) => !expiringIds.has(enemy.instanceId));
    for (const enemy of expiring) {
      this.pushEvent({
        kind: 'expire',
        tick,
        routeId: enemy.routeId,
        windowId: '',
        candidateId: null,
        plannedTick: enemy.spawnTick,
        deferCount: 0,
        enemies: [enemy],
        reason: null,
        limits: [],
      });
      this.stats.expired += 1;
    }
  }

  private processPending(tick: number): void {
    if (this.pending.length === 0) return;
    // 等待队列始终保持 (plannedTick, order) 排序。
    this.pending.sort((a, b) => a.plannedTick - b.plannedTick || a.order - b.order);
    const ready: PendingSpawn[] = [];
    const notReady: PendingSpawn[] = [];
    for (const request of this.pending) {
      if (request.plannedTick <= tick) ready.push(request);
      else notReady.push(request);
    }
    this.pending = notReady;
    for (const request of ready) {
      this.evaluateRequest(request, tick);
    }
  }

  private evaluateRequest(request: PendingSpawn, tick: number): void {
    // 超过最长等待时间：放弃。
    if (tick - request.originalTick > this.config.deferPolicy.maxWait) {
      this.abandon(request, tick, {
        code: 'max-wait-exceeded',
        message: `已等待 ${tick - request.originalTick} 拍，超过最长等待 ${this.config.deferPolicy.maxWait} 拍`,
      });
      return;
    }

    // 路线封闭：整体延期，不消耗随机数。
    if (this.isRouteClosed(request.routeId, tick)) {
      const route = this.routeById.get(request.routeId);
      const closure = route?.closures.find((range) => tick >= range.from && tick <= range.to);
      this.defer(request, tick, {
        code: 'route-closed',
        message: `路线 "${request.routeId}" 处于封闭区间 [${closure?.from}, ${closure?.to}]，节拍 ${tick} 无法放出`,
      });
      return;
    }

    // 评估每个候选的容量与每节拍放出数量限制。
    const checks = request.candidateIds.map((candidateId) =>
      this.checkCandidate(request, candidateId, tick),
    );
    const feasible = checks.filter((check) => check.feasible);

    if (feasible.length === 0) {
      // 优先报告“全是零权重”，否则汇总每个候选被哪条限制挡住。
      const positiveWeight = checks.some((check) => check.candidate.weight > 0);
      if (!positiveWeight) {
        this.defer(request, tick, {
          code: 'no-positive-weight',
          message: '该时段所有候选权重均为 0，无法进行带权选择',
        });
        return;
      }
      const allLimits = checks.flatMap((check) => check.limits);
      // 找出挡住全部候选的限制维度（全局/路线容量或每节拍速率）。
      const blockingScopes = [...new Set(allLimits.map((limit) => limit.scope))]
        .filter((scope) =>
          checks.every((check) => {
            const snapshot = check.limits.find((limit) => limit.scope === scope);
            return snapshot !== undefined && !snapshot.ok;
          }));
      const scope = blockingScopes[0] ?? checks[0].limits.find((limit) => !limit.ok)?.scope ?? '';
      const code = scope === 'global' ? 'global-capacity'
        : scope.startsWith('rate:') ? 'route-tick-rate'
        : 'route-capacity';
      const blocked = checks
        .map((check) => {
          const failed = check.limits.find((limit) => !limit.ok);
          return failed
            ? `${check.candidate.id}@${failed.scope}(${failed.used}+${failed.required}>${failed.limit})`
            : check.candidate.id;
        })
        .join('; ');
      this.defer(request, tick, {
        code,
        message: `无可用候选（按候选顺序）：${blocked}`,
        limits: allLimits.map((limit) => ({ ...limit })),
      });
      return;
    }

    // 带权选择只在存在可行候选时消耗随机数，选择范围与配置时段顺序一致。
    const weights = feasible.map((check) => check.candidate.weight);
    const chosen = feasible[this.random.pickWeighted(weights)];
    this.spawn(request, chosen, tick);
  }

  private checkCandidate(request: PendingSpawn, candidateId: string, tick: number): CapacityCheck {
    const candidate = this.candidateById.get(candidateId);
    if (!candidate) {
      // 校验阶段已保证引用存在，这里只是类型收窄。
      throw new Error(`内部错误：候选 "${candidateId}" 不存在`);
    }
    const limits: LimitSnapshot[] = [];
    let instanceCount = 0;
    let requiredCapacity = 0;
    for (const [typeId, count] of Object.entries(candidate.members)) {
      instanceCount += count;
      requiredCapacity += count * (this.enemyCapacity.get(typeId) ?? 0);
    }

    const globalLimit = this.config.globalCapacity;
    const globalUsed = this.globalUsed();
    limits.push({
      scope: 'global',
      limit: globalLimit,
      used: globalUsed,
      required: requiredCapacity,
      ok: globalUsed + requiredCapacity <= globalLimit,
    });

    const route = this.routeById.get(request.routeId);
    const routeLimit = route?.capacity ?? 0;
    const routeUsed = this.routeUsed(request.routeId);
    limits.push({
      scope: `route:${request.routeId}`,
      limit: routeLimit,
      used: routeUsed,
      required: requiredCapacity,
      ok: routeUsed + requiredCapacity <= routeLimit,
    });

    const rateLimit = this.config.maxSpawnsPerTickPerRoute;
    const rateUsed = this.spawnedThisTick.get(request.routeId) ?? 0;
    limits.push({
      scope: `rate:${request.routeId}`,
      limit: rateLimit,
      used: rateUsed,
      required: instanceCount,
      ok: rateUsed + instanceCount <= rateLimit,
    });

    return {
      candidate,
      instanceCount,
      requiredCapacity,
      limits,
      feasible: candidate.weight > 0 && limits.every((limit) => limit.ok),
    };
  }

  private spawn(request: PendingSpawn, check: CapacityCheck, tick: number): void {
    const enemies: EnemyInstance[] = [];
    for (const [typeId, count] of Object.entries(check.candidate.members)) {
      for (let i = 0; i < count; i += 1) {
        const lifespan = this.enemyLifespan.get(typeId) ?? 0;
        const enemy: LiveEnemy = {
          instanceId: this.nextInstanceId,
          typeId,
          routeId: request.routeId,
          spawnTick: tick,
          expireTick: tick + lifespan,
          capacity: this.enemyCapacity.get(typeId) ?? 0,
        };
        this.nextInstanceId += 1;
        enemies.push(enemy);
        this.live.push(enemy);
      }
    }
    this.spawnedThisTick.set(
      request.routeId,
      (this.spawnedThisTick.get(request.routeId) ?? 0) + check.instanceCount,
    );
    this.pushEvent({
      kind: 'spawn',
      tick,
      routeId: request.routeId,
      windowId: request.windowId,
      candidateId: check.candidate.id,
      plannedTick: request.originalTick,
      deferCount: request.deferCount,
      enemies,
      reason: null,
      limits: check.limits.map((limit) => ({ ...limit })),
    });
    this.stats.spawned += 1;
    this.stats.spawnsByCandidate[check.candidate.id] =
      (this.stats.spawnsByCandidate[check.candidate.id] ?? 0) + 1;
  }

  private defer(request: PendingSpawn, tick: number, reason: RejectReason): void {
    this.pushEvent({
      kind: 'defer',
      tick,
      routeId: request.routeId,
      windowId: request.windowId,
      candidateId: null,
      plannedTick: request.originalTick,
      deferCount: request.deferCount,
      enemies: [],
      reason,
      limits: [],
    });
    this.stats.deferred += 1;
    request.deferCount += 1;
    request.plannedTick = tick + this.config.deferPolicy.retryDelay;
    this.pending.push(request);
  }

  private abandon(request: PendingSpawn, tick: number, reason: RejectReason): void {
    this.pushEvent({
      kind: 'abandon',
      tick,
      routeId: request.routeId,
      windowId: request.windowId,
      candidateId: null,
      plannedTick: request.originalTick,
      deferCount: request.deferCount,
      enemies: [],
      reason,
      limits: [],
    });
    this.stats.abandoned += 1;
  }

  private flushRemainingRequests(): void {
    this.pending.sort((a, b) => a.plannedTick - b.plannedTick || a.order - b.order);
    for (const request of this.pending) {
      this.pushEvent({
        kind: 'abandon',
        tick: this.config.horizon,
        routeId: request.routeId,
        windowId: request.windowId,
        candidateId: null,
        plannedTick: request.originalTick,
        deferCount: request.deferCount,
        enemies: [],
        reason: {
          code: 'max-wait-exceeded',
          message: `推演在节拍 ${this.config.horizon} 结束，请求仍未获得放出机会`,
        },
        limits: [],
      });
      this.stats.abandoned += 1;
    }
    this.pending = [];
  }

  private sampleOccupancy(tick: number): void {
    for (const route of this.config.routes) {
      const routeEnemies = this.live.filter((enemy) => enemy.routeId === route.id);
      this.occupancy.push({
        tick,
        routeId: route.id,
        usedCapacity: routeEnemies.reduce((sum, enemy) => sum + enemy.capacity, 0),
        capacity: route.capacity,
        aliveCount: routeEnemies.length,
      });
    }
  }

  private pushEvent(partial: Omit<SimEvent, 'seq'>): void {
    this.events.push({ seq: this.nextSeq, ...partial });
    this.nextSeq += 1;
  }
}

/** 便捷入口：校验并执行一次推演。 */
export function simulate(config: SimConfig): SimResult {
  return new SpawnSimulator(config).run();
}
