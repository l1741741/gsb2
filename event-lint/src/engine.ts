import {
  activeRangesAt,
  clampOrWrap,
  enumerateCrossings,
  iterationAt,
  notifyAt,
  type Crossing,
} from './crossing.js';
import { lintAnimation, validateScenario } from './lint.js';
import type {
  ActiveState,
  Anomaly,
  AnimationDef,
  BlendCmd,
  Command,
  EventRecord,
  Observation,
  ObservationDiff,
  RangeEventDef,
  RecordCause,
  Report,
  ScenarioInput,
} from './types.js';

const DEFAULT_LAYER = 'main';
const EPS = 1e-9;

interface ActiveEntry {
  eventId: string;
  group: string;
  enteredSeq: number;
  iteration: number;
}

interface LayerRuntime {
  id: string;
  anim: AnimationDef;
  /** 解包播放头坐标 u = iteration * duration + localFrame。 */
  coord: number;
  rate: number;
  active: Map<string, ActiveEntry>;
  /** 已消费的边界键（iteration|eventId|phase），duplicate 判定依据。 */
  consumed: Set<string>;
  /** 已完成次数核对的迭代。 */
  sealedIterations: Set<number>;
  /** 因跳转被跳过、未完整播放的迭代，不参与每循环次数核对。 */
  abandonedIterations: Set<number>;
  role: 'old' | 'new' | null;
}

interface PendingBlend {
  oldLayer: LayerRuntime;
  newLayer: LayerRuntime;
  /** 混合窗口的主时钟起止帧。 */
  t0: number;
  t1: number;
  /** 组 id -> 归属配置（以新动画配置为准，缺失时回退旧动画）。 */
  policy: Map<string, { follow: 'old' | 'new'; switchAt: 'start' | 'end' }>;
}

interface PendingCrossing {
  layer: LayerRuntime;
  crossing: Crossing;
  reverse: boolean;
  role: 'old' | 'new';
  owner: 'old' | 'new' | null;
  suppressed: boolean;
  at: number;
  /** 本次推进开始前的解包坐标（loop 判定依据，收集时快照）。 */
  before: number;
}

/** 同刻同层事件的几何相位优先级：退出 -> 通知 -> 进入。 */
const PHASE: Record<Crossing['nominal'], number> = { exit: 0, fire: 1, enter: 2 };

interface ReconcileOptions {
  cause: RecordCause;
  owner: 'old' | 'new' | null;
  /** 对齐时是否触发落点上的通知（switch/blend/initial 触发，jump 不触发）。 */
  fireNotifies: boolean;
  /** 把落点边界标记为已消费（jump/initial 需要，避免后续经过被误判为正常首触发）。 */
  markConsumed: boolean;
  /** 混合期对齐时传入，用于按组归属压制非归属层效果。 */
  blend?: PendingBlend;
  note?: string;
}

function boundaryKey(iteration: number, eventId: string, effect: string): string {
  return `${iteration}|${eventId}|${effect}`;
}

/** 当前播放头所属迭代：非循环动画恒为 0（钳位到 duration 时也算第 0 迭代）。 */
function currentIterationOf(coord: number, duration: number, loop: boolean): number {
  if (!loop) return 0;
  return iterationAt(coord, duration);
}

export class Simulator {
  private readonly anims = new Map<string, AnimationDef>();
  private readonly layers = new Map<string, LayerRuntime>();
  private blend: PendingBlend | null = null;
  private masterFrame = 0;
  private seq = 0;
  private readonly records: EventRecord[] = [];
  private readonly snapshots: ActiveState[] = [];
  private readonly anomalies: Anomaly[] = [];
  private readonly masterFps: number;

  constructor(private readonly input: ScenarioInput) {
    this.masterFps = input.masterFps ?? 30;
    for (const anim of input.animations) this.anims.set(anim.id, anim);
  }

  run(): Report {
    const validation = validateScenario(this.input);
    if (!validation.ok) return this.emptyReport(validation.errors);

    const lint: Anomaly[] = [];
    for (const anim of this.input.animations) lint.push(...lintAnimation(anim));

    const initial = this.input.initial;
    const initialAnim = this.anims.get(initial.animation)!;
    const layer = this.createLayer(initial.layer ?? DEFAULT_LAYER, initialAnim, initial.frame ?? 0, initial.iteration ?? 0);
    this.layers.set(layer.id, layer);
    this.reconcile(layer, { cause: 'initial', owner: null, fireNotifies: true, markConsumed: true });
    this.snapshot();

    for (const cmd of this.input.commands) this.dispatch(cmd);
    for (const l of this.layers.values()) this.sealIteration(l, this.currentIteration(l));

    const stats = {
      executed: this.records.filter((r) => r.executed).length,
      skipped: this.records.filter((r) => r.classification === 'skipped').length,
      duplicate: this.records.filter((r) => r.classification === 'duplicate').length,
      reentry: this.records.filter((r) => r.classification === 'reentry').length,
      rangeActiveAtEnd: this.countActiveAtEnd(),
    };
    const report: Report = {
      tool: 'animation-event-lint',
      version: 1,
      masterFps: this.masterFps,
      generatedAt: null,
      scenario: {
        animations: this.input.animations.map((a) => ({
          id: a.id,
          fps: a.fps,
          durationFrames: a.durationFrames,
          loop: a.loop,
        })),
        commandCount: this.input.commands.length,
      },
      lint,
      records: this.records,
      activeTimeline: this.snapshots,
      anomalies: [...lint, ...this.anomalies],
      stats,
    };
    if (this.input.observations) {
      report.observationDiff = compareObservations(this.input.observations, this.records);
    }
    return report;
  }

