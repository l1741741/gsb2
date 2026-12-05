import type { ClothSpec, HangerSpec, LinkSpec, PinSpec, Vec2 } from './types.ts';
import { add, distance, lerp, scale, sub } from './math.ts';
import {
  classifySweep,
  projectOutOfObstacle,
} from './collision.ts';
import { windAccelerationAt } from './wind.ts';
import { StabilityError } from './events.ts';
import type { BreakEvent } from './events.ts';

interface RuntimeLink {
  spec: LinkSpec;
  /** 当前是否仍然有效；断裂后恒为 false。 */
  intact: boolean;
  /** 已持续的过载时间（秒）。 */
  overstretchTime: number;
  /** 最近一次求解后的拉伸比，供调试渲染与测试读取。 */
  stretch: number;
}

interface RuntimePin {
  spec: PinSpec;
  /** 是否已被松开。 */
  released: boolean;
}

export interface EngineSnapshot {
  step: number;
  time: number;
  positions: Vec2[];
  /** 每条仍有效连接当前的拉伸比（当前长度 / 静止长度），调试渲染用。 */
  linkStretches: Record<string, number>;
  intactLinks: string[];
  brokenLinks: string[];
  releasedPins: number[];
  breakEvents: BreakEvent[];
}

/**
 * 纯确定性布料求解器。
 *
 * 设计要点：
 * - Verlet 积分 + 位置动力学（PBD）距离约束，固定步长 fixedDt；
 * - 断裂是单向状态并写入事件台账，重放不会重复断裂；
 * - 两级扫掠守卫：挂点路径在积分前检查，自由结点用约束求解后的真实
 *   扫掠段检查，发现整段穿过或过深刺入即报 StabilityError，
 *   避免高速挂架把帘子拖穿箱体后画出结点飞散；
 * - 不读取时钟、Math.random 或任何环境状态，给定输入逐位可复现。
 */
export class ClothEngine {
  readonly spec: ClothSpec;
  private stepIndex = 0;
  private currentTime = 0;
  private positions: Vec2[];
  private previous: Vec2[];
  private readonly links: RuntimeLink[];
  private readonly pins: RuntimePin[];
  /** hangerId -> 当前世界坐标（含关键帧插值与 moveHanger 覆盖）。 */
  private hangerPositions = new Map<string, Vec2>();
  /** hangerId -> 最近一次 moveHanger 覆盖；null 表示回到关键帧。 */
  private hangerOverride = new Map<string, Vec2 | null>();
  private readonly breakEvents: BreakEvent[] = [];
  /** 已经断裂过的连接 id，保证每条只记一次。 */
  private readonly brokenIds = new Set<string>();

  constructor(spec: ClothSpec) {
    this.spec = spec;
    this.positions = spec.nodes.map((point) => ({ ...point }));
    this.previous = spec.nodes.map((point) => ({ ...point }));
    this.links = spec.links.map((linkSpec) => ({
      spec: linkSpec,
      intact: true,
      overstretchTime: 0,
      stretch: 1,
    }));
    this.pins = spec.pins.map((pinSpec) => ({ spec: pinSpec, released: false }));
    for (const hanger of spec.hangers) {
      this.hangerPositions.set(hanger.id, this.evaluateHangerKeyframe(hanger, 0));
      this.hangerOverride.set(hanger.id, null);
    }
    this.applyPins();
  }

  get time(): number {
    return this.currentTime;
  }

  get step(): number {
    return this.stepIndex;
  }

  get dt(): number {
    return this.spec.solver.fixedDt;
  }

  /** 挂架当前世界坐标（渲染轨道与挂点用）。 */
  hangerPosition(hangerId: string): Vec2 {
    const pos = this.hangerPositions.get(hangerId);
    if (!pos) throw new RangeError(`未知挂架 ${hangerId}`);
    return { ...pos };
  }

  nodePosition(nodeId: number): Vec2 {
    return { ...this.positions[nodeId]! };
  }

  linkRuntime(linkId: string): RuntimeLink | undefined {
    return this.links.find((link) => link.spec.id === linkId);
  }

