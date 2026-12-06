/**
 * 声音传播推演引擎。
 *
 * 模型约定（与需求逐条对应）：
 * - 声音在某房间某时刻发出后，沿门洞“即时进入下一段”，不在节点等待；
 *   进入时刻 = 到达当前房间的时刻，门状态按进入时刻读取。
 * - 每条边贡献传播用时 delay 与两频段衰减量，响度始终钳制为非负。
 * - 单条路线内同一房间只经过一次（visited 集合），因此路线数量有界。
 * - 同一到达时刻存在多条路线时，每个频段各自取最强信号，
 *   不同频段可以选中不同路线，报告中分别给出。
 * - 监听员是否听到只在“信号实际到达的时刻”判定，位置按该时刻的时间线读取。
 * - 回声合并窗口以每名监听员对同一声音的“首次听见时刻”为起点，
 *   窗口内只保留最强的听见记录；窗口结束后越过阈值的信号开启下一窗。
 */
import type { Band, Edge, ListenerConfig, Ms, Scene, SoundEvent } from './types.js';
import { BANDS } from './types.js';
import {
  applyAttenuation,
  assertValidScene,
  doorOpenAt,
  listenerRoomAt,
  outgoingEdges,
} from './scene.js';

/** 路线上的一跳：穿过一个门洞。 */
export interface RouteHop {
  edgeId: string;
  from: string;
  to: string;
  /** 声波进入门洞的时刻（门状态读取时刻） */
  enterAt: Ms;
  /** 声波到达下一房间的时刻 */
  arriveAt: Ms;
  /** 这一跳造成的衰减 */
  attenuation: Record<Band, number>;
}

/** 一条完整传播路线抵达某房间时的波前状态。 */
export interface Wavefront {
  soundId: string;
  room: string;
  arrivalTime: Ms;
  level: Record<Band, number>;
  hops: RouteHop[];
}

export interface BlockedAttempt {
  soundId: string;
  edgeId: string;
  from: string;
  to: string;
  /** 尝试进入的时刻，门在该时刻为关闭状态 */
  enterAt: Ms;
}

/** 同刻多路线合并后的一次到达评估。 */
export interface ArrivalGroup {
  listenerId: string;
  soundId: string;
  room: string;
  sourceTime: Ms;
  arrivalTime: Ms;
  /** 每频段同刻最强响度 */
  level: Record<Band, number>;
  /** 每频段选中的路线（可能彼此不同） */
  selectedRoutes: Partial<Record<Band, RouteHop[]>>;
  /** 参与同刻合并的路线条数 */
  routeCount: number;
  /** 每频段是否越过听阈（>= 阈值） */
  audible: Record<Band, boolean>;
}

export interface HearingRecord extends ArrivalGroup {
  /** 所属回声窗口起点 / 终点（半开区间 [windowStart, windowEnd)） */
  windowStart: Ms;
  windowEnd: Ms;
  bandsHeard: Band[];
  /** 窗口内比较用的最大余量（响度 - 阈值，仅统计可听频段） */
  headroom: number;
}

export interface MissRecord {
  listenerId: string;
  soundId: string;
  room: string;
  arrivalTime: Ms;
  level: Record<Band, number>;
  thresholds: Record<Band, number>;
  reason: 'below-threshold';
}

/** 回声窗口内可听但被更强记录合并掉的到达，保留依据便于复算。 */
export interface SuppressedRecord {
  listenerId: string;
  soundId: string;
  room: string;
  arrivalTime: Ms;
  level: Record<Band, number>;
  bandsHeard: Band[];
  headroom: number;
  windowStart: Ms;
  windowEnd: Ms;
  /** 胜出记录的到达时刻 */
  winnerArrivalTime: Ms;
}

export type TimelineEvent =
  | {
      kind: 'door-enter';
      edgeId: string;
      from: string;
      to: string;
      enterAt: Ms;
      arriveAt: Ms;
      open: true;
      levelOnEnter: Record<Band, number>;
    }
  | {
      kind: 'door-blocked';
      edgeId: string;
      from: string;
      to: string;
      enterAt: Ms;
      open: false;
    }
  | {
      kind: 'arrival';
      room: string;
      arrivalTime: Ms;
      level: Record<Band, number>;
      /** 此刻在该房间内的监听员及其可听频段 */
      listeners: Array<{ listenerId: string; bandsHeard: Band[] }>;
    };

