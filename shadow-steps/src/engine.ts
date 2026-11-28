/**
 * 确定性回合制引擎。
 *
 * 核心保证：同一关卡 + 同一串指令，必然产生完全相同的事件序列与状态。
 * 引擎内部不使用任何随机数、时钟或外部输入。
 *
 * 回合结构（move / wait 指令）：
 *   1. 记录玩家动作，回合数 +1
 *   2. 玩家移动（被挡则停留，回合照常推进）
 *   3. 影子按 id 顺序各执行一条脚本动作（被挡则停留，脚本照常消耗）
 *   4. 脚本耗尽的影子在本回合末消失，不参与本回合的机关判定
 *   5. 重算开关与门（见下），依次发出事件
 *   6. 玩家到达出口则通关
 *
 * 机关规则：
 *   - 开关是即时的：本回合末有单位（玩家或影子）踩住才算按下，可多人同踩。
 *   - 普通门在开关按下时打开；反向门相反。
 *   - 门可以在有单位占用时关闭；该单位可以走出，但不能再走入。
 *   - 单位之间没有碰撞体积，可以站在同一格。
 *
 * 倒走（rewind 指令）：
 *   - 消耗 1 点倒走预算（预算不随倒走恢复），回退固定的 rewindSteps 回合
 *    （不足时回到第 0 回合）。
 *   - 世界（玩家位置与当时仍存在的影子）恢复到目标回合末的快照。
 *   - 被回退掉的那段玩家操作成为新影子的脚本，影子从玩家倒走后的
 *     位置出发，每回合重放一条。
 *   - 倒走不消耗回合数。
 */

import type { LevelDef } from './level.ts';
import { key } from './level.ts';
import type { Action, Command, Dir, Vec } from './types.ts';
import { DIRS } from './types.ts';

export type BlockReason = 'bounds' | 'wall' | 'door';

export const BLOCK_REASON_NAMES: Record<BlockReason, string> = {
  bounds: '边界',
  wall: '墙',
  door: '关闭的门',
};

export type GameEventPayload =
  | { type: 'action'; action: Action }
  | { type: 'playerMove'; from: Vec; to: Vec; dir: Dir }
  | { type: 'playerWait'; at: Vec }
  | { type: 'playerBlocked'; at: Vec; dir: Dir; reason: BlockReason }
  | { type: 'shadowSpawn'; id: number; at: Vec; script: Action[] }
  | { type: 'shadowMove'; id: number; from: Vec; to: Vec; dir: Dir }
  | { type: 'shadowWait'; id: number; at: Vec }
  | { type: 'shadowBlocked'; id: number; at: Vec; dir: Dir; reason: BlockReason }
  | { type: 'shadowEnd'; id: number; at: Vec }
  | { type: 'switchPress'; id: string; by: string[] }
  | { type: 'switchRelease'; id: string }
  | { type: 'doorOpen'; id: string }
  | { type: 'doorClose'; id: string }
  | { type: 'doorClosedUnder'; id: string; unit: string }
  | { type: 'rewind'; from: number; to: number; scriptLength: number; rewindsLeft: number }
  | { type: 'rewindDenied'; reason: string }
  | { type: 'actionIgnored'; reason: string }
  | { type: 'win'; at: Vec }
;

/** 完整事件 = 全局序号 + 回合号 + 事件内容。 */
export type GameEvent = { seq: number; turn: number } & GameEventPayload;

export type GameEventType = GameEventPayload['type'];

export interface ShadowState {
  id: number;
  x: number;
  y: number;
  script: Action[];
  cursor: number;
}

interface Snapshot {
  player: Vec;
  shadows: ShadowState[];
}

type EventDraft = GameEventPayload;

export class Engine {
  readonly level: LevelDef;
  turn = 0;
  status: 'playing' | 'won' = 'playing';
  player: Vec = { x: 0, y: 0 };
  shadows: ShadowState[] = [];
  doorsOpen: Record<string, boolean> = {};
  pressed: Record<string, boolean> = {};
  rewindsLeft = 0;
  rewindCount = 0;
  /** 当前时间线内玩家已执行的 move/wait 动作（倒走会截断）。 */
  log: Action[] = [];
  /** 完整事件时间轴（跨倒走连续编号）。 */
  events: GameEvent[] = [];
  /** history[t] = 第 t 回合末的快照；history[0] 为初始状态。 */
  private history: Snapshot[] = [];
  private nextShadowId = 1;