  isPinReleased(nodeId: number): boolean {
    return this.pins.some((pin) => pin.spec.nodeId === nodeId && pin.released);
  }

  /** 播放期输入：移动挂架。 */
  moveHanger(hangerId: string, pos: Vec2): void {
    if (!this.hangerPositions.has(hangerId)) throw new RangeError(`未知挂架 ${hangerId}`);
    if (!Number.isFinite(pos.x) || !Number.isFinite(pos.y)) throw new TypeError('挂架坐标必须是有限数');
    this.hangerOverride.set(hangerId, { ...pos });
    this.hangerPositions.set(hangerId, { ...pos });
  }

  /** 播放期输入：松开挂点（幂等）。 */
  releasePin(nodeId: number): void {
    const pin = this.pins.find((candidate) => candidate.spec.nodeId === nodeId);
    if (!pin) throw new RangeError(`结点 ${nodeId} 没有挂点`);
    pin.released = true;
  }

  snapshot(): EngineSnapshot {
    const linkStretches: Record<string, number> = {};
    for (const link of this.links) {
      if (link.intact) linkStretches[link.spec.id] = link.stretch;
    }
    return {
      step: this.stepIndex,
      time: this.currentTime,
      positions: this.positions.map((point) => ({ ...point })),
      linkStretches,
      intactLinks: this.links.filter((link) => link.intact).map((link) => link.spec.id),
      brokenLinks: this.links.filter((link) => !link.intact).map((link) => link.spec.id),
      releasedPins: this.pins.filter((pin) => pin.released).map((pin) => pin.spec.nodeId),
      breakEvents: this.breakEvents.map((event) => ({ ...event })),
    };
  }

  /** 推进一个固定步。time 是该步结束后的播放时刻。 */
  advanceStep(time: number): void {
    const dt = this.dt;
    this.updateHangers(time);
    this.guardPins(time);
    // 记录本步起点，求解后用真实扫掠段（而非无约束预测段）检查穿透。
    const stepStart = this.positions.map((point) => ({ ...point }));
    this.integrate(time, dt);
    this.solveConstraints(dt);
    this.applyPins();
    this.guardSolvedState(time, stepStart);
    this.stepIndex += 1;
    this.currentTime = time;
  }
  private evaluateHangerKeyframe(hanger: HangerSpec, time: number): Vec2 {
    const frames = hanger.keyframes;
    if (time <= frames[0]!.time) return { ...frames[0]!.pos };
    const last = frames[frames.length - 1]!;
    if (time >= last.time) return { ...last.pos };
    for (let index = 0; index < frames.length - 1; index += 1) {
      const a = frames[index]!;
      const b = frames[index + 1]!;
      if (time >= a.time && time <= b.time) {
        const span = b.time - a.time;
        const t = span === 0 ? 0 : (time - a.time) / span;
        return lerp(a.pos, b.pos, t);
      }
    }
    return { ...last.pos };
  }

  private updateHangers(time: number): void {
    for (const hanger of this.spec.hangers) {
      const override = this.hangerOverride.get(hanger.id);
      if (override) {
        this.hangerPositions.set(hanger.id, { ...override });
      } else {
        this.hangerPositions.set(hanger.id, this.evaluateHangerKeyframe(hanger, time));
      }
    }
  }

  private pinWorldPosition(pin: PinSpec): Vec2 {
    const target = pin.target;
    if (target.kind === 'fixed') return { ...target.pos };
    const anchor = this.hangerPositions.get(target.hangerId)!;
    const offset = target.offset ?? { x: 0, y: 0 };
    return add(anchor, offset);
  }

  private applyPins(): void {
    for (const pin of this.pins) {
      if (pin.released) continue;
      this.positions[pin.spec.nodeId] = this.pinWorldPosition(pin.spec);
      // 同步上一帧位置，让被固定结点的隐含速度为 0，松开瞬间从静止开始。
      this.previous[pin.spec.nodeId] = { ...this.positions[pin.spec.nodeId]! };
    }
  }