  // ---------------------------------------------------------------- 指令分发

  private dispatch(cmd: Command): void {
    const layerId = cmd.layer ?? DEFAULT_LAYER;
    switch (cmd.t) {
      case 'advance':
        this.advance(layerId, cmd.frames);
        break;
      case 'rate':
        this.applyRate(layerId, cmd.rate);
        break;
      case 'jump':
        this.jump(layerId, cmd.animation, cmd.frame ?? 0, cmd.iteration);
        break;
      case 'switch':
        this.switch(layerId, cmd.animation, cmd.startFrame ?? 0, cmd.iteration ?? 0);
        break;
      case 'blend':
        this.startBlend(layerId, cmd);
        break;
      case 'stop':
        this.stopLayer(layerId);
        break;
    }
  }

  private applyRate(layerId: string, rate: number): void {
    // 混合期两层是同一条逻辑层，调速同时作用，避免新旧层局部时间漂移不一致。
    if (this.blend && (layerId === this.blend.oldLayer.id || layerId === DEFAULT_LAYER)) {
      this.blend.oldLayer.rate = rate;
      this.blend.newLayer.rate = rate;
      return;
    }
    this.requireLayer(layerId).rate = rate;
  }

  private advance(layerId: string, frames: number): void {
    const startMaster = this.masterFrame;
    this.masterFrame += frames;

    if (!this.blend) {
      const layer = this.requireLayer(layerId);
      this.advanceLayer(layer, frames * layer.rate, null, null, Math.abs(frames), startMaster);
      this.snapshot();
      return;
    }

    // 混合期：在交接时刻 t1 处切片。无论一次 advance 跨多少帧，
    // t1 之前的边界、t1 的交接、t1 之后的边界永远按这个固定次序落账。
    const blend = this.blend;
    const crossesHandoff = startMaster < blend.t1 - EPS && this.masterFrame >= blend.t1 - EPS;
    if (crossesHandoff) {
      const before = blend.t1 - startMaster;
      this.advanceBlend(blend, before, startMaster);
      this.handoff(blend);
      const after = this.masterFrame - blend.t1;
      if (after > EPS) {
        const kept = this.requireLayer(layerId);
        this.advanceLayer(kept, after * kept.rate, null, null, after, blend.t1);
      }
    } else if (this.masterFrame < blend.t1 - EPS) {
      this.advanceBlend(blend, frames, startMaster);
    } else {
      // 起点已在 t1 之后（理论上 handoff 会立即拆掉混合，这里做防御）。
      const layer = this.requireLayer(layerId);
      this.advanceLayer(layer, frames * layer.rate, null, null, Math.abs(frames), startMaster);
    }
    this.snapshot();
  }

  private advanceBlend(blend: PendingBlend, masterFrames: number, masterStart: number): void {
    const span = Math.abs(masterFrames);
    // 两层各自收集，再按真实主时钟时刻统一排序，杜绝同刻次序随帧步漂移。
    const pending = [
      ...this.collectCrossings(blend.oldLayer, masterFrames * blend.oldLayer.rate, 'old', blend, span, masterStart),
      ...this.collectCrossings(blend.newLayer, masterFrames * blend.newLayer.rate, 'new', blend, span, masterStart),
    ];
    const sealed = new Set<string>();
    for (const item of this.sortPending(pending)) {
      const { layer, crossing, reverse, role, owner, suppressed, at, before } = item;
      // 回绕核对在统一队列里补做（按层+推进起点迭代去重）。
      if (layer.anim.loop) {
        const playheadIter = Math.floor(before / layer.anim.durationFrames);
        const key = `${layer.id}:${playheadIter}`;
        const wrapped = reverse ? crossing.iteration < playheadIter : crossing.iteration > playheadIter;
        if (wrapped && !sealed.has(key)) {
          this.sealIteration(layer, playheadIter);
          sealed.add(key);
        }
      }
      this.applyCrossing(layer, crossing, reverse, role, owner, suppressed, at);
    }
  }

