/**
 * 配置文件加载与规范化：
 * - 支持场景覆盖文件 { "base": "./demo-level.json", locks/seed/... } 与基础关卡共享图与事件表；
 * - 合并 room.lockedEvent 与顶层 locks；
 * - 把原始 JSON 校验为 NormalizedConfig，收集所有配置错误后一次性抛出。
 */
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import type {
  CheckConfig,
  ConstraintDef,
  EventTypeDef,
  RoomDef,
} from './types.ts';
import { CONSTRAINT_TYPES } from './types.ts';

export const MAX_ROOMS = 18;
export const DEFAULT_SEED = 1;
export const DEFAULT_MAX_NODES = 300_000;

export class ConfigError extends Error {
  readonly issues: string[];
  constructor(issues: string[]) {
    super(`配置校验失败（${issues.length} 个问题）:\n- ${issues.join('\n- ')}`);
    this.name = 'ConfigError';
    this.issues = issues;
  }
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** 读取 JSON 配置；若含 base 字段则递归合并基础配置 */
export function loadConfigFile(filePath: string): CheckConfig {
  const abs = resolve(filePath);
  const seen = new Set<string>();
  const loadOne = (path: string): CheckConfig => {
    const absPath = resolve(path);
    if (seen.has(absPath)) {
      throw new ConfigError([`base 引用出现循环: ${absPath}`]);
    }
    seen.add(absPath);
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(absPath, 'utf8'));
    } catch (err) {
      throw new ConfigError([`无法读取/解析配置 ${absPath}: ${(err as Error).message}`]);
    }
    if (!isRecord(raw)) {
      throw new ConfigError([`配置根必须是对象: ${absPath}`]);
    }
    const file = raw as Partial<CheckConfig> & { base?: string };
    if (typeof file.base === 'string') {
      const basePath = resolve(dirname(absPath), file.base);
      const base = loadOne(basePath);
      return mergeConfigs(base, file as CheckConfig);
    }
    return file as CheckConfig;
  };
  return loadOne(abs);
}

/** 覆盖合并：标量以 overlay 为准；locks 合并；constraints/events 整体替换；graph 做字段级合并 */
export function mergeConfigs(base: CheckConfig, overlay: CheckConfig): CheckConfig {
  const merged: CheckConfig = {
    ...base,
    ...overlay,
    configVersion: overlay.configVersion ?? base.configVersion ?? 1,
    id: overlay.id ?? base.id,
    graph: mergeGraph(base.graph, overlay.graph),
    events: overlay.events ?? base.events,
    constraints: overlay.constraints ?? base.constraints,
    locks: { ...(base.locks ?? {}), ...(overlay.locks ?? {}) },
    solver: { ...(base.solver ?? {}), ...(overlay.solver ?? {}) },
  };
  // base 指针只用于加载，不进入规范化后的配置
  delete (merged as Partial<CheckConfig>).base;
  return merged;
}

function mergeGraph(base: CheckConfig['graph'], overlay?: CheckConfig['graph']): CheckConfig['graph'] {
  if (!overlay) return base;
  return {
    name: overlay.name ?? base.name,
    startId: overlay.startId ?? base.startId,
    exitId: overlay.exitId ?? base.exitId,
    rooms: overlay.rooms ?? base.rooms,
    edges: overlay.edges ?? base.edges,
  };
}

export interface NormalizedConfig {
  raw: CheckConfig;
  id: string;
  title: string;
  seed: number | string;
  events: EventTypeDef[];
  eventsById: Map<string, EventTypeDef>;
  rooms: RoomDef[];
  roomsById: Map<string, RoomDef>;
  startId: string;
  exitId: string;
  constraints: ConstraintDef[];
  /** roomId -> eventId，已合并 room.lockedEvent 与顶层 locks */
  locks: Map<string, string>;
  assignment?: Record<string, string>;
  maxNodes: number;
}