  /**
   * 挂点路径前置守卫。
   *
   * 挂点由挂架轨道驱动，本步目标位置是确定的，因此在积分前直接检查
   * 「当前位置 -> 目标位置」扫掠段。整段穿出或过深刺入都意味着本步
   * 无法可靠求解，立即报告时刻与障碍。挂点不受自由结点位移上限约束。
   */
  private guardPins(time: number): void {
    const { nodeRadius, shallowPenetrationLimit } = this.spec.solver;
    const step = this.stepIndex + 1;
    for (const pin of this.pins) {
      if (pin.released) continue;
      const nodeId = pin.spec.nodeId;
      const start = this.positions[nodeId]!;
      const target = this.pinWorldPosition(pin.spec);
      if (!Number.isFinite(target.x) || !Number.isFinite(target.y)) {
        throw new StabilityError(`挂点结点 ${nodeId} 目标位置发散`, {
          time,
          step,
          reason: 'non-finite-position',
        });
      }
      for (const obstacle of this.spec.obstacles) {
        const verdict = classifySweep(start, target, obstacle, nodeRadius, shallowPenetrationLimit);
        if (verdict === 'tunnel') {
          throw new StabilityError(
            `挂点结点 ${nodeId} 在 t=${time.toFixed(4)}s 的扫掠路径整段穿过障碍 ${obstacle.id}`,
            { time, step, obstacleId: obstacle.id, reason: 'swept-tunneling' },
          );
        }
        if (verdict === 'deep') {
          throw new StabilityError(
            `挂点结点 ${nodeId} 在 t=${time.toFixed(4)}s 深刺入障碍 ${obstacle.id}，无法可靠纠正`,
            { time, step, obstacleId: obstacle.id, reason: 'deep-sweep-penetration' },
          );
        }
      }
    }
  }

  private integrate(time: number, dt: number): void {
    const { gravity, windSeed } = this.spec.solver;
    const wind = windAccelerationAt(this.spec.wind, time, windSeed);
    for (let nodeId = 0; nodeId < this.positions.length; nodeId += 1) {
      if (this.pins.some((pin) => pin.spec.nodeId === nodeId && !pin.released)) continue;
      const current = this.positions[nodeId]!;
      const last = this.previous[nodeId]!;
      const acceleration = { x: wind.x, y: gravity + wind.y };
      const next = {
        x: current.x + (current.x - last.x) + acceleration.x * dt * dt,
        y: current.y + (current.y - last.y) + acceleration.y * dt * dt,
      };
      this.previous[nodeId] = current;
      this.positions[nodeId] = next;
    }
  }

  private solveConstraints(dt: number): void {
    const { iterations, nodeRadius } = this.spec.solver;
    for (let iteration = 0; iteration < iterations; iteration += 1) {
      for (const link of this.links) {
        if (!link.intact) continue;
        this.solveDistanceLink(link);
      }
      for (let nodeId = 0; nodeId < this.positions.length; nodeId += 1) {
        if (this.isPinned(nodeId)) continue;
        this.resolveCollisions(nodeId, nodeRadius);
      }
    }
    this.measureLinks(dt);
  }

  private solveDistanceLink(link: RuntimeLink): void {
    const { a, b, restLength } = link.spec;
    const posA = this.positions[a]!;
    const posB = this.positions[b]!;
    const delta = sub(posB, posA);
    const currentLength = Math.hypot(delta.x, delta.y);
    if (currentLength === 0) return;
    const massA = this.spec.masses[a]!;
    const massB = this.spec.masses[b]!;
    const totalMass = massA + massB;
    const weightA = this.isPinned(a) ? 0 : massA / totalMass;
    const weightB = this.isPinned(b) ? 0 : massB / totalMass;
    const difference = (currentLength - restLength) / currentLength;
    const correction = scale(delta, difference);
    if (!this.isPinned(a)) this.positions[a] = add(posA, scale(correction, weightA));
    if (!this.isPinned(b)) this.positions[b] = sub(posB, scale(correction, weightB));
  }