  private jump(layerId: string, animationId: string, frame: number, iteration?: number): void {
    if (this.blend && this.touchesBlend(layerId)) {
      // 跳转打断混合：旧层状态先可靠退出，新层扶正到原层 id。
      this.teardownBlend(this.blend, 'jump');
    }
    const existing = this.layers.get(layerId);
    const anim = this.anims.get(animationId)!;
    const it = iteration ?? 0;
    if (existing) {
      if (existing.anim.id !== animationId) {
        // jump 不回放退出动作：只留痕（executed=false），与 switch 的真实 exit 区分。
        this.exitAll(existing, 'jump', existing.role, '跳转到其他动画，旧持续状态对齐关闭（不回放）', false);
        existing.anim = anim;
        existing.active.clear();
      }
      existing.coord = clampOrWrap(it * anim.durationFrames + frame, anim.durationFrames, anim.loop);
      this.markAbandoned(existing);
      this.reseedConsumed(existing);
      existing.sealedIterations.clear();
      this.reconcile(existing, { cause: 'jump', owner: existing.role, fireNotifies: false, markConsumed: true });
    } else {
      const layer = this.createLayer(layerId, anim, frame, it);
      this.layers.set(layerId, layer);
      this.reconcile(layer, { cause: 'jump', owner: null, fireNotifies: false, markConsumed: true });
    }
    this.snapshot();
  }

  /**
   * 跳转后重建消费表：落点区间内事件的 enter 边界、落点上的通知帧标记为已消费，
   * 其余历史全部丢弃。这样既不会把落点对齐误报为重复，之后真实离开再重入时
   * 仍能正确识别为预期重入（reentry）。
   */
  private reseedConsumed(layer: LayerRuntime): void {
    layer.consumed.clear();
    const iteration = this.currentIteration(layer);
    for (const { event } of activeRangesAt(layer.anim, layer.coord)) {
      layer.consumed.add(boundaryKey(iteration, event.id, 'enter'));
    }
    for (const ev of notifyAt(layer.anim, layer.coord)) {
      layer.consumed.add(boundaryKey(iteration, ev.id, 'fire'));
    }
  }

  /**
   * 跳转（或跳到别的动画）会让当前迭代及落点之前的迭代无法完整播放，
   * 把它们标记为 abandoned，次数核对不再要求它们满足 firesPerLoop。
   */
  private markAbandoned(layer: LayerRuntime): void {
    const target = this.currentIteration(layer);
    for (let i = 0; i <= target; i += 1) layer.abandonedIterations.add(i);
  }

  private switch(layerId: string, animationId: string, frame: number, iteration: number): void {
    if (this.blend && this.touchesBlend(layerId)) this.teardownBlend(this.blend, 'switch');
    const existing = this.layers.get(layerId);
    const anim = this.anims.get(animationId)!;
    if (existing) {
      this.exitAll(existing, 'switch', existing.role, '无混合切换，旧动画持续状态立即退出');
      existing.anim = anim;
      existing.coord = iteration * anim.durationFrames + frame;
      existing.active.clear();
      existing.consumed.clear();
      existing.sealedIterations.clear();
      existing.abandonedIterations.clear();
      this.reconcile(existing, { cause: 'switch', owner: existing.role, fireNotifies: true, markConsumed: false });
    } else {
      const layer = this.createLayer(layerId, anim, frame, iteration);
      this.layers.set(layerId, layer);
      this.reconcile(layer, { cause: 'switch', owner: null, fireNotifies: true, markConsumed: false });
    }
    this.snapshot();
  }

  private startBlend(layerId: string, cmd: BlendCmd): void {
    const oldLayer = this.requireLayer(layerId);
    if (this.blend) this.teardownBlend(this.blend, 'switch');
    const newAnim = this.anims.get(cmd.animation)!;
    const newLayer = this.createLayer(`${layerId}::blend-in`, newAnim, cmd.startFrame ?? 0, cmd.iteration ?? 0, 'new');
    oldLayer.role = 'old';

    const policy = new Map<string, { follow: 'old' | 'new'; switchAt: 'start' | 'end' }>();
    const allGroups = new Set([...oldLayer.anim.groups.map((g) => g.id), ...newAnim.groups.map((g) => g.id)]);
    for (const groupId of allGroups) {
      const gNew = newAnim.groups.find((g) => g.id === groupId);
      const gOld = oldLayer.anim.groups.find((g) => g.id === groupId);
      const follow = gNew?.follow ?? gOld?.follow ?? 'old';
      const switchAt = gNew?.switchAt ?? gOld?.switchAt ?? 'end';
      policy.set(groupId, { follow, switchAt });
    }
    const t0 = this.masterFrame;
    const blend: PendingBlend = {
      oldLayer,
      newLayer,
      t0,
      t1: t0 + Math.max(0, cmd.blendFrames),
      policy,
    };
    this.blend = blend;
    this.layers.set(newLayer.id, newLayer);

    // T0 对齐：归属已是 new 的组立即生效；仍归 old 的组，新层上的 enter 压下留痕。
    this.reconcile(newLayer, { cause: 'blend', owner: 'new', fireNotifies: true, markConsumed: false, blend });
    if (blend.t1 <= t0 + EPS) this.handoff(blend);
    this.snapshot();
  }