export interface ListenerTrackPoint {
  t: Ms;
  room: string;
}

export interface SoundTimeline {
  soundId: string;
  label: string;
  sourceTime: Ms;
  events: TimelineEvent[];
  /** 监听员在本次声音相关时段内的位置轨迹 */
  listenerTracks: Array<{ listenerId: string; points: ListenerTrackPoint[] }>;
}

export interface SimulationResult {
  sceneName: string;
  sounds: Array<{
    soundId: string;
    label: string;
    sourceTime: Ms;
    room: string;
    level: Record<Band, number>;
    echoWindow: Ms;
  }>;
  wavefronts: Wavefront[];
  blockedAttempts: BlockedAttempt[];
  hearings: HearingRecord[];
  /** 回声窗口内被合并掉的可听到达 */
  suppressed: SuppressedRecord[];
  misses: MissRecord[];
  timelines: SoundTimeline[];
  summary: {
    soundCount: number;
    listenerCount: number;
    wavefrontCount: number;
    hearingCount: number;
    suppressedCount: number;
    missCount: number;
    blockedCount: number;
  };
}

/** 简单路线枚举的安全上限，防止数据错误时无限膨胀。 */
export const DEFAULT_MAX_WAVEFRONTS = 10_000;

interface EnumeratedSound {
  sound: SoundEvent;
  wavefronts: Wavefront[];
  blocked: BlockedAttempt[];
}

/**
 * 枚举单个声音的全部简单传播路线。
 * 波前按发现顺序（场景边表顺序）扩展，结果与顺序无关、仅用于保证确定性。
 */
export function enumerateSound(
  scene: Scene,
  sound: SoundEvent,
  maxWavefronts: number = DEFAULT_MAX_WAVEFRONTS,
): EnumeratedSound {
  const wavefronts: Wavefront[] = [
    {
      soundId: sound.id,
      room: sound.room,
      arrivalTime: sound.t,
      level: { ...sound.level },
      hops: [],
    },
  ];
  const blocked: BlockedAttempt[] = [];

  let cursor = 0;
  while (cursor < wavefronts.length) {
    const wf = wavefronts[cursor++];
    if (wf === undefined) break;
    const visited = new Set<string>(routeRooms(wf));

    for (const out of outgoingEdges(scene, wf.room)) {
      // 单条路线内同一房间只经过一次
      if (visited.has(out.to)) continue;

      const enterAt = wf.arrivalTime; // 即时进入下一段，不在节点等待
      if (!doorOpenAt(out.edge, enterAt)) {
        blocked.push({
          soundId: sound.id,
          edgeId: out.edge.id,
          from: out.from,
          to: out.to,
          enterAt,
        });
        continue;
      }

      const next: Wavefront = {
        soundId: sound.id,
        room: out.to,
        arrivalTime: enterAt + out.edge.delay,
        level: applyAttenuation(wf.level, out.edge),
        hops: [
          ...wf.hops,
          {
            edgeId: out.edge.id,
            from: out.from,
            to: out.to,
            enterAt,
            arriveAt: enterAt + out.edge.delay,
            attenuation: { ...out.edge.attenuation },
          },
        ],
      };
      wavefronts.push(next);
      if (wavefronts.length > maxWavefronts) {
        throw new Error(
          `声音 ${sound.id} 的波前数量超过上限 ${maxWavefronts}，请检查场景是否存在异常`,
        );
      }
    }
  }

  return { sound, wavefronts, blocked };
}

function routeRooms(wf: Wavefront): string[] {
  const rooms = [wf.room];
  // hops 从发声房间开始串联；起点房间由 hops 反推
  for (let i = wf.hops.length - 1; i >= 0; i--) {
    const hop = wf.hops[i];
    if (hop) rooms.push(hop.from);
  }
  return rooms;
}

/**
 * 在波前实际到达时刻评估所有监听员，同刻同监听员的多条路线按频段取最强。
 */