  constructor(level: LevelDef) {
    this.level = level;
    this.restart();
  }

  /** 重开本关：回到初始状态，预算与影子计数全部重置。 */
  restart(): void {
    this.turn = 0;
    this.status = 'playing';
    this.player = { ...this.level.playerStart };
    this.shadows = [];
    this.log = [];
    this.events = [];
    this.history = [];
    this.rewindsLeft = this.level.maxRewinds;
    this.rewindCount = 0;
    this.nextShadowId = 1;
    for (const sw of this.level.switches) {
      this.pressed[sw.id] = this.onTile(sw.at, this.player);
    }
    for (const door of this.level.doors) {
      this.doorsOpen[door.id] = this.doorShouldOpen(door.switchId, door.inverted);
    }
    this.history.push(this.snapshot());
  }

  get won(): boolean {
    return this.status === 'won';
  }

  /** 执行一条指令，返回本步产生的事件（同时追加到 this.events）。 */
  apply(cmd: Command): GameEvent[] {
    if (this.status === 'won') {
      return this.flush([{ type: 'actionIgnored', reason: '已通关，指令被忽略' }]);
    }
    if (cmd.type === 'rewind') {
      return this.flush(this.doRewind());
    }
    return this.flush(this.doStep(cmd));
  }

  private doStep(action: Action): EventDraft[] {
    const evs: EventDraft[] = [];
    this.log.push(action);
    this.turn += 1;
    evs.push({ type: 'action', action });

    // 1) 玩家
    if (action.type === 'move') {
      const d = DIRS[action.dir];
      const to = { x: this.player.x + d.x, y: this.player.y + d.y };
      const reason = this.canEnter(to.x, to.y);
      if (reason) {
        evs.push({ type: 'playerBlocked', at: { ...this.player }, dir: action.dir, reason });
      } else {
        const from = { ...this.player };
        this.player = to;
        evs.push({ type: 'playerMove', from, to, dir: action.dir });
      }
    } else {
      evs.push({ type: 'playerWait', at: { ...this.player } });
    }

    // 2) 影子（按 id 顺序；被挡则停留，脚本照常消耗一条）
    for (const sh of this.shadows) {
      if (sh.cursor >= sh.script.length) continue;
      const a = sh.script[sh.cursor]!;
      sh.cursor += 1;
      if (a.type === 'wait') {
        evs.push({ type: 'shadowWait', id: sh.id, at: { x: sh.x, y: sh.y } });
        continue;
      }
      const d = DIRS[a.dir];
      const to = { x: sh.x + d.x, y: sh.y + d.y };
      const reason = this.canEnter(to.x, to.y);
      if (reason) {
        evs.push({ type: 'shadowBlocked', id: sh.id, at: { x: sh.x, y: sh.y }, dir: a.dir, reason });
      } else {
        const from = { x: sh.x, y: sh.y };
        sh.x = to.x;
        sh.y = to.y;
        evs.push({ type: 'shadowMove', id: sh.id, from, to, dir: a.dir });
      }
    }

    // 3) 脚本耗尽的影子在本回合末消失，不参与随后的机关判定
    const remaining: ShadowState[] = [];
    for (const sh of this.shadows) {
      if (sh.cursor >= sh.script.length) {
        evs.push({ type: 'shadowEnd', id: sh.id, at: { x: sh.x, y: sh.y } });
      } else {
        remaining.push(sh);
      }
    }
    this.shadows = remaining;

    // 4) 机关判定
    evs.push(...this.settle());

    // 5) 通关判定
    if (this.onTile(this.level.exit, this.player)) {
      this.status = 'won';
      evs.push({ type: 'win', at: { ...this.player } });
    }

    this.history.push(this.snapshot());
    return evs;
  }