  private handoff(blend: PendingBlend): void {
    // T1：follow=old 且 switchAt=end 的组把归属从旧层移交给新层。
    for (const [groupId, p] of blend.policy) {
      if (!(p.follow === 'old' && p.switchAt === 'end')) continue;
      const oldEntry = blend.oldLayer.active.get(groupId);
      if (oldEntry) {
        const oldEvent = blend.oldLayer.anim.events.find((e) => e.id === oldEntry.eventId);
        if (oldEvent && oldEvent.kind === 'range') {
          this.emit(blend.oldLayer, oldEvent, 'exit', 'blend', 'old', {
            classification: 'normal',
            iteration: oldEntry.iteration,
            note: '混合交接：旧层退出',
          });
        }
        blend.oldLayer.active.delete(groupId);
      }

      const newLayer = blend.newLayer;
      const alreadyOnNew = newLayer.active.has(groupId);
      const hit = activeRangesAt(newLayer.anim, newLayer.coord).find((r) => r.event.group === groupId);
      if (alreadyOnNew) {
        // T0 时新层就已建立该组状态（理论上 follow=old 不会走到，这里做防御），只换归属不重发。
        continue;
      }
      if (hit) {
        // 新层此刻落在有效区间：这是该组在新层的第一次真实开启。
        this.enterRange(newLayer, hit.event, hit.iteration, 'blend', 'new', '混合交接：新层接管', undefined, 'normal');
      }
      // 新层不在区间内：该组本就该是关闭态，什么都不做，等之后播放头真正越过 start 再 enter。
    }
    this.teardownBlend(blend, 'blend');
  }

  private teardownBlend(blend: PendingBlend, cause: RecordCause): void {
    // 旧层销毁前，仍挂在旧层、且归属仍是 old 的持续状态可靠退出；
    // 已在 T0 移交（follow=new）的组不属于旧层，不能在这里重复退出。
    // jump 打断只做状态对齐：退出留痕但 executed=false，与普通播放的 exit 区分开。
    const alignOnly = cause === 'jump' || cause === 'stop';
    for (const [groupId, entry] of [...blend.oldLayer.active]) {
      const p = blend.policy.get(groupId);
      const ownedByOld = !p || !(p.follow === 'new' && p.switchAt === 'start');
      if (!ownedByOld) continue;
      const ev = blend.oldLayer.anim.events.find((e) => e.id === entry.eventId);
      if (ev && ev.kind === 'range') {
        this.emit(blend.oldLayer, ev, 'exit', cause, 'old', {
          classification: alignOnly ? 'skipped' : 'normal',
          executed: !alignOnly,
          iteration: entry.iteration,
          note: alignOnly
            ? `${cause === 'jump' ? '跳转' : '停止'}打断混合，旧层状态对齐关闭，exit 不回放`
            : '混合窗口结束，旧层残留状态退出',
        });
      }
      blend.oldLayer.active.delete(groupId);
    }
    const keepId = blend.oldLayer.id;
    this.layers.delete(keepId);
    this.layers.delete(blend.newLayer.id);
    blend.newLayer.id = keepId;
    blend.newLayer.role = null;
    this.layers.set(keepId, blend.newLayer);
    if (this.blend === blend) this.blend = null;
  }

  private stopLayer(layerId: string): void {
    if (!this.layers.has(layerId) && !(this.blend && this.touchesBlend(layerId))) return;
    if (this.blend && this.touchesBlend(layerId)) this.teardownBlend(this.blend, 'stop');
    const current = this.layers.get(layerId);
    if (!current) return;
    this.exitAll(current, 'stop', current.role, '层停止，全部持续状态退出');
    this.layers.delete(layerId);
    this.snapshot();
  }

  private touchesBlend(layerId: string): boolean {
    return !!this.blend && (this.blend.oldLayer.id === layerId || this.blend.newLayer.id === layerId);
  }

  // ---------------------------------------------------------------- 层推进与边界处理

  /**
   * 收集一层在一次推进中跨过的全部边界。混合期两层分别收集后统一排序，
   * 保证同一主时钟时刻的跨层事件次序与帧步大小无关。
   */
  private collectCrossings(
    layer: LayerRuntime,
    localDelta: number,
    role: 'old' | 'new',
    blend: PendingBlend,
    masterSpan: number,
    masterStart: number,
  ): PendingCrossing[] {
    if (Math.abs(localDelta) < 1e-12) return [];
    const before = layer.coord;
    const next = clampOrWrap(before + localDelta, layer.anim.durationFrames, layer.anim.loop);
    if (Math.abs(next - before) < 1e-12) {
      layer.coord = next;
      return [];
    }
    const crossings = enumerateCrossings(layer.anim, before, next);
    const reverse = next < before;
    const playheadIter = this.currentIteration(layer);
    const out: PendingCrossing[] = [];
    for (const crossing of crossings) {
      const owner = this.resolveOwner(layer, crossing.event.group, blend);
      const suppressed = owner !== role;
      const ratio = Math.abs(next - before) < 1e-12 ? 0 : Math.abs(crossing.coord - before) / Math.abs(next - before);
      const at = masterStart + masterSpan * Math.min(1, Math.max(0, ratio));
      out.push({ layer, crossing, reverse, role, owner, suppressed, at, before });
    }
    layer.coord = next;
    return out;
  }

