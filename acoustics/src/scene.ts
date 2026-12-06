/**
 * 场景校验、门状态解析与房间图辅助函数。
 */
import type { Band, DoorEvent, Edge, Ms, NonNeg, Point, RoomNode, Scene } from './types.js';
import { BANDS } from './types.js';

const isNonNeg = (v: unknown): v is NonNeg =>
  typeof v === 'number' && Number.isFinite(v) && v >= 0;

const isIntNonNeg = (v: unknown): v is Ms =>
  typeof v === 'number' && Number.isInteger(v) && v >= 0;

const isPoint = (v: unknown): v is Point => {
  if (typeof v !== 'object' || v === null) return false;
  const p = v as Record<string, unknown>;
  return typeof p.x === 'number' && typeof p.y === 'number' && Number.isFinite(p.x) && Number.isFinite(p.y);
};

/** 全量校验场景数据，返回错误信息列表（空数组表示通过）。 */
export function validateScene(scene: unknown): string[] {
  const errors: string[] = [];
  if (typeof scene !== 'object' || scene === null) {
    return ['scene 必须是对象'];
  }
  const s = scene as Record<string, unknown>;
  if (typeof s.name !== 'string' || s.name.length === 0) errors.push('scene.name 必须是非空字符串');

  const rooms = s.rooms;
  const roomIds = new Set<string>();
  if (!Array.isArray(rooms) || rooms.length === 0) {
    errors.push('scene.rooms 必须是非空数组');
  } else {
    for (const raw of rooms) {
      const r = raw as RoomNode;
      if (typeof r?.id !== 'string' || r.id.length === 0) {
        errors.push('存在缺少 id 的房间');
        continue;
      }
      if (roomIds.has(r.id)) errors.push(`房间 id 重复: ${r.id}`);
      roomIds.add(r.id);
      if (typeof r.label !== 'string') errors.push(`房间 ${r.id} 缺少 label`);
      if (!isPoint(r.pos)) errors.push(`房间 ${r.id} 的 pos 必须是 {x, y} 数值坐标`);
    }
  }

  const edges = s.edges;
  const edgeIds = new Set<string>();
  if (!Array.isArray(edges)) {
    errors.push('scene.edges 必须是数组');
  } else {
    for (const raw of edges) {
      const e = raw as Edge;
      if (typeof e?.id !== 'string' || e.id.length === 0) {
        errors.push('存在缺少 id 的边');
        continue;
      }
      if (edgeIds.has(e.id)) errors.push(`边 id 重复: ${e.id}`);
      edgeIds.add(e.id);
      if (!roomIds.has(e.a)) errors.push(`边 ${e.id} 的端点 a=${String(e.a)} 不是已定义房间`);
      if (!roomIds.has(e.b)) errors.push(`边 ${e.id} 的端点 b=${String(e.b)} 不是已定义房间`);
      if (e.a === e.b) errors.push(`边 ${e.id} 的两个端点相同（不允许自环）`);
      if (e.oneWay !== undefined) {
        const { from, to } = e.oneWay;
        const validPair =
          (from === e.a && to === e.b) || (from === e.b && to === e.a);
        if (!validPair) {
          errors.push(`单向边 ${e.id} 的 oneWay 端点必须恰好是 a/b`);
        }
      }
      if (!isIntNonNeg(e.delay)) errors.push(`边 ${e.id} 的 delay 必须是非负整数毫秒`);
      if (typeof e.attenuation !== 'object' || e.attenuation === null) {
        errors.push(`边 ${e.id} 缺少 attenuation`);
      } else {
        for (const band of BANDS) {
          if (!isNonNeg(e.attenuation[band])) errors.push(`边 ${e.id} 的 attenuation.${band} 必须是非负数`);
        }
      }
      if (e.initiallyOpen !== undefined && typeof e.initiallyOpen !== 'boolean') {
        errors.push(`边 ${e.id} 的 initiallyOpen 必须是布尔值`);
      }
      if (e.events !== undefined) {
        if (!Array.isArray(e.events)) {
          errors.push(`边 ${e.id} 的 events 必须是数组`);
        } else {
          for (const ev of e.events as DoorEvent[]) {
            if (!isIntNonNeg(ev?.t)) {
              errors.push(`边 ${e.id} 存在 t 非法的门事件`);
            }
            if (typeof ev?.open !== 'boolean') {
              errors.push(`边 ${e.id} 存在 open 非布尔的门事件`);
            }
          }
        }
      }
    }
  }

  const listeners = s.listeners;
  const listenerIds = new Set<string>();
  if (!Array.isArray(listeners)) {
    errors.push('scene.listeners 必须是数组');
  } else {
    for (const raw of listeners) {
      const l = raw as { id?: unknown; label?: unknown; thresholds?: unknown; timeline?: unknown };
      if (typeof l?.id !== 'string' || l.id.length === 0) {
        errors.push('存在缺少 id 的监听员');
        continue;
      }
      if (listenerIds.has(l.id)) errors.push(`监听员 id 重复: ${l.id}`);
      listenerIds.add(l.id);
      if (typeof l.label !== 'string') errors.push(`监听员 ${l.id} 缺少 label`);
      if (typeof l.thresholds !== 'object' || l.thresholds === null) {
        errors.push(`监听员 ${l.id} 缺少 thresholds`);
      } else {
        for (const band of BANDS) {
          const v = (l.thresholds as Record<Band, unknown>)[band];
          if (!isNonNeg(v)) errors.push(`监听员 ${l.id} 的 thresholds.${band} 必须是非负数`);
        }
      }
      if (!Array.isArray(l.timeline) || l.timeline.length === 0) {
        errors.push(`监听员 ${l.id} 的 timeline 必须是非空数组`);
      } else {
        let lastT = -1;
        for (const entry of l.timeline as Array<{ t: unknown; room: unknown }>) {
          if (!isIntNonNeg(entry?.t)) {
            errors.push(`监听员 ${l.id} 存在 t 非法的位置条目`);
          } else if (entry.t < lastT) {
            errors.push(`监听员 ${l.id} 的 timeline 必须按 t 升序`);
          } else {
            lastT = entry.t;
          }
          if (typeof entry?.room !== 'string' || !roomIds.has(entry.room)) {
            errors.push(`监听员 ${l.id} 在 t=${String(entry?.t)} 位于未知房间 ${String(entry?.room)}`);
          }
        }
      }
    }
  }

  const sounds = s.sounds;
  const soundIds = new Set<string>();
  if (!Array.isArray(sounds)) {
    errors.push('scene.sounds 必须是数组');
  } else {
    for (const raw of sounds) {
      const e = raw as { id?: unknown; label?: unknown; t?: unknown; room?: unknown; level?: unknown; echoWindow?: unknown };
      if (typeof e?.id !== 'string' || e.id.length === 0) {
        errors.push('存在缺少 id 的声音');
        continue;
      }
      if (soundIds.has(e.id)) errors.push(`声音 id 重复: ${e.id}`);
      soundIds.add(e.id);
      if (typeof e.label !== 'string') errors.push(`声音 ${e.id} 缺少 label`);
      if (!isIntNonNeg(e.t)) errors.push(`声音 ${e.id} 的 t 必须是非负整数毫秒`);
      if (typeof e.room !== 'string' || !roomIds.has(e.room)) errors.push(`声音 ${e.id} 的发声房间未知`);
      if (typeof e.level !== 'object' || e.level === null) {
        errors.push(`声音 ${e.id} 缺少 level`);
      } else {
        for (const band of BANDS) {
          const v = (e.level as Record<Band, unknown>)[band];
          if (!isNonNeg(v)) errors.push(`声音 ${e.id} 的 level.${band} 必须是非负数`);
        }
      }
      if (!isIntNonNeg(e.echoWindow)) errors.push(`声音 ${e.id} 的 echoWindow 必须是非负整数毫秒`);
    }
  }

  return errors;
}

