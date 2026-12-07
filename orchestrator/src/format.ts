/** 报告用的中文格式化辅助 */
import type { NormalizedConfig } from './config.ts';
import type { Route } from './graph.ts';

export function roomName(norm: NormalizedConfig, roomId: string): string {
  return norm.roomsById.get(roomId)?.name ?? roomId;
}

/** `名称(id)` 形式的房间引用 */
export function roomRef(norm: NormalizedConfig, roomId: string): string {
  const room = norm.roomsById.get(roomId);
  return room ? `${room.name}(${roomId})` : roomId;
}

export function eventName(norm: NormalizedConfig, eventId: string): string {
  return norm.eventsById.get(eventId)?.name ?? eventId;
}

/** `名称(id)` 形式的事件引用 */
export function eventRef(norm: NormalizedConfig, eventId: string): string {
  const ev = norm.eventsById.get(eventId);
  return ev ? `${ev.name}(${eventId})` : eventId;
}

/** 事件的一句话属性摘要：`补给箱(supply, 成本1, 冷却2, 补给)` */
export function eventSummary(norm: NormalizedConfig, eventId: string): string {
  const ev = norm.eventsById.get(eventId);
  if (!ev) return eventId;
  return `${ev.name}(${ev.id}，成本${ev.cost}，冷却${ev.cooldownDistance}，${ev.providesSupply ? '提供补给' : '不提供补给'})`;
}

/** 完整路线序列文本：`营地入口(start) → 左岔·林径(L1) → … → 出口·山门(exit)` */
export function routeSequenceText(norm: NormalizedConfig, roomIds: readonly string[]): string {
  return roomIds.map((id) => roomRef(norm, id)).join(' → ');
}

/** 路线可读标签：`路线 1 · 经「左岔·林径」`（首跳房间决定岔路名） */
export function routeLabelFor(norm: NormalizedConfig, route: Route, index: number): string {
  if (route.roomIds.length >= 2) {
    const firstHop = route.roomIds[1]!;
    return `路线 ${index + 1} · 经「${roomName(norm, firstHop)}」`;
  }
  return `路线 ${index + 1}`;
}

/** 安排表一行：房间 -> 事件 */
export function assignmentTableRows(
  norm: NormalizedConfig,
  assignment: Record<string, string>,
  roomOrder: readonly string[],
): Array<{ roomId: string; roomName: string; role?: string; eventId: string; eventName: string; cost: number; supply: boolean; locked: boolean }> {
  return roomOrder.map((rid) => {
    const room = norm.roomsById.get(rid);
    const eid = assignment[rid] ?? '';
    const ev = eid ? norm.eventsById.get(eid) : undefined;
    return {
      roomId: rid,
      roomName: room?.name ?? rid,
      role: room?.role,
      eventId: eid,
      eventName: ev?.name ?? '（未分配）',
      cost: ev?.cost ?? 0,
      supply: ev?.providesSupply ?? false,
      locked: norm.locks.get(rid) === eid && eid !== '',
    };
  });
}