  /**
   * 混合窗口跨层统一排序：
   * 1) 主时钟时刻 at 升序；
   * 2) 同刻固定层优先级 old(0) -> new(1)，旧动画退出先于新动画进入（可在报告核对）；
   * 3) 同层同刻按 crossing 的几何相位（exit->fire->enter）与事件定义序。
   */
  private sortPending(items: PendingCrossing[]): PendingCrossing[] {
    return items.sort((a, b) => {
      if (Math.abs(a.at - b.at) > 1e-9) return a.at - b.at;
      if (a.role !== b.role) return a.role === 'old' ? -1 : 1;
      if (a.crossing.coord !== b.crossing.coord) return a.crossing.coord - b.crossing.coord;
      if (a.crossing.nominal !== b.crossing.nominal) {
        return PHASE[a.crossing.nominal] - PHASE[b.crossing.nominal];
      }
      return a.crossing.defIndex - b.crossing.defIndex;
    });
  }

  private advanceLayer(
    layer: LayerRuntime,
    localDelta: number,
    role: 'old' | 'new' | null,
    blend: PendingBlend | null = null,
    masterSpan?: number,
    masterStart?: number,
  ): void {
    if (Math.abs(localDelta) < 1e-12) return;
    const before = layer.coord;
    const next = clampOrWrap(before + localDelta, layer.anim.durationFrames, layer.anim.loop);
    if (Math.abs(next - before) < 1e-12) {
      layer.coord = next;
      return;
    }
    const crossings = enumerateCrossings(layer.anim, before, next);
    const reverse = next < before;
    const duration = layer.anim.durationFrames;
    const playheadIter = this.currentIteration(layer);
    const sealedHere = new Set<number>();
    // 边界的真实主时钟时刻：按局部移动比例反算，保证大步/逐帧落在同一时刻。
    const span = masterSpan ?? Math.abs(localDelta);
    const startT = masterStart ?? this.masterFrame - span;
    for (const crossing of crossings) {
      // 只在真正越过回绕点（解包坐标穿过 duration 的整数倍）时核对刚结束的循环，
      // 同一帧步内可能有多个边界落在新迭代，sealedHere 去重避免重复核对。
      if (layer.anim.loop && !sealedHere.has(playheadIter)) {
        const wrapped = reverse
          ? Math.ceil(before / duration) !== Math.ceil(next / duration)
          : Math.floor(before / duration) !== Math.floor(next / duration);
        if (wrapped) {
          this.sealIteration(layer, playheadIter);
          sealedHere.add(playheadIter);
        }
      }
      const owner = this.resolveOwner(layer, crossing.event.group, blend);
      const suppressed = role !== null && owner !== role;
      const ratio = Math.abs(next - before) < 1e-12 ? 0 : Math.abs(crossing.coord - before) / Math.abs(next - before);
      const at = startT + span * Math.min(1, Math.max(0, ratio));
      this.applyCrossing(layer, crossing, reverse, role, owner, suppressed, at);
    }
    layer.coord = next;
  }

  private applyCrossing(
    layer: LayerRuntime,
    crossing: Crossing,
    reverse: boolean,
    role: 'old' | 'new' | null,
    owner: 'old' | 'new' | null,
    suppressed: boolean,
    at: number,
  ): void {
    const { event, iteration, nominal } = crossing;
    const cause: RecordCause = reverse ? 'reverse' : this.loopCause(layer, crossing);
    const key = boundaryKey(iteration, event.id, nominal);
    const alreadyConsumed = layer.consumed.has(key);

    if (event.kind === 'notify') {
      // 新迭代第一次经过 = normal；同迭代再次经过同一边界 = duplicate。
      // reentry 保留给反向播放回穿等真实状态翻转场景（通知无状态，故不使用）。
      const classification = alreadyConsumed ? 'duplicate' : 'normal';
      if (!suppressed) layer.consumed.add(key);
      this.emit(layer, event, 'fire', cause, owner, {
        classification: suppressed ? 'skipped' : classification,
        executed: !suppressed,
        coord: crossing.coord,
        iteration,
        at,
        note: suppressed ? '混合期归属另一层，本次经过不产生效果' : undefined,
      });
      if (!suppressed && classification === 'duplicate') {
        this.anomalies.push({
          level: 'warning',
          code: 'DUP_FIRE',
          message: `通知事件 ${event.id} 在第 ${iteration} 循环被重复触发（疑似变速/跳帧导致的重复开盒）`,
          eventId: event.id,
          group: event.group,
          animation: layer.anim.id,
        });
      }
      return;
    }

    const active = layer.active.has(event.group);
    // 反向经过时 enter/exit 的实际效果互换。
    const effect = reverse ? (nominal === 'enter' ? 'exit' : 'enter') : nominal;

    if (effect === 'enter') {
      if (active) {
        this.emit(layer, event, 'enter', cause, owner, {
          classification: 'duplicate',
          executed: false,
          coord: crossing.coord,
          iteration,
          at,
          note: '持续状态已处于开启，重复进入被抑制',
        });
        this.anomalies.push({
          level: 'warning',
          code: 'DUP_ENTER',
          message: `区间事件 ${event.id} 在已开启状态下重复进入（第 ${iteration} 循环）`,
          eventId: event.id,
          group: event.group,
          animation: layer.anim.id,
        });
        return;
      }
      if (!suppressed) {
        // enterRange / exitRange 各自负责 consumed 记账，这里不能提前 add，
        // 否则重入判定会把首次进入误标成 reentry。
        this.enterRange(layer, event, iteration, cause, owner, undefined, crossing.coord, undefined, at);
      } else {
        this.emit(layer, event, 'enter', cause, owner, {
          classification: 'skipped',
          executed: false,
          coord: crossing.coord,
          iteration,
          at,
          note: '混合期归属另一层，enter 压下不生效',
        });
      }
      return;
    }

    if (!active) {
      this.emit(layer, event, 'exit', cause, owner, {
        classification: 'duplicate',
        executed: false,
        coord: crossing.coord,
        iteration,
        at,
        note: '持续状态未开启，重复退出被抑制',
      });
      return;
    }
    if (!suppressed) {
      this.exitRange(layer, event, iteration, cause, owner, undefined, crossing.coord, at);
    } else {
      this.emit(layer, event, 'exit', cause, owner, {
        classification: 'skipped',
        executed: false,
        coord: crossing.coord,
        iteration,
        at,
        note: '混合期归属另一层，exit 压下不生效',
      });
    }
  }