export function evaluateArrivals(
  scene: Scene,
  enumerated: EnumeratedSound[],
): ArrivalGroup[] {
  const groups: ArrivalGroup[] = [];

  interface MutableGroup extends ArrivalGroup {
    candidates: Wavefront[];
  }
  for (const { sound, wavefronts } of enumerated) {
    // key = listenerId | arrivalTime
    const byKey = new Map<string, MutableGroup>();

    for (const wf of wavefronts) {
      for (const listener of scene.listeners) {
        const roomNow = listenerRoomAt(listener.timeline, wf.arrivalTime);
        if (roomNow !== wf.room) continue;

        const key = `${listener.id}|${wf.arrivalTime}`;
        let group = byKey.get(key);
        if (group === undefined) {
          group = {
            listenerId: listener.id,
            soundId: sound.id,
            room: wf.room,
            sourceTime: sound.t,
            arrivalTime: wf.arrivalTime,
            level: { low: -1, high: -1 },
            selectedRoutes: {},
            routeCount: 0,
            audible: { low: false, high: false },
            candidates: [],
          };
          byKey.set(key, group);
        }
        group.candidates.push(wf);
      }
    }

    for (const group of byKey.values()) {
      const listener = scene.listeners.find((l) => l.id === group.listenerId);
      if (listener === undefined) continue;
      for (const band of BANDS) {
        // 同刻多路线：该频段取最强；并列时保留先枚举到的路线（确定性）
        let best: Wavefront | undefined;
        for (const candidate of group.candidates) {
          if (best === undefined || candidate.level[band] > best.level[band]) {
            best = candidate;
          }
        }
        if (best === undefined) continue;
        group.level[band] = best.level[band];
        group.selectedRoutes[band] = best.hops.map((h) => ({ ...h }));
        group.audible[band] = best.level[band] >= listener.thresholds[band];
      }
      group.routeCount = group.candidates.length;
      const plain: ArrivalGroup = {
        listenerId: group.listenerId,
        soundId: group.soundId,
        room: group.room,
        sourceTime: group.sourceTime,
        arrivalTime: group.arrivalTime,
        level: group.level,
        selectedRoutes: group.selectedRoutes,
        routeCount: group.routeCount,
        audible: group.audible,
      };
      groups.push(plain);
    }
  }

  groups.sort((a, b) =>
    a.arrivalTime !== b.arrivalTime
      ? a.arrivalTime - b.arrivalTime
      : a.listenerId.localeCompare(b.listenerId),
  );
  return groups;
}

/**
 * 回声合并窗口：
 * 按到达时刻升序扫描，首次有任意频段可听的记录开窗 [t0, t0+W)；
 * 窗口内只保留余量最大的听见记录；窗口结束后，再次越过阈值才开下一窗。
 * W=0 时每条听见记录独占一个零长度窗口。
 */
