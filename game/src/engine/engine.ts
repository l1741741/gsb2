/**
 * 确定性回合引擎。
 *
 * 同一串命令 + 同一关卡 -> 逐帧完全一致的 GameState（纯函数式 reducer，
 * step 不修改输入状态；simulate / simulateFrames 是命令序列的纯回放）。
 *
 * 每个普通回合的固定事件顺序（事件顺序测试据此断言）：
 *   1. 回合开始：由所有单位「当前位置」派生机关状态 open0
 *      （开关是否被踩、门是否因门格占用而开）。
 *   2. 移动阶段，单位按固定次序结算：先玩家，再按影子诞生顺序。
 *      - 所有移动的通行判定一律使用 open0（本回合开始时的门状态），
 *        本回合内新踩下的开关要到回合末才开门，因此不存在同回合
 *        「踩开关立刻穿门」的跳步。
 *      - 单位之间不碰撞（影子是回响，允许与玩家/其他影子同格），
 *        碰撞只来自墙、地图边界和关闭的门。
 *      - 影子的脚本动作只有在真正完成时才推进 cursor；被挡则发
 *        shadow-blocked，原位停留，下一回合重试同一动作
 *        （明确的「停留与继续」规则，绝不跳过旧操作）。
 *   3. 回合末机关结算：按组名字典序比较开关/门状态，发
 *      switch-state / door-state；开关松开但门格仍被占用时发
 *      door-held-occupied（门保持开启，不会夹人或造成跳步）。
 *   4. 玩家在终点格则发 level-complete。
 *
 * 倒走命令 rewind(steps) 是一个独立元回合：
 *   - 校验步数与预算（整局累计 rewind.steps <= level.rewindBudget）；
 *   - 从快照栈取「当前回合 - steps」的世界恢复（位置 + 全部影子进度 + id 计数）；
 *   - 被回滚段中的 move/wait 命令按原顺序编成新影子的脚本，
 *     影子诞生在恢复后的玩家位置（允许与玩家同格）；
 *   - 截断当前分支时间轴/快照，倒走命令本身作为新分支的最新回合。
 */
import type {
  Command,
  GameEvent,
  GameState,
  GameStatus,
  MechanismStatus,
  Pos,
  ShadowState,
  TimelineEntry,
  World,
  WorldAction,
} from './types.js';
import { DIR_DELTA, clonePos, isWorldAction, posKey, samePos } from './types.js';
import { parseLevel, type ParsedLevel } from './levels.js';
import { summarizeTurn } from './timeline.js';

export class GameRuleError extends Error {}

const cloneWorld = (w: World): World => structuredClone(w);

interface UnitView {
  id: string;
  pos: Pos;
}

function unitsOf(world: World): UnitView[] {
  const units: UnitView[] = [{ id: 'player', pos: world.player }];
  for (const sh of world.shadows) {
    units.push({ id: `shadow#${sh.id}`, pos: sh.pos });
  }
  return units;
}

/** 由单位位置纯派生机关状态（不存储、无副作用）。 */
export function deriveMechanisms(parsed: ParsedLevel, units: readonly UnitView[]): MechanismStatus {
  const pressed: Record<string, boolean> = {};
  const open: Record<string, boolean> = {};
  const reason: Record<string, 'switch' | 'occupied' | 'closed'> = {};
  const switchOccupants: Record<string, string[]> = {};
  const doorOccupants: Record<string, string[]> = {};

  for (const g of Object.keys(parsed.switches)) {
    pressed[g] = false;
    switchOccupants[g] = [];
  }
  for (const g of Object.keys(parsed.doors)) {
    open[g] = false;
    doorOccupants[g] = [];
  }

  for (const u of units) {
    const sg = parsed.switchTileGroup.get(posKey(u.pos));
    if (sg) {
      pressed[sg] = true;
      switchOccupants[sg]!.push(u.id);
    }
    const dg = parsed.doorTileGroup.get(posKey(u.pos));
    if (dg) {
      doorOccupants[dg]!.push(u.id);
    }
  }

  for (const g of Object.keys(parsed.doors)) {
    const occupants = doorOccupants[g]!;
    if (occupants.length > 0) {
      open[g] = true;
      reason[g] = 'occupied';
    } else if (pressed[g]) {
      open[g] = true;
      reason[g] = 'switch';
    } else {
      open[g] = false;
      reason[g] = 'closed';
    }
  }

  return { pressed, open, reason, switchOccupants, doorOccupants };
}

type BlockReason =
  | { reason: 'wall'; label: string }
  | { reason: 'door-closed'; group: string; label: string };