  private enterRange(
    layer: LayerRuntime,
    event: RangeEventDef,
    iteration: number,
    cause: RecordCause,
    owner: 'old' | 'new' | null,
    note?: string,
    coordOverride?: number,
    forceClass?: 'normal' | 'reentry',
    atOverride?: number,
  ): EventRecord {
    const key = boundaryKey(iteration, event.id, 'enter');
    const reentry = forceClass ?? (layer.consumed.has(key) ? 'reentry' : 'normal');
    layer.consumed.add(key);
    const record = this.emit(layer, event, 'enter', cause, owner, {
      classification: reentry,
      coord: coordOverride,
      iteration,
      at: atOverride,
      note,
    });
    layer.active.set(event.group, {
      eventId: event.id,
      group: event.group,
      enteredSeq: record.seq,
      iteration,
    });
    return record;
  }

  private exitRange(
    layer: LayerRuntime,
    event: RangeEventDef,
    iteration: number,
    cause: RecordCause,
    owner: 'old' | 'new' | null,
    note?: string,
    coordOverride?: number,
    atOverride?: number,
  ): void {
    layer.consumed.add(boundaryKey(iteration, event.id, 'exit'));
    this.emit(layer, event, 'exit', cause, owner, {
      classification: cause === 'reverse' || cause === 'loop' ? 'reentry' : 'normal',
      coord: coordOverride,
      iteration,
      at: atOverride,
      note,
    });
    layer.active.delete(event.group);
  }

  // ---------------------------------------------------------------- 对齐（初始 / 跳转 / 切换 / 交接）