export function applyEchoWindows(
  scene: Scene,
  groups: ArrivalGroup[],
): {
  hearings: HearingRecord[];
  misses: MissRecord[];
  suppressed: SuppressedRecord[];
} {
  const hearings: HearingRecord[] = [];
  const misses: MissRecord[] = [];
  const suppressed: SuppressedRecord[] = [];
  const listenerById = new Map(scene.listeners.map((l) => [l.id, l]));

  const pairKeys = new Set(groups.map((g) => `${g.listenerId}|${g.soundId}`));
  for (const pairKey of pairKeys) {
    const [listenerId, soundId] = pairKey.split('|');
    if (listenerId === undefined || soundId === undefined) continue;
    const listener = listenerById.get(listenerId);
    const sound = scene.sounds.find((s) => s.id === soundId);
    if (listener === undefined || sound === undefined) continue;

    const own = groups
      .filter((g) => g.listenerId === listenerId && g.soundId === soundId)
      .sort((a, b) => a.arrivalTime - b.arrivalTime);

    let windowStart: Ms | null = null;
    let currentBest: HearingRecord | null = null;

    const pushMiss = (g: ArrivalGroup): void => {
      misses.push({
        listenerId: g.listenerId,
        soundId: g.soundId,
        room: g.room,
        arrivalTime: g.arrivalTime,
        level: { ...g.level },
        thresholds: { ...listener.thresholds },
        reason: 'below-threshold',
      });
    };

    for (const g of own) {
      const bandsHeard = BANDS.filter((band) => g.audible[band]);
      if (bandsHeard.length === 0) {
        // 未越阈：不开窗、不留存，仅进入 misses 供复算
        pushMiss(g);
        continue;
      }

      if (windowStart === null || g.arrivalTime >= windowStart + sound.echoWindow) {
        // 旧窗结算
        if (currentBest !== null) hearings.push(currentBest);
        windowStart = g.arrivalTime;
        currentBest = null;
      }

      const headroom = Math.max(
        ...bandsHeard.map((band) => g.level[band] - listener.thresholds[band]),
      );
      const candidate: HearingRecord = {
        ...g,
        level: { ...g.level },
        selectedRoutes: { ...g.selectedRoutes },
        windowStart,
        windowEnd: windowStart + sound.echoWindow,
        bandsHeard,
        headroom,
      };

      // 窗口内保留最强；余量并列时保留更早到达者（扫描顺序天然保证）
      if (currentBest === null) {
        currentBest = candidate;
      } else if (candidate.headroom > currentBest.headroom) {
        suppressed.push(toSuppressed(currentBest, candidate.arrivalTime));
        currentBest = candidate;
      } else {
        suppressed.push(toSuppressed(candidate, currentBest.arrivalTime));
      }
    }
    if (currentBest !== null) hearings.push(currentBest);
  }

  hearings.sort((a, b) =>
    a.arrivalTime !== b.arrivalTime
      ? a.arrivalTime - b.arrivalTime
      : a.listenerId.localeCompare(b.listenerId),
  );
  misses.sort((a, b) =>
    a.arrivalTime !== b.arrivalTime
      ? a.arrivalTime - b.arrivalTime
      : a.listenerId.localeCompare(b.listenerId),
  );
  suppressed.sort((a, b) =>
    a.arrivalTime !== b.arrivalTime
      ? a.arrivalTime - b.arrivalTime
      : a.listenerId.localeCompare(b.listenerId),
  );
  return { hearings, misses, suppressed };
}

function toSuppressed(record: HearingRecord, winnerArrivalTime: Ms): SuppressedRecord {
  return {
    listenerId: record.listenerId,
    soundId: record.soundId,
    room: record.room,
    arrivalTime: record.arrivalTime,
    level: { ...record.level },
    bandsHeard: [...record.bandsHeard],
    headroom: record.headroom,
    windowStart: record.windowStart,
    windowEnd: record.windowEnd,
    winnerArrivalTime,
  };
}