function checkBlock(parsed: ParsedLevel, target: Pos, openAtStart: Record<string, boolean>): BlockReason | null {
  if (target.x < 0 || target.y < 0 || target.x >= parsed.width || target.y >= parsed.height) {
    return { reason: 'wall', label: '地图边界' };
  }
  if (parsed.walls.has(posKey(target))) {
    return { reason: 'wall', label: '墙' };
  }
  const group = parsed.doorTileGroup.get(posKey(target));
  if (group && !openAtStart[group]) {
    return { reason: 'door-closed', group, label: `关闭的门 ${group.toUpperCase()}` };
  }
  return null;
}

const DIR_NAME: Record<string, string> = {
  up: '上',
  down: '下',
  left: '左',
  right: '右',
};

/** 创建一局新游戏（重开 = 再次调用本函数）。 */
export function createGame(level: GameState['level']): GameState {
  const parsed = parseLevel(level); // 尽早校验关卡格式
  const world: World = { player: clonePos(parsed.spawn), shadows: [], nextShadowId: 1 };
  const snapshot = cloneWorld(world);
  return {
    level,
    width: parsed.width,
    height: parsed.height,
    turn: 0,
    status: 'playing',
    world,
    snapshots: [snapshot],
    timeline: [],
    budgetTotal: level.rewindBudget,
    budgetUsed: 0,
    eventCount: 0,
    events: [],
  };
}

function assertCommandAllowed(state: GameState, command: Command): void {
  if (state.status === 'won') {
    throw new GameRuleError('关卡已完成：请重开，或使用回放查看这条操作序列。');
  }
  if (command.kind === 'rewind') {
    const r = command.steps;
    if (!Number.isInteger(r) || r < 1) {
      throw new GameRuleError('倒走步数必须是正整数。');
    }
    if (r > state.turn) {
      throw new GameRuleError(`倒走 ${r} 步超出时间轴长度：当前分支只有 ${state.turn} 个回合。`);
    }
    if (state.budgetUsed + r > state.budgetTotal) {
      throw new GameRuleError(
        `倒走预算不足：本关预算 ${state.budgetTotal} 步，已用 ${state.budgetUsed} 步，本次需要 ${r} 步。`,
      );
    }
  }
}

/**
 * 推进一个命令。纯函数：输入 state 不会被修改；非法命令抛 GameRuleError。
 */
export function step(state: GameState, command: Command): GameState {
  assertCommandAllowed(state, command);
  const next = structuredClone(state) as GameState;
  const parsed = parseLevel(next.level);
  if (command.kind === 'rewind') {
    return resolveRewind(next, parsed, command);
  }
  return resolveWorldTurn(next, parsed, command);
}

class EventBuilder {
  readonly entries: GameEvent[] = [];
  constructor(
    private readonly state: GameState,
    private readonly turn: number,
  ) {}

  emit(type: GameEvent['type'], message: string, data?: Record<string, unknown>): GameEvent {
    const event: GameEvent = {
      seq: (this.state.eventCount += 1),
      turn: this.turn,
      type,
      message,
      ...(data ? { data } : {}),
    };
    this.state.events.push(event);
    this.entries.push(event);
    return event;
  }
}

function resolveWorldTurn(next: GameState, parsed: ParsedLevel, command: WorldAction): GameState {
  next.turn += 1;
  const turn = next.turn;
  const events = new EventBuilder(next, turn);
  const world = next.world;

  // 阶段 1：回合开始时的机关状态（本回合所有移动的通行依据）。
  const mech0 = deriveMechanisms(parsed, unitsOf(world));

  // 阶段 2a：玩家动作。
  if (command.kind === 'wait') {
    events.emit('player-wait', '玩家原地等待，本回合不移动。', { unit: 'player' });
  } else {
    const delta = DIR_DELTA[command.dir];
    const target: Pos = { x: world.player.x + delta.dx, y: world.player.y + delta.dy };
    const block = checkBlock(parsed, target, mech0.open);
    if (block) {
      events.emit(
        'player-blocked',
        `玩家向${DIR_NAME[command.dir]}移动被${block.label}挡住，留在 (${world.player.x},${world.player.y})。`,
        { unit: 'player', dir: command.dir, target, reason: block.reason, group: 'group' in block ? block.group : null },
      );
    } else {
      const from = clonePos(world.player);
      world.player = target;
      events.emit(
        'player-move',
        `玩家向${DIR_NAME[command.dir]}移动：(${from.x},${from.y}) → (${target.x},${target.y})。`,
        { unit: 'player', dir: command.dir, from, to: target },
      );
    }
  }

  // 阶段 2b：影子按诞生顺序逐个数结算（与玩家同回合，固定次序仅用于事件确定性）。
  for (const shadow of world.shadows) {
    resolveShadowStep(next, parsed, shadow, mech0.open, events);
  }

  // 阶段 3：回合末机关结算。
  const mech1 = deriveMechanisms(parsed, unitsOf(world));
  settleMechanisms(parsed, mech0, mech1, events);

  // 阶段 4：终点判定。
  if (samePos(world.player, parsed.goal)) {
    next.status = 'won' satisfies GameStatus;
    events.emit(
      'level-complete',
      `玩家抵达终点 (${parsed.goal.x},${parsed.goal.y})，「${next.level.name}」完成！`,
      { goal: clonePos(parsed.goal) },
    );
  }

  const entry: TimelineEntry = {
    turn,
    command,
    events: events.entries,
    world: cloneWorld(world),
    summary: summarizeTurn(command, events.entries),
  };
  next.timeline.push(entry);
  next.snapshots.push(cloneWorld(world));
  return next;
}