  private reconcile(layer: LayerRuntime, opts: ReconcileOptions): void {
    const coord = layer.coord;
    const ranges = activeRangesAt(layer.anim, coord);
    const activeGroups = new Set(ranges.map((r) => r.event.group));

    // 1) 已不在落点区间内的旧状态 -> 可靠退出（jump 只对齐不回放动作）。
    for (const [groupId, entry] of [...layer.active]) {
      if (activeGroups.has(groupId)) continue;
      const ev = layer.anim.events.find((e) => e.id === entry.eventId);
      if (ev && ev.kind === 'range') {
        this.emit(layer, ev, 'exit', opts.cause, opts.owner, {
          classification: opts.cause === 'jump' ? 'skipped' : 'normal',
          executed: opts.cause !== 'jump',
          iteration: entry.iteration,
          note: opts.note ?? (opts.cause === 'jump' ? '跳转越过 exit 边界，状态对齐关闭' : undefined),
        });
      }
      layer.active.delete(groupId);
    }

    // 2) 落点区间内但尚未开启的状态。
    for (const { event, iteration } of ranges) {
      const owner = this.resolveOwner(layer, event.group, opts.blend ?? null);
      const suppressed = opts.blend !== undefined && owner !== layer.role;
      const key = boundaryKey(iteration, event.id, 'enter');
      if (layer.active.has(event.group)) {
        if (opts.markConsumed) layer.consumed.add(key);
        continue;
      }
      if (opts.cause === 'jump') {
        layer.consumed.add(key);
        this.emit(layer, event, 'enter', 'jump', opts.owner, {
          classification: 'skipped',
          executed: false,
          iteration,
          note: opts.note ?? '跳转直接落入有效区间，enter 不回放，状态按开启对齐',
        });
        layer.active.set(event.group, {
          eventId: event.id,
          group: event.group,
          enteredSeq: this.seq,
          iteration,
        });
      } else if (suppressed) {
        // 混合期该组归属另一层：新层只留一条 skipped 痕迹，绝不建立 active，
        // 否则交接时刻会与归属层的状态冲突，产生重复 enter（覆盖关系随帧步漂移）。
        this.emit(layer, event, 'enter', opts.cause, owner, {
          classification: 'skipped',
          executed: false,
          iteration,
          note: '混合期该组归属另一层，新层 enter 压下不生效',
        });
      } else {
        if (opts.markConsumed) layer.consumed.add(key);
        // 对齐进入（初始/切换/交接）是新状态的第一次开启，按 normal 记账，
        // 不能因 markConsumed 预置的边界被误判成 reentry。
        this.enterRange(layer, event, iteration, opts.cause, owner, opts.note, undefined, 'normal');
      }
    }

    // 3) 落点上的单帧通知：switch/blend/initial 按归属触发，jump 跳过。
    for (const ev of notifyAt(layer.anim, coord)) {
      const iteration = this.currentIteration(layer);
      const key = boundaryKey(iteration, ev.id, 'fire');
      const owner = this.resolveOwner(layer, ev.group, opts.blend ?? null);
      const suppressed = opts.blend !== undefined && owner !== layer.role;
      if (!opts.fireNotifies) {
        if (opts.markConsumed) {
          layer.consumed.add(key);
          this.emit(layer, ev, 'fire', 'jump', opts.owner, {
            classification: 'skipped',
            executed: false,
            iteration,
            note: '跳转落点上的通知帧不回放',
          });
        }
        continue;
      }
      if (suppressed) {
        this.emit(layer, ev, 'fire', opts.cause, owner, {
          classification: 'skipped',
          executed: false,
          iteration,
          note: '混合期该组归属另一层，通知压下不生效',
        });
        continue;
      }
      const dup = layer.consumed.has(key);
      layer.consumed.add(key);
      this.emit(layer, ev, 'fire', opts.cause, owner, {
        classification: dup ? 'duplicate' : 'normal',
        iteration,
      });
    }
  }

  private exitAll(
    layer: LayerRuntime,
    cause: RecordCause,
    owner: 'old' | 'new' | null,
    note: string,
    executed = true,
  ): void {
    for (const [groupId, entry] of [...layer.active]) {
      const ev = layer.anim.events.find((e) => e.id === entry.eventId);
      if (ev && ev.kind === 'range') {
        this.emit(layer, ev, 'exit', cause, owner, {
          classification: executed ? 'normal' : 'skipped',
          executed,
          iteration: entry.iteration,
          note,
        });
      }
      layer.active.delete(groupId);
    }
  }

  // ---------------------------------------------------------------- 组归属与次数核对

  private currentIteration(layer: LayerRuntime): number {
    return currentIterationOf(layer.coord, layer.anim.durationFrames, layer.anim.loop);
  }

  private resolveOwner(
    layer: LayerRuntime,
    groupId: string,
    blend: PendingBlend | null,
  ): 'old' | 'new' | null {
    if (!blend) return null;
    const p = blend.policy.get(groupId);
    if (!p) return layer.role;
    if (p.switchAt === 'start') return p.follow;
    // switchAt=end：交接前旧组归 old、新组归 new，T1 再移交。
    return layer.role;
  }

  private loopCause(layer: LayerRuntime, crossing: Crossing): RecordCause {
    if (!layer.anim.loop) return 'play';
    // 判据只取 crossing 自身的循环迭代号：迭代 0 是首次播放(play)，
    // 迭代 >=1 的边界必然因回绕而存在(loop)。这是纯几何属性，与本次帧步大小、
    // 播放头当前位置都无关，因此大步/逐帧得到完全相同的 cause。
    return crossing.iteration > 0 ? 'loop' : 'play';
  }

  private sealIteration(layer: LayerRuntime, iteration: number): void {
    if (layer.sealedIterations.has(iteration)) return;
    layer.sealedIterations.add(iteration);
    if (layer.abandonedIterations.has(iteration)) return;
    for (const group of layer.anim.groups) {
      let actual = 0;
      let sawAnyBoundary = false;
      for (const key of layer.consumed) {
        const [iterText, eventId, phase] = key.split('|');
        if (Number(iterText) !== iteration) continue;
        const ev = layer.anim.events.find((e) => e.id === eventId);
        if (!ev || ev.group !== group.id) continue;
        sawAnyBoundary = true;
        if ((ev.kind === 'range' && phase === 'enter') || (ev.kind === 'notify' && phase === 'fire')) actual += 1;
      }
      // 该迭代在本组连一条边界都没消费过，说明根本没完整走到，不做次数核对。
      if (!sawAnyBoundary) continue;
      if (actual !== group.firesPerLoop) {
        this.anomalies.push({
          level: 'warning',
          code: 'FIRES_PER_LOOP',
          message: `动画 ${layer.anim.id} 组 ${group.id} 第 ${iteration} 循环实际生效 ${actual} 次，配置要求 ${group.firesPerLoop} 次`,
          group: group.id,
          animation: layer.anim.id,
        });
      }
    }
  }