/** 校验并规范化配置；任何引用/取值错误都抛出 ConfigError（含全部问题） */
export function normalizeConfig(raw: CheckConfig): NormalizedConfig {
  const issues: string[] = [];

  if (raw.configVersion !== 1) {
    issues.push(`configVersion 必须为 1，实际为 ${String(raw.configVersion)}`);
  }
  if (typeof raw.id !== 'string' || raw.id.trim() === '') {
    issues.push('id 不能为空');
  }
  if (!isRecord(raw.graph)) {
    issues.push('graph 必须是对象');
    throw new ConfigError(issues);
  }
  const graph = raw.graph;

  // ---- 事件表 ----
  const events: EventTypeDef[] = Array.isArray(raw.events) ? raw.events : [];
  if (!Array.isArray(raw.events)) issues.push('events 必须是数组');
  const eventsById = new Map<string, EventTypeDef>();
  for (const ev of events) {
    if (!isRecord(ev) || typeof ev.id !== 'string' || ev.id === '') {
      issues.push(`事件表存在缺少 id 的条目: ${JSON.stringify(ev)}`);
      continue;
    }
    if (eventsById.has(ev.id)) issues.push(`事件 id 重复: ${ev.id}`);
    if (typeof ev.name !== 'string' || ev.name === '') issues.push(`事件 ${ev.id} 缺少 name`);
    if (typeof ev.cost !== 'number' || !Number.isFinite(ev.cost) || ev.cost < 0) {
      issues.push(`事件 ${ev.id} 的 cost 必须是非负有限数，实际 ${String(ev.cost)}`);
    }
    if (typeof ev.cooldownDistance !== 'number' || !Number.isInteger(ev.cooldownDistance) || ev.cooldownDistance < 1) {
      issues.push(`事件 ${ev.id} 的 cooldownDistance 必须是 >=1 的整数，实际 ${String(ev.cooldownDistance)}`);
    }
    if (typeof ev.providesSupply !== 'boolean') {
      issues.push(`事件 ${ev.id} 的 providesSupply 必须是布尔值`);
    }
    eventsById.set(ev.id, ev as EventTypeDef);
  }

  // ---- 房间 ----
  const rooms: RoomDef[] = Array.isArray(graph.rooms) ? graph.rooms : [];
  if (!Array.isArray(graph.rooms)) issues.push('graph.rooms 必须是数组');
  const roomsById = new Map<string, RoomDef>();
  for (const room of rooms) {
    if (!isRecord(room) || typeof room.id !== 'string' || room.id === '') {
      issues.push(`房间表存在缺少 id 的条目: ${JSON.stringify(room)}`);
      continue;
    }
    if (roomsById.has(room.id)) issues.push(`房间 id 重复: ${room.id}`);
    if (typeof room.name !== 'string' || room.name === '') issues.push(`房间 ${room.id} 缺少 name`);
    if (!Array.isArray(room.allowedEvents) || room.allowedEvents.length === 0) {
      issues.push(`房间 ${room.id}（${room.name ?? ''}）的 allowedEvents 必须是非空数组`);
    } else {
      for (const eid of room.allowedEvents) {
        if (!eventsById.has(eid)) issues.push(`房间 ${room.id} 引用了不存在的事件类型: ${eid}`);
      }
      if (new Set(room.allowedEvents).size !== room.allowedEvents.length) {
        issues.push(`房间 ${room.id} 的 allowedEvents 存在重复: ${room.allowedEvents.join(', ')}`);
      }
    }
    if (room.lockedEvent !== undefined) {
      if (!eventsById.has(room.lockedEvent)) {
        issues.push(`房间 ${room.id} 的 lockedEvent 引用不存在的事件: ${room.lockedEvent}`);
      } else if (Array.isArray(room.allowedEvents) && !room.allowedEvents.includes(room.lockedEvent)) {
        issues.push(`房间 ${room.id} 的锁定事件 ${room.lockedEvent} 不在其 allowedEvents 中`);
      }
    }
    roomsById.set(room.id, room as RoomDef);
  }

  if (typeof graph.startId !== 'string' || !roomsById.has(graph.startId)) {
    issues.push(`graph.startId 指向不存在的房间: ${String(graph.startId)}`);
  }
  if (typeof graph.exitId !== 'string' || !roomsById.has(graph.exitId)) {
    issues.push(`graph.exitId 指向不存在的房间: ${String(graph.exitId)}`);
  }
  if (graph.startId && graph.exitId && graph.startId === graph.exitId) {
    issues.push('startId 与 exitId 不能是同一个房间');
  }

  // ---- 边 ----
  const edges = Array.isArray(graph.edges) ? graph.edges : [];
  if (!Array.isArray(graph.edges)) issues.push('graph.edges 必须是数组');
  for (const edge of edges) {
    if (!isRecord(edge) || typeof edge.from !== 'string' || typeof edge.to !== 'string') {
      issues.push(`边定义必须是 {from,to}: ${JSON.stringify(edge)}`);
      continue;
    }
    if (!roomsById.has(edge.from)) issues.push(`边 ${edge.from} -> ${edge.to} 的起点房间不存在`);
    if (!roomsById.has(edge.to)) issues.push(`边 ${edge.from} -> ${edge.to} 的终点房间不存在`);
  }

  // ---- 约束（JSON 输入按 unknown 校验，再收窄为 ConstraintDef） ----
  const rawConstraints: unknown[] = Array.isArray(raw.constraints) ? raw.constraints : [];
  if (!Array.isArray(raw.constraints)) issues.push('constraints 必须是数组');
  const constraints: ConstraintDef[] = [];
  for (const c of rawConstraints) {
    if (!isRecord(c) || typeof c.type !== 'string') {
      issues.push(`约束缺少 type: ${JSON.stringify(c)}`);
      continue;
    }
    switch (c.type) {
      case 'supply-window': {
        const w = c.windowSize;
        const m = c.minSupply;
        if (typeof w !== 'number' || !Number.isInteger(w) || w < 1) {
          issues.push('supply-window.windowSize 必须是 >=1 的整数');
        }
        if (typeof m !== 'number' || !Number.isInteger(m) || m < 1) {
          issues.push('supply-window.minSupply 必须是 >=1 的整数');
        }
        if (typeof w === 'number' && typeof m === 'number' && m > w) {
          issues.push(`supply-window.minSupply(${m}) 不能大于 windowSize(${w})`);
        }
        constraints.push(c as unknown as ConstraintDef);
        break;
      }
      case 'cost-range': {
        if (typeof c.min !== 'number' || !Number.isFinite(c.min) || typeof c.max !== 'number' || !Number.isFinite(c.max)) {
          issues.push('cost-range 的 min/max 必须是有限数');
        } else if (c.min > c.max) {
          issues.push(`cost-range.min(${c.min}) 不能大于 max(${c.max})`);
        }
        constraints.push(c as unknown as ConstraintDef);
        break;
      }
      case 'no-adjacent-repeat':
      case 'event-cooldown':
        constraints.push(c as unknown as ConstraintDef);
        break;
      default:
        issues.push(`未知约束类型: ${c.type}（支持: ${CONSTRAINT_TYPES.join(', ')}）`);
    }
  }

  // ---- 锁定表合并与校验 ----
  const locks = new Map<string, string>();
  const rawLocks = isRecord(raw.locks) ? raw.locks : {};
  for (const [roomId, eventId] of Object.entries(rawLocks)) {
    if (!roomsById.has(roomId)) {
      issues.push(`locks 锁定了不存在的房间: ${roomId}`);
      continue;
    }
    if (typeof eventId !== 'string' || !eventsById.has(eventId)) {
      issues.push(`locks[${roomId}] 引用不存在的事件: ${String(eventId)}`);
      continue;
    }
    const room = roomsById.get(roomId)!;
    if (!room.allowedEvents.includes(eventId)) {
      issues.push(`锁定冲突: 房间 ${roomId}（${room.name}）的 allowedEvents 不含锁定事件 ${eventId}`);
    }
    locks.set(roomId, eventId);
  }
  for (const room of rooms) {
    if (room.lockedEvent !== undefined) {
      if (locks.has(room.id) && locks.get(room.id) !== room.lockedEvent) {
        issues.push(`房间 ${room.id} 同时在 room.lockedEvent=${room.lockedEvent} 与 locks=${locks.get(room.id)} 中被锁定为不同事件`);
      } else {
        locks.set(room.id, room.lockedEvent);
      }
    }
  }

  // ---- 现成安排校验（允许缺房间，缺省由检查器报 missing-assignment） ----
  let assignment: Record<string, string> | undefined;
  if (raw.assignment !== undefined) {
    if (!isRecord(raw.assignment)) {
      issues.push('assignment 必须是 roomId -> eventId 的对象');
    } else {
      assignment = {};
      for (const [roomId, eventId] of Object.entries(raw.assignment)) {
        if (!roomsById.has(roomId)) {
          issues.push(`assignment 包含不存在的房间: ${roomId}`);
          continue;
        }
        if (typeof eventId !== 'string' || !eventsById.has(eventId)) {
          issues.push(`assignment[${roomId}] 引用不存在的事件: ${String(eventId)}`);
          continue;
        }
        const room = roomsById.get(roomId)!;
        if (!room.allowedEvents.includes(eventId)) {
          issues.push(`assignment: 房间 ${roomId}（${room.name}）不能放置事件 ${eventId}（不在 allowedEvents）`);
        }
        assignment[roomId] = eventId;
      }
    }
  }

  if (issues.length > 0) throw new ConfigError(issues);

  return {
    raw,
    id: raw.id,
    title: raw.title ?? raw.id,
    seed: raw.seed ?? DEFAULT_SEED,
    events,
    eventsById,
    rooms,
    roomsById,
    startId: graph.startId,
    exitId: graph.exitId,
    constraints,
    locks,
    assignment,
    maxNodes: raw.solver?.maxNodes ?? DEFAULT_MAX_NODES,
  };
}

/** 约束的中文规则名 */
export function constraintLabel(c: ConstraintDef): string {
  switch (c.type) {
    case 'supply-window':
      return `补给窗口：任意连续 ${c.windowSize} 个房间至少 ${c.minSupply} 份补给`;
    case 'no-adjacent-repeat':
      return '相邻房间事件不得重复';
    case 'event-cooldown':
      return '事件冷却距离（按事件表 cooldownDistance）';
    case 'cost-range':
      return `全程成本区间 [${c.min}, ${c.max}]`;
  }
}