function resolveShadowStep(
  next: GameState,
  parsed: ParsedLevel,
  shadow: ShadowState,
  openAtStart: Record<string, boolean>,
  events: EventBuilder,
): void {
  const id = shadow.id;
  if (shadow.done || shadow.cursor >= shadow.script.length) {
    shadow.done = true;
    return;
  }
  const action = shadow.script[shadow.cursor]!;

  if (action.kind === 'wait') {
    const index = shadow.cursor;
    shadow.cursor += 1;
    events.emit(
      'shadow-wait',
      `影子 #${id} 执行旧操作「等待」，停在 (${shadow.pos.x},${shadow.pos.y})。`,
      { shadowId: id, index, action: 'wait', pos: clonePos(shadow.pos) },
    );
    if (shadow.cursor >= shadow.script.length) {
      finishShadow(shadow, events);
    }
    return;
  }

  const delta = DIR_DELTA[action.dir];
  const target: Pos = { x: shadow.pos.x + delta.dx, y: shadow.pos.y + delta.dy };
  const block = checkBlock(parsed, target, openAtStart);
  if (block) {
    // 关键规则：被挡住时不推进 cursor —— 同一旧操作下一回合重试。
    events.emit(
      'shadow-blocked',
      `影子 #${id} 按旧操作向${DIR_NAME[action.dir]}前进时被${block.label}挡住，停在 (${shadow.pos.x},${shadow.pos.y})；该步保留，下回合继续尝试。`,
      {
        shadowId: id,
        index: shadow.cursor,
        dir: action.dir,
        at: clonePos(shadow.pos),
        target,
        reason: block.reason,
        group: 'group' in block ? block.group : null,
        retry: true,
      },
    );
    return;
  }

  const from = clonePos(shadow.pos);
  shadow.pos = target;
  const index = shadow.cursor;
  shadow.cursor += 1;
  events.emit(
    'shadow-move',
    `影子 #${id} 按旧操作向${DIR_NAME[action.dir]}前进：(${from.x},${from.y}) → (${target.x},${target.y})。`,
    { shadowId: id, index, dir: action.dir, from, to: target },
  );
  if (shadow.cursor >= shadow.script.length) {
    finishShadow(shadow, events);
  }
}

function finishShadow(shadow: ShadowState, events: EventBuilder): void {
  shadow.done = true;
  events.emit(
    'shadow-script-end',
    `影子 #${shadow.id} 的 ${shadow.script.length} 条旧操作已全部执行完，不再前进；它会留在 (${shadow.pos.x},${shadow.pos.y}) 作为常驻单位继续占格、压开关。`,
    { shadowId: shadow.id, pos: clonePos(shadow.pos), scriptLength: shadow.script.length },
  );
}

function settleMechanisms(
  parsed: ParsedLevel,
  mech0: MechanismStatus,
  mech1: MechanismStatus,
  events: EventBuilder,
): void {
  const switchGroups = Object.keys(parsed.switches).sort();
  for (const group of switchGroups) {
    const wasPressed = Boolean(mech0.pressed[group]);
    const nowPressed = Boolean(mech1.pressed[group]);
    if (wasPressed === nowPressed) continue;
    const occupants = mech1.switchOccupants[group] ?? [];
    events.emit(
      'switch-state',
      `开关 ${group.toUpperCase()} ${nowPressed ? '被单位踩下' : '松开'}（在场：${occupants.length ? occupants.join('、') : '无'}）。`,
      { group, pressed: nowPressed, occupants },
    );
  }

  const doorGroups = Object.keys(parsed.doors).sort();
  for (const group of doorGroups) {
    const wasOpen = Boolean(mech0.open[group]);
    const nowOpen = Boolean(mech1.open[group]);
    if (wasOpen !== nowOpen) {
      const why =
        mech1.reason[group] === 'switch'
          ? '同组开关被踩住'
          : mech1.reason[group] === 'occupied'
            ? '门格被单位占用'
            : '开关已松开';
      events.emit(
        'door-state',
        `门 ${group.toUpperCase()} ${nowOpen ? '开启' : '关闭'}（${why}）。`,
        { group, open: nowOpen, reason: mech1.reason[group] },
      );
    }
    // 显式规则：开始时靠开关开着；结算时开关确实已松开、但门格仍有人
    // （占用优先级高于开关）-> 门保持开启，不关门、不推挤、不跳步。
    if (
      mech0.reason[group] === 'switch' &&
      !mech1.pressed[group] &&
      mech1.reason[group] === 'occupied'
    ) {
      const occupants = mech1.doorOccupants[group] ?? [];
      events.emit(
        'door-held-occupied',
        `门 ${group.toUpperCase()} 的开关虽已松开，但门格仍被 ${occupants.join('、')} 占用，门保持开启：不关门、不推挤单位、不产生额外跳步。`,
        { group, occupants },
      );
    }
  }
}