export class SceneError extends Error {
  constructor(public readonly details: string[]) {
    super(`场景数据无效:\n- ${details.join('\n- ')}`);
    this.name = 'SceneError';
  }
}

/** 校验并返回类型化场景，失败时抛出 SceneError。 */
export function assertValidScene(scene: unknown): Scene {
  const errors = validateScene(scene);
  if (errors.length > 0) throw new SceneError(errors);
  return scene as Scene;
}

/**
 * 门在给定时刻的开闭状态。
 * 规则：取事件表中所有 t <= now 的事件，最后一条决定状态；
 * 同一时刻存在多个事件时按数组顺序逐条应用（数组靠后者胜出）。
 * 没有可应用事件时使用 initiallyOpen（默认开）。
 */
export function doorOpenAt(edge: Edge, now: Ms): boolean {
  let open = edge.initiallyOpen ?? true;
  // 遍历全部 t <= now 的事件；同一时刻存在多个事件时按数组顺序逐条应用，
  // 数组靠后者胜出。不做提前 break，以免事件表未排序时漏读。
  for (const ev of edge.events ?? []) {
    if (ev.t <= now) open = ev.open;
  }
  return open;
}

export interface DirectedOut {
  edge: Edge;
  from: string;
  to: string;
}

/** 返回某房间当前所有“可进入”的有向门洞（门状态由调用方按进入时刻判定）。 */
export function outgoingEdges(scene: Scene, roomId: string): DirectedOut[] {
  const out: DirectedOut[] = [];
  for (const edge of scene.edges) {
    if (edge.oneWay !== undefined) {
      if (edge.oneWay.from === roomId) {
        out.push({ edge, from: edge.oneWay.from, to: edge.oneWay.to });
      }
      continue;
    }
    if (edge.a === roomId) out.push({ edge, from: edge.a, to: edge.b });
    else if (edge.b === roomId) out.push({ edge, from: edge.b, to: edge.a });
  }
  return out;
}

/** 监听员在时刻 now 所在房间（timeline 按 t 升序，取最后一个 t <= now 的条目）。 */
export function listenerRoomAt(
  timeline: ReadonlyArray<{ t: Ms; room: string }>,
  now: Ms,
): string {
  let current = timeline[0];
  if (current === undefined) throw new Error('监听员 timeline 为空');
  for (const entry of timeline) {
    if (entry.t <= now) current = entry;
    else break;
  }
  return current.room;
}

/** 钳制到非负：所有响度均按非负单位计算，衰减不会产生负值。 */
export function clampNonNeg(v: number): NonNeg {
  if (!Number.isFinite(v) || v < 0) return 0;
  return v;
}

/** 房间索引，便于引擎与渲染查表。 */
export function roomIndex(scene: Scene): Map<string, RoomNode> {
  return new Map(scene.rooms.map((r) => [r.id, r]));
}

/** 单频段衰减快捷计算。 */
export function applyAttenuation(level: Record<Band, number>, edge: Edge): Record<Band, number> {
  return {
    low: clampNonNeg(level.low - edge.attenuation.low),
    high: clampNonNeg(level.high - edge.attenuation.high),
  };
}