  private doRewind(): EventDraft[] {
    if (this.rewindsLeft <= 0) {
      return [{ type: 'rewindDenied', reason: '倒走预算已用完' }];
    }
    if (this.turn === 0) {
      return [{ type: 'rewindDenied', reason: '当前是第 0 回合，没有可倒走的操作' }];
    }
    const target = Math.max(0, this.turn - this.level.rewindSteps);
    const script = this.log.slice(target);
    const snap = this.history[target]!;
    this.player = { ...snap.player };
    this.shadows = structuredClone(snap.shadows);
    this.history.length = target + 1;
    this.log.length = target;
    const from = this.turn;
    this.turn = target;
    this.rewindsLeft -= 1;
    this.rewindCount += 1;

    const evs: EventDraft[] = [
      { type: 'rewind', from, to: target, scriptLength: script.length, rewindsLeft: this.rewindsLeft },
    ];
    const shadow: ShadowState = {
      id: this.nextShadowId,
      x: this.player.x,
      y: this.player.y,
      script,
      cursor: 0,
    };
    this.nextShadowId += 1;
    this.shadows.push(shadow);
    evs.push({ type: 'shadowSpawn', id: shadow.id, at: { x: shadow.x, y: shadow.y }, script });
    // 世界已回到过去，机关状态按恢复后的占位重算
    evs.push(...this.settle());
    return evs;
  }

  /** 重算开关与门，只对状态变化发事件。 */
  private settle(): EventDraft[] {
    const evs: EventDraft[] = [];
    const units = [
      { name: 'player', x: this.player.x, y: this.player.y },
      ...this.shadows.map((s) => ({ name: `shadow#${s.id}`, x: s.x, y: s.y })),
    ];

    for (const sw of [...this.level.switches].sort((a, b) => a.id.localeCompare(b.id))) {
      const holders = units.filter((u) => u.x === sw.at.x && u.y === sw.at.y).map((u) => u.name);
      const now = holders.length > 0;
      if (now !== this.pressed[sw.id]) {
        this.pressed[sw.id] = now;
        evs.push(now ? { type: 'switchPress', id: sw.id, by: holders } : { type: 'switchRelease', id: sw.id });
      }
    }

    for (const door of [...this.level.doors].sort((a, b) => a.id.localeCompare(b.id))) {
      const open = this.doorShouldOpen(door.switchId, door.inverted);
      if (open !== this.doorsOpen[door.id]) {
        this.doorsOpen[door.id] = open;
        evs.push(open ? { type: 'doorOpen', id: door.id } : { type: 'doorClose', id: door.id });
        if (!open) {
          for (const u of units) {
            if (u.x === door.at.x && u.y === door.at.y) {
              evs.push({ type: 'doorClosedUnder', id: door.id, unit: u.name });
            }
          }
        }
      }
    }
    return evs;
  }

  private doorShouldOpen(switchId: string, inverted: boolean): boolean {
    const p = this.pressed[switchId] ?? false;
    return inverted ? !p : p;
  }

  /** 目标格是否可进入（不检查单位重叠，单位可同格）。 */
  private canEnter(x: number, y: number): BlockReason | null {
    if (x < 0 || y < 0 || x >= this.level.width || y >= this.level.height) return 'bounds';
    if (this.level.walls.has(key(x, y))) return 'wall';
    const door = this.level.doors.find((d) => d.at.x === x && d.at.y === y);
    if (door && !this.doorsOpen[door.id]) return 'door';
    return null;
  }

  private snapshot(): Snapshot {
    return { player: { ...this.player }, shadows: structuredClone(this.shadows) };
  }

  private onTile(tile: Vec, p: Vec): boolean {
    return tile.x === p.x && tile.y === p.y;
  }

  private flush(drafts: EventDraft[]): GameEvent[] {
    const out: GameEvent[] = [];
    for (const d of drafts) {
      const ev = { ...d, seq: this.events.length, turn: this.turn } as GameEvent;
      this.events.push(ev);
      out.push(ev);
    }
    return out;
  }
}

/** 状态指纹：用于确定性校验的稳定序列化。 */
export function fingerprint(e: Engine): string {
  return JSON.stringify({
    turn: e.turn,
    status: e.status,
    player: e.player,
    shadows: e.shadows,
    doorsOpen: e.doorsOpen,
    pressed: e.pressed,
    rewindsLeft: e.rewindsLeft,
    logLength: e.log.length,
  });
}
