/**
 * 种子驱动的确定性编排生成器（与游戏运行时同一套可复现语义）：
 * 1. 种子经 hashSeed 归一为 uint32，mulberry32 产生随机序列；
 * 2. 房间按「拓扑序 + id」的规范顺序处理（无环图即拓扑序）；
 * 3. 锁定房间直接取锁定事件且不消耗随机数；
 * 4. 其余房间在 allowedEvents（按事件表顺序排列的候选）中按 draw=floor(rand*n) 选取。
 *
 * 同一份配置与同一个种子，逐字节复现 assignment 与 generationTrace。
 */
import type { NormalizedConfig } from './config.ts';
import type { GraphAnalysis } from './graph.ts';
import { hashSeed, mulberry32 } from './rng.ts';

export const GENERATOR_ALGORITHM = 'mulberry32/topo-room-order/v1';

export interface GenerationChoice {
  roomId: string;
  roomName: string;
  locked: boolean;
  candidates: string[];
  draw: number | null;
  chosen: string;
}

export interface GeneratedArrangement {
  seedInput: number | string;
  seedHash: number;
  algorithm: string;
  roomOrder: string[];
  assignment: Record<string, string>;
  trace: GenerationChoice[];
}

/** 规范房间处理顺序：拓扑序优先，拓扑序未覆盖的房间按 id 追加 */
export function canonicalRoomOrder(norm: NormalizedConfig, analysis: GraphAnalysis): string[] {
  const topo = analysis.topoOrder.filter((id) => norm.roomsById.has(id));
  const rest = norm.rooms.map((r) => r.id).filter((id) => !topo.includes(id)).sort();
  return [...topo, ...rest];
}

export function generateArrangement(
  norm: NormalizedConfig,
  analysis: GraphAnalysis,
  seedOverride?: number | string,
): GeneratedArrangement {
  const seedInput = seedOverride ?? norm.seed;
  const seedHash = hashSeed(seedInput);
  const rng = mulberry32(seedHash);
  const order = canonicalRoomOrder(norm, analysis);

  const assignment: Record<string, string> = {};
  const trace: GenerationChoice[] = [];

  for (const roomId of order) {
    const room = norm.roomsById.get(roomId)!;
    const lockedEvent = norm.locks.get(roomId);
    // 候选按事件表中的顺序给出，保证选择下标稳定可复查
    const candidates = norm.events
      .map((e) => e.id)
      .filter((eid) => room.allowedEvents.includes(eid));

    if (lockedEvent) {
      assignment[roomId] = lockedEvent;
      trace.push({
        roomId,
        roomName: room.name,
        locked: true,
        candidates: [lockedEvent],
        draw: null,
        chosen: lockedEvent,
      });
      continue;
    }

    const draw = Math.floor(rng() * candidates.length);
    const chosen = candidates[draw] ?? candidates[0]!;
    assignment[roomId] = chosen;
    trace.push({
      roomId,
      roomName: room.name,
      locked: false,
      candidates,
      draw,
      chosen,
    });
  }

  return { seedInput, seedHash, algorithm: GENERATOR_ALGORITHM, roomOrder: order, assignment, trace };
}