function resolveRewind(next: GameState, _parsed: ParsedLevel, command: Extract<Command, { kind: 'rewind' }>): GameState {
  const steps = command.steps;
  const oldTurn = next.turn;
  const targetIndex = oldTurn - steps; // 校验已保证 >= 0

  // 被回滚的 r 个分支回合；其中的世界动作按原顺序成为影子脚本。
  const rolledEntries = next.timeline.slice(targetIndex);
  const script: WorldAction[] = [];
  for (const entry of rolledEntries) {
    if (isWorldAction(entry.command)) script.push(entry.command);
  }

  // 恢复目标帧的完整世界（玩家、所有影子的位置/进度、id 计数）。
  const restored = cloneWorld(next.snapshots[targetIndex]!);
  const shadowId = restored.nextShadowId;
  const shadow: ShadowState = {
    id: shadowId,
    pos: clonePos(restored.player),
    script,
    cursor: 0,
    done: script.length === 0,
    spawnTurn: targetIndex + 1,
  };
  restored.shadows.push(shadow);
  restored.nextShadowId = shadowId + 1;

  // 截断当前分支到目标帧，再挂上倒走元回合。
  const retainedEntries = next.timeline.slice(0, targetIndex);
  next.timeline = retainedEntries;
  next.events = retainedEntries.flatMap((e) => e.events);
  next.eventCount = next.events.reduce((max, e) => Math.max(max, e.seq), 0);

  next.world = restored;
  next.snapshots = next.snapshots.slice(0, targetIndex + 1);
  next.snapshots.push(cloneWorld(restored));
  next.turn = targetIndex + 1;
  next.budgetUsed += steps;

  const turn = next.turn;
  const events = new EventBuilder(next, turn);
  events.emit(
    'rewind',
    `倒走 ${steps} 步：世界回到第 ${targetIndex} 回合后的位置与机关状态（当前分支第 ${turn} 回合为倒走帧）；预算累计 ${next.budgetUsed}/${next.budgetTotal}。`,
    {
      steps,
      oldTurn,
      targetTurn: targetIndex,
      budgetUsed: next.budgetUsed,
      budgetTotal: next.budgetTotal,
      scriptLength: script.length,
    },
  );
  events.emit(
    'shadow-spawned',
    `影子 #${shadowId} 在玩家过去的位置 (${shadow.pos.x},${shadow.pos.y}) 诞生，携带 ${script.length} 条旧操作：${script.length ? script.map(actionText).join(' → ') : '（无世界动作，常驻原地）'}。下一回合起与玩家同步行动。`,
    { shadowId, pos: clonePos(shadow.pos), script },
  );

  const entry: TimelineEntry = {
    turn,
    command,
    events: events.entries,
    world: cloneWorld(restored),
    summary: `↩ 倒走 ${steps} 步 · 影子 #${shadowId} 诞生（脚本 ${script.length} 步）`,
  };
  next.timeline.push(entry);
  return next;
}

function actionText(a: WorldAction): string {
  if (a.kind === 'wait') return '等待';
  return `向${DIR_NAME[a.dir]}`;
}

/** 纯回放：从初始状态按命令序列逐步推进，返回最终状态。 */
export function simulate(level: GameState['level'], commands: readonly Command[]): GameState {
  let state = createGame(level);
  for (const command of commands) {
    state = step(state, command);
  }
  return state;
}

/** 纯回放并保留每一帧（含初始帧），供回放播放器逐帧查看。 */
export function simulateFrames(level: GameState['level'], commands: readonly Command[]): GameState[] {
  const frames: GameState[] = [createGame(level)];
  let state = frames[0]!;
  for (const command of commands) {
    state = step(state, command);
    frames.push(state);
  }
  return frames;
}