  private isPinned(nodeId: number): boolean {
    return this.pins.some((pin) => pin.spec.nodeId === nodeId && !pin.released);
  }

  private resolveCollisions(nodeId: number, nodeRadius: number): void {
    for (const obstacle of this.spec.obstacles) {
      // 每个障碍都基于上一个障碍投影后的最新位置，重叠障碍才能依次推出。
      this.positions[nodeId] = projectOutOfObstacle(this.positions[nodeId]!, obstacle, nodeRadius).position;
    }
  }

  private measureLinks(dt: number): void {
    for (const link of this.links) {
      if (!link.intact) continue;
      const { a, b, restLength, stretchLimit, breakAfter, id } = link.spec;
      const currentLength = distance(this.positions[a]!, this.positions[b]!);
      const stretch = currentLength / restLength;
      link.stretch = stretch;
      if (stretch >= stretchLimit) {
        link.overstretchTime += dt;
        if (link.overstretchTime >= breakAfter && !this.brokenIds.has(id)) {
          this.breakLink(link, stretch);
        }
      } else {
        link.overstretchTime = 0;
      }
    }
  }

  private breakLink(link: RuntimeLink, stretch: number): void {
    link.intact = false;
    this.brokenIds.add(link.spec.id);
    const event: BreakEvent = {
      type: 'break',
      time: this.currentTime + this.dt,
      step: this.stepIndex + 1,
      linkId: link.spec.id,
      stretch,
    };
    this.breakEvents.push(event);
  }

  /**
   * 求解后统一守卫。
   *
   * 此时结点位置已经过 PBD 约束与碰撞投影，用「本步起点 -> 最终位置」的
   * 真实扫掠段判定：
   * - 位移超上限：数值发散风险；
   * - tunnel：投影后仍在障碍另一侧，本步发生了穿透；
   * - deep：最终位置仍深刺障碍内部，投影无法可靠纠正；
   * - shallow/clear：正常接触或无接触。
   * 任一失败都带时刻与障碍 id，调用方据此停机，不绘制发散结果。
   */
  private guardSolvedState(time: number, stepStart: Vec2[]): void {
    const { nodeRadius, maxTravelPerStep, shallowPenetrationLimit } = this.spec.solver;
    const step = this.stepIndex + 1;
    for (let nodeId = 0; nodeId < this.positions.length; nodeId += 1) {
      const point = this.positions[nodeId]!;
      if (!Number.isFinite(point.x) || !Number.isFinite(point.y)) {
        throw new StabilityError(`结点 ${nodeId} 求解后出现非有限坐标`, {
          time,
          step,
          reason: 'non-finite-position',
        });
      }
      if (this.isPinned(nodeId)) continue;
      const start = stepStart[nodeId]!;
      const travel = distance(start, point);
      if (travel > maxTravelPerStep) {
        throw new StabilityError(
          `结点 ${nodeId} 单步位移 ${travel.toFixed(1)}px 超过上限 ${maxTravelPerStep}px`,
          { time, step, reason: 'travel-limit' },
        );
      }
      for (const obstacle of this.spec.obstacles) {
        const verdict = classifySweep(start, point, obstacle, nodeRadius, shallowPenetrationLimit);
        if (verdict === 'tunnel') {
          throw new StabilityError(
            `结点 ${nodeId} 在 t=${time.toFixed(4)}s 被拖穿障碍 ${obstacle.id} 到另一侧`,
            { time, step, obstacleId: obstacle.id, reason: 'swept-tunneling' },
          );
        }
        if (verdict === 'deep') {
          const depth = projectOutOfObstacle(point, obstacle, nodeRadius).penetration;
          throw new StabilityError(
            `结点 ${nodeId} 在 t=${time.toFixed(4)}s 深刺入障碍 ${obstacle.id}（深度 ${depth.toFixed(1)}px）`,
            { time, step, obstacleId: obstacle.id, reason: 'deep-penetration' },
          );
        }
      }
    }
  }
}