  // ---------------------------------------------------------------- 基础设施

  private createLayer(
    id: string,
    anim: AnimationDef,
    frame: number,
    iteration: number,
    role: 'old' | 'new' | null = null,
  ): LayerRuntime {
    const coord = clampOrWrap(iteration * anim.durationFrames + frame, anim.durationFrames, anim.loop);
    return {
      id,
      anim,
      coord,
      rate: 1,
      active: new Map(),
      consumed: new Set(),
      sealedIterations: new Set(),
      abandonedIterations: new Set(),
      role,
    };
  }

  private requireLayer(id: string): LayerRuntime {
    const layer = this.layers.get(id);
    if (!layer) throw new Error(`未知播放层: ${id}`);
    return layer;
  }

  private resolveAction(
    anim: AnimationDef,
    event: { group: string; enterAction?: string; exitAction?: string; action?: string; kind: string },
    effect: 'enter' | 'exit' | 'fire',
  ): string | null {
    const group = anim.groups.find((g) => g.id === event.group);
    if (effect === 'enter') return event.enterAction ?? group?.enterAction ?? null;
    if (effect === 'exit') return event.exitAction ?? group?.exitAction ?? null;
    return event.action ?? group?.action ?? null;
  }

  private emit(
    layer: LayerRuntime,
    event: { id: string; group: string; enterAction?: string; exitAction?: string; action?: string; kind: string },
    effect: 'enter' | 'exit' | 'fire',
    cause: RecordCause,
    owner: 'old' | 'new' | null,
    opts: {
      classification?: EventRecord['classification'];
      executed?: boolean;
      coord?: number;
      iteration?: number;
      at?: number;
      note?: string;
    } = {},
  ): EventRecord {
    this.seq += 1;
    const iteration = opts.iteration ?? this.currentIteration(layer);
    const record: EventRecord = {
      seq: this.seq,
      at: opts.at ?? this.masterFrame,
      layer: layer.id,
      animation: layer.anim.id,
      iteration,
      eventId: event.id,
      group: event.group,
      effect,
      action: this.resolveAction(layer.anim, event, effect),
      cause,
      classification: opts.classification ?? 'normal',
      coord: opts.coord ?? layer.coord,
      executed: opts.executed ?? true,
      owner,
      ...(opts.note ? { note: opts.note } : {}),
    };
    this.records.push(record);
    return record;
  }

  private snapshot(): void {
    for (const layer of this.layers.values()) {
      for (const entry of layer.active.values()) {
        this.snapshots.push({
          at: this.masterFrame,
          layer: layer.id,
          group: entry.group,
          eventId: entry.eventId,
          animation: layer.anim.id,
          coord: layer.coord,
          enteredSeq: entry.enteredSeq,
          owner: layer.role,
        });
      }
    }
  }

  private countActiveAtEnd(): number {
    let n = 0;
    for (const layer of this.layers.values()) n += layer.active.size;
    return n;
  }

  private emptyReport(lintErrors: Anomaly[]): Report {
    return {
      tool: 'animation-event-lint',
      version: 1,
      masterFps: this.masterFps,
      generatedAt: null,
      scenario: { animations: [], commandCount: 0 },
      lint: lintErrors,
      records: [],
      activeTimeline: [],
      anomalies: lintErrors,
      stats: { executed: 0, skipped: 0, duplicate: 0, reentry: 0, rangeActiveAtEnd: 0 },
    };
  }
}

/**
 * 观测日志对齐：把引擎自己产出的事件与参考序列按 (eventId, effect) 贪心配对。
 * 只有真正执行（executed）的参考记录参与配对；skipped/压下的留痕不算引擎应发的事件。
 */
export function compareObservations(observations: Observation[], ref: EventRecord[]): ObservationDiff {
  const available = ref
    .filter((r) => r.executed)
    .map((r) => ({ r, used: false }));
  const unexpected: Array<Observation & { reason: string }> = [];
  const duplicate: Array<Observation & { refSeq: number }> = [];
  let matched = 0;

  for (const obs of observations) {
    const slot = available.find((x) => !x.used && x.r.eventId === obs.eventId && x.r.effect === obs.effect);
    if (slot) {
      slot.used = true;
      matched += 1;
      continue;
    }
    // 参考里存在同事件同效果（已被别的观测配对或为压下留痕）=> 重复触发。
    const prior = ref.find((r) => r.eventId === obs.eventId && r.effect === obs.effect);
    if (prior) duplicate.push({ ...obs, refSeq: prior.seq });
    else unexpected.push({ ...obs, reason: '参考序列中不存在该事件/效果组合' });
  }
  return { matched, missing: available.filter((x) => !x.used).map((x) => x.r), unexpected, duplicate };
}

export function runSimulator(input: ScenarioInput): Report {
  return new Simulator(input).run();
}