/** 构建单次声音的时间轴：门事件、到达事件与监听员位置轨迹。 */
export function buildTimeline(
  scene: Scene,
  enumerated: EnumeratedSound,
  groups: ArrivalGroup[],
): SoundTimeline {
  const { sound, wavefronts, blocked } = enumerated;
  const events: TimelineEvent[] = [];
  // 同一跳可能被多条简单路线复用，按 (边, 进入时刻, 方向) 去重
  const seenHops = new Set<string>();

  for (const wf of wavefronts) {
    // 沿路线从声源累计，逐跳记录“进入门之前”的真实响度
    let running: Record<Band, number> = { ...sound.level };
    for (const hop of wf.hops) {
      const key = `${hop.edgeId}|${hop.from}->${hop.to}|${hop.enterAt}`;
      if (!seenHops.has(key)) {
        seenHops.add(key);
        events.push({
          kind: 'door-enter',
          edgeId: hop.edgeId,
          from: hop.from,
          to: hop.to,
          enterAt: hop.enterAt,
          arriveAt: hop.arriveAt,
          open: true,
          levelOnEnter: { ...running },
        });
      }
      running = {
        low: Math.max(0, running.low - hop.attenuation.low),
        high: Math.max(0, running.high - hop.attenuation.high),
      };
    }
  }
  const seenBlocked = new Set<string>();
  for (const attempt of blocked) {
    const key = `${attempt.edgeId}|${attempt.from}->${attempt.to}|${attempt.enterAt}`;
    if (seenBlocked.has(key)) continue;
    seenBlocked.add(key);
    events.push({
      kind: 'door-blocked',
      edgeId: attempt.edgeId,
      from: attempt.from,
      to: attempt.to,
      enterAt: attempt.enterAt,
      open: false,
    });
  }

  // 到达事件按 (房间, 时刻) 去重，响度取同刻最强，监听员取并集
  const arrivalByKey = new Map<
    string,
    { room: string; arrivalTime: Ms; level: Record<Band, number>; listeners: Map<string, Band[]> }
  >();
  for (const g of groups) {
    if (g.soundId !== sound.id) continue;
    const key = `${g.room}|${g.arrivalTime}`;
    let entry = arrivalByKey.get(key);
    if (entry === undefined) {
      entry = {
        room: g.room,
        arrivalTime: g.arrivalTime,
        level: { ...g.level },
        listeners: new Map(),
      };
      arrivalByKey.set(key, entry);
    } else {
      for (const band of BANDS) {
        entry.level[band] = Math.max(entry.level[band], g.level[band]);
      }
    }
    entry.listeners.set(g.listenerId, BANDS.filter((band) => g.audible[band]));
  }
  for (const entry of arrivalByKey.values()) {
    events.push({
      kind: 'arrival',
      room: entry.room,
      arrivalTime: entry.arrivalTime,
      level: { ...entry.level },
      listeners: [...entry.listeners.entries()].map(([listenerId, bandsHeard]) => ({
        listenerId,
        bandsHeard,
      })),
    });
  }

  events.sort((a, b) => eventTime(a) - eventTime(b));

  // 保留监听员完整位置时间线：即使移动发生在本次声音结束之后，
  // 时间轴也要能说明各刻度上监听员在哪里
  const listenerTracks = scene.listeners.map((listener) => ({
    listenerId: listener.id,
    points: listener.timeline.map((entry) => ({ ...entry })),
  }));

  return {
    soundId: sound.id,
    label: sound.label,
    sourceTime: sound.t,
    events,
    listenerTracks,
  };
}

function eventTime(e: TimelineEvent): Ms {
  switch (e.kind) {
    case 'door-enter':
      return e.enterAt;
    case 'door-blocked':
      return e.enterAt;
    case 'arrival':
      return e.arrivalTime;
  }
}

/** 顶层入口：校验场景并完成全部推演。 */
export function simulate(
  rawScene: unknown,
  maxWavefronts: number = DEFAULT_MAX_WAVEFRONTS,
): SimulationResult {
  const scene = assertValidScene(rawScene);
  const enumerated = scene.sounds.map((sound) =>
    enumerateSound(scene, sound, maxWavefronts),
  );
  const groups = evaluateArrivals(scene, enumerated);
  const { hearings, misses, suppressed } = applyEchoWindows(scene, groups);
  const timelines = enumerated.map((item) => buildTimeline(scene, item, groups));

  const wavefronts = enumerated.flatMap((e) => e.wavefronts);
  const blockedAttempts = enumerated.flatMap((e) => e.blocked);

  return {
    sceneName: scene.name,
    sounds: scene.sounds.map((sound) => ({
      soundId: sound.id,
      label: sound.label,
      sourceTime: sound.t,
      room: sound.room,
      level: { ...sound.level },
      echoWindow: sound.echoWindow,
    })),
    wavefronts,
    blockedAttempts,
    hearings,
    suppressed,
    misses,
    timelines,
    summary: {
      soundCount: scene.sounds.length,
      listenerCount: scene.listeners.length,
      wavefrontCount: wavefronts.length,
      hearingCount: hearings.length,
      suppressedCount: suppressed.length,
      missCount: misses.length,
      blockedCount: blockedAttempts.length,
    },
  };
}

/** 供报告模块复用的监听员查表辅助。 */
export function listenerMap(scene: Scene): Map<string, ListenerConfig> {
  return new Map(scene.listeners.map((l) => [l.id, l]));
}

/** 供报告模块复用的边查表辅助。 */
export function edgeMap(scene: Scene): Map<string, Edge> {
  return new Map(scene.edges.map((e) => [e.id, e]));
}
